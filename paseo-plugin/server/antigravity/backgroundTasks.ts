import type fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  normalizeCommandKey,
  type BackgroundTaskItem,
  type BackgroundTaskOutcome,
  type BackgroundTaskProgress,
  type BackgroundTasksSnapshot,
} from "../../shared/antigravity/contracts";
import { withSafeRelativeFile } from "./artifacts";
import type { ContextReader } from "./context";
import { REAL_CLI_DIR } from "./paths";
import type { PaseoApi } from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_TASK_ID_RE = /^task-\d+$/i;
const LAUNCH_TASK_ID_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const TASK_DESC_RE = /Task Description:\s*([\s\S]*?)(?:\r?\n(?:Task logs are available at:|Log output:)|$)/i;
const CREATED_AT_LINE_RE = /^Created At:\s*([^\r\n]+)/im;
const MANAGE_KILL_RE = /Task\s+"([^"]+)"\s+(?:cancelled|canceled|killed|terminated|stopped)\b/i;
const SYSTEM_TERMINAL_ID_RE =
  /Task id\s+"([^"]+)"\s+(?:finished|completed|failed|exited|ended|was canceled|was cancelled|terminated|killed)\b/i;
const SYSTEM_SENDER_RE = /sender=([^\s\]\r\n]+)/i;
const SYSTEM_STILL_RUNNING_RE = /Background command is still running\b/i;
const SYSTEM_TERMINAL_PHRASE_RE =
  /\b(?:finished with result|completed with|was canceled|was cancelled|failed with|exited with code|terminated|killed)\b/i;
const CANCELED_PHRASE_RE = /\b(?:was canceled|was cancelled|cancelled|canceled|killed|terminated|stopped)\b/i;
const FAILED_EXIT_CODE_RE = /\b(?:Command exited with code|exited with code)\s+(-?[1-9]\d*)\b/i;
const FAILED_PHRASE_RE = /\bfailed with\b/i;
const TERMINAL_STEP_STATUSES = new Set(["DONE", "FAILED", "CANCELED", "CANCELLED", "ERROR"]);
const TRUNCATED_BYTES_MARKER_RE = /\r?\n?<truncated\s+\d+\s+bytes>\s*$/i;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

const TEST_PASS_LINE_RE = /^\s*[✔✓]\s+\S/;
const TEST_FAIL_LINE_RE = /^\s*[✖✗✘]\s+\S/;
const TAP_PASS_LINE_RE = /^ok\s+\d+\b/;
const TAP_FAIL_LINE_RE = /^not ok\s+\d+\b/;
const STEP_COUNTER_RE = /(?:^|[\s>])\[(\d{1,3})\/(\d{1,3})\](?:\s+(.+))?/;
const PERCENT_RE = /(?:^|[\s(\[])(\d{1,3}(?:\.\d+)?)%(?:[\s)\],:]|$)/;
const DECORATION_ONLY_RE = /^[=\-_─━·•*#:|~+.\s]+$/;

const TAIL_READ_BYTES = 16 * 1024;
const PROGRESS_SCAN_MAX_BYTES = 512 * 1024;
const MAX_CARRY_CHARS = 4096;
const MAX_TAIL_LINES = 60;
const MAX_TAIL_CHARS = 4000;
const MAX_LATEST_LINE_CHARS = 160;
const MAX_COMMAND_CHARS = 600;
const MAX_RECENT_OUTCOMES = 12;
const MAX_TRANSCRIPT_CACHE = 80;
const MAX_LOG_PROGRESS_CACHE = 120;
/** Tasks without log updates or transcript activity for this long are treated as stale/abandoned. */
const STALE_TASK_MS = 30 * 60_000;

interface TranscriptToolCall {
  name?: unknown;
  args?: Record<string, unknown>;
}

interface TranscriptRow {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  exit_code?: unknown;
  created_at?: unknown;
  content?: unknown;
  tool_calls?: TranscriptToolCall[];
}

interface PendingRunCommand {
  command: string;
  normCommand: string;
  summary: string | null;
  isDaemon: boolean;
}

interface ActiveTaskDescriptor {
  taskId: string;
  shortTaskId: string;
  stepIndex: number | null;
  command: string;
  summary: string | null;
  startedAt: string | null;
}

interface ParsedTranscriptTasks {
  active: ActiveTaskDescriptor[];
  recentOutcomes: BackgroundTaskOutcome[];
}

interface CachedTranscriptTasks {
  file: string;
  size: number;
  mtimeMs: number;
  parsed: ParsedTranscriptTasks;
}

interface CachedLogProgress {
  size: number;
  mtimeMs: number;
  passed: number;
  failed: number;
  tapPassed: number;
  tapFailed: number;
  carry: string;
}

function trimDanglingJsonEscape(body: string): string {
  let out = body.replace(/(^|[^\\])((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3}|x[0-9a-fA-F]{0,1})$/, "$1$2");
  let trailingSlashes = 0;
  for (let i = out.length - 1; i >= 0 && out[i] === "\\"; i -= 1) trailingSlashes += 1;
  if (trailingSlashes % 2 === 1) out = out.slice(0, -1);
  return out;
}

function decodeArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  const hasMarker = TRUNCATED_BYTES_MARKER_RE.test(trimmed);
  const text = hasMarker ? trimmed.replace(TRUNCATED_BYTES_MARKER_RE, "") : trimmed;
  if (!text || !/^["[{]|^(true|false|null|-?\d)/.test(text)) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "string"
      ? parsed.replace(TRUNCATED_BYTES_MARKER_RE, "")
      : parsed;
  } catch {
    if (!text.startsWith('"')) return text;
    let body = text.slice(1);
    if (!hasMarker && body.endsWith('"') && !body.endsWith('\\"')) body = body.slice(0, -1);
    body = trimDanglingJsonEscape(body);
    try {
      return JSON.parse(`"${body}"`) as string;
    } catch {
      return body
        .replace(/\\r\\n/g, "\n")
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
  }
}

function decodeArgText(args: Record<string, unknown> | undefined, key: string): string | null {
  if (!args || !Object.prototype.hasOwnProperty.call(args, key)) return null;
  const decoded = decodeArgValue(args[key]);
  if (typeof decoded === "string" && decoded.trim()) return decoded.trim();
  return null;
}

function decodeArgBool(args: Record<string, unknown> | undefined, key: string): boolean {
  if (!args || !Object.prototype.hasOwnProperty.call(args, key)) return false;
  const decoded = decodeArgValue(args[key]);
  return decoded === true || decoded === "true";
}

/** Extracts `task-<N>` from either `<convId>/task-<N>` or `task-<N>`. */
export function extractShortTaskId(rawTaskId: string): string | null {
  const trimmed = rawTaskId.trim();
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf("/");
  const shortId = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return SHORT_TASK_ID_RE.test(shortId) ? shortId.toLowerCase() : null;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Strips terminal ANSI escapes and resolves bare `\r` overwrite sequences so
 * spinner/progress-bar logs render cleanly as plain lines.
 */
export function cleanLogText(raw: string): string {
  if (!raw) return "";
  const noAnsi = raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "")
    .replace(/\x00/g, "");
  const normalizedNl = noAnsi.replace(/\r\n/g, "\n");
  if (!normalizedNl.includes("\r")) return normalizedNl;
  return normalizedNl
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i]!.trim() !== "") return parts[i]!;
      }
      return parts[parts.length - 1] ?? "";
    })
    .join("\n");
}

/** Returns the last meaningful non-empty, non-divider line from cleaned log text. */
export function extractLatestMeaningfulLine(cleaned: string): string | null {
  if (!cleaned) return null;
  const lines = cleaned.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    if (DECORATION_ONLY_RE.test(trimmed)) continue;
    return clipText(trimmed, MAX_LATEST_LINE_CHARS);
  }
  return null;
}

/** Clips cleaned log output to the newest lines/characters for expandable live display. */
export function buildTailPreview(cleaned: string): string {
  if (!cleaned) return "";
  const lines = cleaned.split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  const sliced = lines.length > MAX_TAIL_LINES ? lines.slice(-MAX_TAIL_LINES) : lines;
  let joined = sliced.join("\n");
  if (joined.length > MAX_TAIL_CHARS) {
    joined = joined.slice(joined.length - MAX_TAIL_CHARS);
    const nl = joined.indexOf("\n");
    if (nl >= 0 && nl < 160) joined = joined.slice(nl + 1);
  }
  return joined;
}

/** Keeps an unterminated trailing log line strictly bounded in memory. */
export function boundCarryLine(raw: string): string {
  if (raw.length <= MAX_CARRY_CHARS) return raw;
  const lastCr = raw.lastIndexOf("\r");
  const tail = lastCr >= 0 ? raw.slice(lastCr + 1) : raw;
  return tail.length > MAX_CARRY_CHARS ? tail.slice(tail.length - MAX_CARRY_CHARS) : tail;
}

function countTestLines(
  text: string,
  carry: string,
): { passed: number; failed: number; tapPassed: number; tapFailed: number; carry: string } {
  const combined = carry + text;
  let passed = 0;
  let failed = 0;
  let tapPassed = 0;
  let tapFailed = 0;
  let start = 0;
  while (true) {
    const nl = combined.indexOf("\n", start);
    if (nl === -1) break;
    const rawLine = combined.slice(start, nl);
    start = nl + 1;
    const line = cleanLogText(rawLine);
    if (TEST_PASS_LINE_RE.test(line)) passed += 1;
    else if (TEST_FAIL_LINE_RE.test(line)) failed += 1;
    else if (TAP_PASS_LINE_RE.test(line)) tapPassed += 1;
    else if (TAP_FAIL_LINE_RE.test(line)) tapFailed += 1;
  }
  return {
    passed,
    failed,
    tapPassed,
    tapFailed,
    carry: boundCarryLine(combined.slice(start)),
  };
}

/** Extracts factual structured progress (test counts, `[k/n]` step marker, or `%`) from tail + cumulative counts. */
export function deriveTaskProgress(
  tailCleaned: string,
  counts: { passed: number; failed: number; tapPassed: number; tapFailed: number },
): BackgroundTaskProgress | null {
  const nonEmptyLines = tailCleaned
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  let stepCurrent: number | null = null;
  let stepTotal: number | null = null;
  let stepLabel: string | undefined;
  const recentForSteps = nonEmptyLines.slice(-24);
  for (let i = recentForSteps.length - 1; i >= 0; i -= 1) {
    const match = STEP_COUNTER_RE.exec(recentForSteps[i]!);
    if (!match) continue;
    const current = Number(match[1]);
    const total = Number(match[2]);
    if (Number.isInteger(current) && Number.isInteger(total) && current >= 1 && total >= current && total <= 999) {
      stepCurrent = current;
      stepTotal = total;
      const rawLabel = match[3]?.trim();
      if (rawLabel) stepLabel = clipText(rawLabel, 64);
      break;
    }
  }

  if (counts.passed + counts.failed > 0) {
    return {
      passed: counts.passed,
      failed: counts.failed,
      ...(stepCurrent !== null && stepTotal !== null ? { label: `${stepCurrent}/${stepTotal}` } : {}),
    };
  }
  if (counts.tapPassed + counts.tapFailed > 0) {
    return {
      passed: counts.tapPassed,
      failed: counts.tapFailed,
      ...(stepCurrent !== null && stepTotal !== null ? { label: `${stepCurrent}/${stepTotal}` } : {}),
    };
  }
  if (stepCurrent !== null && stepTotal !== null) {
    return {
      passed: stepCurrent,
      total: stepTotal,
      percent: Math.min(100, Math.round((stepCurrent / stepTotal) * 100)),
      ...(stepLabel ? { label: stepLabel } : {}),
    };
  }

  const recentForPercent = nonEmptyLines.slice(-6);
  for (let i = recentForPercent.length - 1; i >= 0; i -= 1) {
    const match = PERCENT_RE.exec(recentForPercent[i]!);
    if (!match) continue;
    const pct = Number(match[1]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      return { percent: Math.round(pct) };
    }
  }

  return null;
}

function matchPendingRunCommand(
  pending: PendingRunCommand[],
  description: string,
): PendingRunCommand | null {
  if (pending.length === 0) return null;
  const normDesc = normalizeCommandKey(description);
  if (normDesc) {
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const candidate = pending[i]!;
      if (
        candidate.normCommand === normDesc ||
        (candidate.normCommand.length >= 16 && normDesc.startsWith(candidate.normCommand)) ||
        (normDesc.length >= 16 && candidate.normCommand.startsWith(normDesc))
      ) {
        pending.splice(i, 1);
        return candidate;
      }
    }
  }
  if (pending.length === 1) {
    return pending.pop() ?? null;
  }
  return null;
}

function classifySystemTerminalOutcome(content: string): BackgroundTaskOutcome["outcome"] {
  if (CANCELED_PHRASE_RE.test(content)) return "canceled";
  if (FAILED_EXIT_CODE_RE.test(content) || FAILED_PHRASE_RE.test(content)) return "failed";
  return "completed";
}

function classifyStepTerminalOutcome(
  status: string,
  exitCode: unknown,
  content: string,
): BackgroundTaskOutcome["outcome"] {
  if (status === "CANCELED" || status === "CANCELLED") return "canceled";
  if (status === "FAILED" || status === "ERROR") return "failed";
  if (typeof exitCode === "number" && exitCode !== 0) return "failed";
  if (FAILED_EXIT_CODE_RE.test(content)) return "failed";
  return "completed";
}

/**
 * Pure parser over Antigravity `transcript.jsonl` rows that returns both
 * currently active background `run_command` tasks and recent terminal outcomes.
 */
export function parseBackgroundTaskStateFromRows(rows: readonly TranscriptRow[]): ParsedTranscriptTasks {
  const activeByShortId = new Map<string, ActiveTaskDescriptor>();
  const shortIdByStep = new Map<number, string>();
  const summaryByCommand = new Map<string, string>();
  const recentOutcomes: BackgroundTaskOutcome[] = [];
  let pendingRunCommands: PendingRunCommand[] = [];

  const recordFinished = (
    shortId: string,
    rawTaskId: string | null,
    outcome: BackgroundTaskOutcome["outcome"],
    finishedAt: string | null,
  ) => {
    const existing = activeByShortId.get(shortId);
    const taskId = existing?.taskId ?? rawTaskId ?? shortId;
    activeByShortId.delete(shortId);
    recentOutcomes.push({ taskId, outcome, finishedAt });
    if (recentOutcomes.length > MAX_RECENT_OUTCOMES) {
      recentOutcomes.shift();
    }
  };

  for (const row of rows) {
    const type = typeof row.type === "string" ? row.type : "";
    const status = typeof row.status === "string" ? row.status.toUpperCase() : "";
    const stepIndex = typeof row.step_index === "number" && Number.isInteger(row.step_index) ? row.step_index : null;
    const content = typeof row.content === "string" ? row.content : "";
    const rowCreatedAt = typeof row.created_at === "string" && row.created_at.trim() ? row.created_at.trim() : null;

    if (type === "PLANNER_RESPONSE") {
      pendingRunCommands = [];
      if (Array.isArray(row.tool_calls)) {
        for (const call of row.tool_calls) {
          if (call?.name !== "run_command") continue;
          const command = decodeArgText(call.args, "CommandLine") ?? "";
          const summary = decodeArgText(call.args, "toolSummary");
          const isDaemon = decodeArgBool(call.args, "IsDaemon");
          const normCommand = normalizeCommandKey(command);
          if (normCommand && summary) {
            summaryByCommand.set(normCommand, summary);
          }
          pendingRunCommands.push({ command, normCommand, summary, isDaemon });
        }
      }
      continue;
    }

    if (type === "GENERIC") {
      const killMatch = MANAGE_KILL_RE.exec(content);
      if (killMatch?.[1]) {
        const shortId = extractShortTaskId(killMatch[1]);
        if (shortId) recordFinished(shortId, killMatch[1].trim(), "canceled", rowCreatedAt);
      }

      const launchMatch = LAUNCH_TASK_ID_RE.exec(content);
      if (launchMatch?.[1]) {
        const rawTaskId = launchMatch[1].trim();
        const shortId = extractShortTaskId(rawTaskId);
        if (shortId) {
          const descRaw = TASK_DESC_RE.exec(content)?.[1]?.trim() ?? "";
          const matchedCall = matchPendingRunCommand(pendingRunCommands, descRaw);
          if (matchedCall?.isDaemon) {
            activeByShortId.delete(shortId);
          } else {
            const command = matchedCall?.command || descRaw || shortId;
            const normDesc = normalizeCommandKey(descRaw);
            const summary =
              matchedCall?.summary ??
              (normDesc ? summaryByCommand.get(normDesc) ?? null : null);
            const createdIso = rowCreatedAt ?? CREATED_AT_LINE_RE.exec(content)?.[1]?.trim() ?? null;
            activeByShortId.set(shortId, {
              taskId: rawTaskId,
              shortTaskId: shortId,
              stepIndex,
              command: clipText(command, MAX_COMMAND_CHARS),
              summary,
              startedAt: createdIso,
            });
            if (stepIndex !== null) {
              shortIdByStep.set(stepIndex, shortId);
            }
          }
        }
        continue;
      }

      // If agy rewrites a background step row in place as terminal without the launch banner, close it out.
      if (stepIndex !== null && TERMINAL_STEP_STATUSES.has(status)) {
        const existingShortId = shortIdByStep.get(stepIndex);
        if (existingShortId && activeByShortId.has(existingShortId)) {
          recordFinished(
            existingShortId,
            null,
            classifyStepTerminalOutcome(status, row.exit_code, content),
            rowCreatedAt,
          );
        }
      }
      continue;
    }

    if (type === "SYSTEM_MESSAGE") {
      const terminalIdMatch = SYSTEM_TERMINAL_ID_RE.exec(content);
      if (terminalIdMatch?.[1]) {
        const shortId = extractShortTaskId(terminalIdMatch[1]);
        if (shortId) {
          recordFinished(
            shortId,
            terminalIdMatch[1].trim(),
            classifySystemTerminalOutcome(content),
            rowCreatedAt,
          );
        }
        continue;
      }
      if (!SYSTEM_STILL_RUNNING_RE.test(content) && SYSTEM_TERMINAL_PHRASE_RE.test(content)) {
        const senderMatch = SYSTEM_SENDER_RE.exec(content);
        if (senderMatch?.[1]) {
          const shortId = extractShortTaskId(senderMatch[1]);
          if (shortId) {
            recordFinished(
              shortId,
              senderMatch[1].trim(),
              classifySystemTerminalOutcome(content),
              rowCreatedAt,
            );
          }
        }
      }
    }
  }

  return {
    active: Array.from(activeByShortId.values()),
    recentOutcomes,
  };
}

/** Convenience projection returning only currently active background tasks. */
export function parseActiveBackgroundTasksFromRows(rows: readonly TranscriptRow[]): ActiveTaskDescriptor[] {
  return parseBackgroundTaskStateFromRows(rows).active;
}

async function streamTranscriptTaskRowsFromHandle(handle: fs.FileHandle): Promise<TranscriptRow[]> {
  const rows: TranscriptRow[] = [];
  const activeStepIndices = new Set<number>();
  const CHUNK_SIZE = 64 * 1024;
  const buf = Buffer.alloc(CHUNK_SIZE);
  const decoder = new StringDecoder("utf8");
  let carry = "";

  const consumeLine = (line: string) => {
    const mightBeTaskLine =
      line.includes('"run_command"') ||
      line.includes("task-") ||
      line.includes("background task");
    const mightCloseActiveStep =
      !mightBeTaskLine &&
      activeStepIndices.size > 0 &&
      line.includes('"GENERIC"');
    if (!mightBeTaskLine && !mightCloseActiveStep) {
      return;
    }
    let parsed: TranscriptRow;
    try {
      parsed = JSON.parse(line) as TranscriptRow;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    if (mightCloseActiveStep) {
      const stepIdx = typeof parsed.step_index === "number" ? parsed.step_index : null;
      if (stepIdx === null || !activeStepIndices.has(stepIdx)) return;
      const st = typeof parsed.status === "string" ? parsed.status.toUpperCase() : "";
      if (!TERMINAL_STEP_STATUSES.has(st)) return;
      activeStepIndices.delete(stepIdx);
      rows.push(parsed);
      return;
    }
    if (
      parsed.type === "GENERIC" &&
      typeof parsed.step_index === "number" &&
      typeof parsed.content === "string" &&
      LAUNCH_TASK_ID_RE.test(parsed.content)
    ) {
      activeStepIndices.add(parsed.step_index);
    }
    rows.push(parsed);
  };

  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buf, 0, CHUNK_SIZE, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const text = carry + decoder.write(buf.subarray(0, bytesRead));
    let start = 0;
    while (true) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) break;
      const line = text.slice(start, nl).trim();
      if (line) consumeLine(line);
      start = nl + 1;
    }
    carry = text.slice(start);
  }
  const tail = (carry + decoder.end()).trim();
  if (tail) consumeLine(tail);
  return rows;
}

async function readSliceUtf8FromHandle(
  handle: fs.FileHandle,
  offset: number,
  length: number,
): Promise<string> {
  if (length <= 0) return "";
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buf, total, length - total, offset + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return buf.subarray(0, total).toString("utf8");
}

export class BackgroundTaskReader {
  private readonly transcriptCache = new Map<string, CachedTranscriptTasks>();
  private readonly logProgressCache = new Map<string, CachedLogProgress>();
  private readonly agents: ContextReader;
  private readonly cliDir: string;
  private readonly now: () => number;

  constructor(
    agents: ContextReader,
    cliDir: string = REAL_CLI_DIR,
    options?: { now?: () => number },
  ) {
    this.agents = agents;
    this.cliDir = cliDir;
    this.now = options?.now ?? (() => Date.now());
  }

  private rememberTranscript(conversationId: string, entry: CachedTranscriptTasks): void {
    this.transcriptCache.delete(conversationId);
    this.transcriptCache.set(conversationId, entry);
    if (this.transcriptCache.size > MAX_TRANSCRIPT_CACHE) {
      const oldest = this.transcriptCache.keys().next().value;
      if (oldest) this.transcriptCache.delete(oldest);
    }
  }

  private rememberLogProgress(logFile: string, entry: CachedLogProgress): void {
    this.logProgressCache.delete(logFile);
    this.logProgressCache.set(logFile, entry);
    if (this.logProgressCache.size > MAX_LOG_PROGRESS_CACHE) {
      const oldest = this.logProgressCache.keys().next().value;
      if (oldest) this.logProgressCache.delete(oldest);
    }
  }

  private pruneInactiveLogCaches(conversationId: string, activeShortIds: ReadonlySet<string>): void {
    const marker = `${path.sep}${conversationId}${path.sep}.system_generated${path.sep}tasks${path.sep}`;
    for (const key of Array.from(this.logProgressCache.keys())) {
      const idx = key.indexOf(marker);
      if (idx < 0) continue;
      const base = key.slice(idx + marker.length);
      const shortId = base.endsWith(".log") ? base.slice(0, -4).toLowerCase() : base.toLowerCase();
      if (!activeShortIds.has(shortId)) {
        this.logProgressCache.delete(key);
      }
    }
  }

  async list(paseo: PaseoApi, agentId: string): Promise<BackgroundTasksSnapshot> {
    const readInfo = async () =>
      typeof this.agents.conversationOf === "function"
        ? await this.agents.conversationOf(paseo, agentId, { fresh: true })
        : { conversationId: await this.agents.conversationId(paseo, agentId), closed: false, model: null };

    const info = await readInfo();
    const conversationId = info?.conversationId ?? null;
    if (!conversationId || !UUID_RE.test(conversationId) || info?.closed) {
      return { conversationId, tasks: [], recentOutcomes: [] };
    }
    const snapshot = await this.readConversation(conversationId);
    const recheck = await readInfo();
    if (!recheck || recheck.closed || recheck.conversationId !== conversationId) {
      return { conversationId: recheck?.conversationId ?? null, tasks: [], recentOutcomes: [] };
    }
    return snapshot;
  }

  async readConversation(conversationId: string): Promise<BackgroundTasksSnapshot> {
    if (!UUID_RE.test(conversationId)) {
      return { conversationId: null, tasks: [], recentOutcomes: [] };
    }
    const brainRoot = path.join(this.cliDir, "brain");

    let transcriptMtimeMs = 0;
    const parsed = await withSafeRelativeFile(
      brainRoot,
      [conversationId, ".system_generated", "logs", "transcript.jsonl"],
      true,
      async (handle, realPath) => {
        const stat = await handle.stat();
        transcriptMtimeMs = stat.mtimeMs;
        const cached = this.transcriptCache.get(conversationId);
        if (cached && cached.file === realPath && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          this.rememberTranscript(conversationId, cached);
          return cached.parsed;
        }
        const rows = await streamTranscriptTaskRowsFromHandle(handle);
        const nextParsed = parseBackgroundTaskStateFromRows(rows);
        this.rememberTranscript(conversationId, {
          file: realPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          parsed: nextParsed,
        });
        return nextParsed;
      },
    ).catch(() => null);

    if (!parsed) {
      return { conversationId, tasks: [], recentOutcomes: [] };
    }

    const activeShortIds = new Set(parsed.active.map((entry) => entry.shortTaskId));
    this.pruneInactiveLogCaches(conversationId, activeShortIds);

    if (parsed.active.length === 0) {
      return { conversationId, tasks: [], recentOutcomes: parsed.recentOutcomes };
    }

    const nowMs = this.now();
    const items: BackgroundTaskItem[] = [];

    for (const descriptor of parsed.active) {
      if (!SHORT_TASK_ID_RE.test(descriptor.shortTaskId)) continue;
      const startedMs = descriptor.startedAt ? Date.parse(descriptor.startedAt) : NaN;

      const logResult = await withSafeRelativeFile(
        brainRoot,
        [conversationId, ".system_generated", "tasks", `${descriptor.shortTaskId}.log`],
        true,
        async (handle, realPath) => {
          const logStat = await handle.stat();
          const lastActivityMs = logStat.mtimeMs;
          if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > STALE_TASK_MS) {
            return { stale: true as const };
          }
          const counts = await this.readLogCountsFromHandle(handle, realPath, logStat.size, logStat.mtimeMs);
          const tailOffset = Math.max(0, logStat.size - TAIL_READ_BYTES);
          let rawTail = await readSliceUtf8FromHandle(handle, tailOffset, logStat.size - tailOffset);
          if (tailOffset > 0) {
            const firstNl = rawTail.indexOf("\n");
            if (firstNl >= 0) rawTail = rawTail.slice(firstNl + 1);
          }
          const cleanedTail = cleanLogText(rawTail);
          const tail = buildTailPreview(cleanedTail);
          const latestLine = extractLatestMeaningfulLine(cleanedTail);
          const progress = deriveTaskProgress(cleanedTail, counts);
          return {
            stale: false as const,
            updatedAtMs: Math.round(logStat.mtimeMs),
            logBytes: logStat.size,
            latestLine,
            tail,
            progress,
          };
        },
      ).catch((error: unknown) => {
        const code = (error as { cause?: { code?: string }; code?: string } | null)?.cause?.code
          ?? (error as { code?: string } | null)?.code;
        return { missing: code === "ENOENT" } as const;
      });

      if ("stale" in logResult) {
        if (logResult.stale) continue;
        items.push({
          taskId: descriptor.taskId,
          command: descriptor.command,
          summary: descriptor.summary,
          startedAt: descriptor.startedAt,
          updatedAtMs: logResult.updatedAtMs,
          logBytes: logResult.logBytes,
          latestLine: logResult.latestLine,
          tail: logResult.tail,
          progress: logResult.progress,
        });
        continue;
      }

      // Only show a log-less starting task when the log truly does not exist yet (ENOENT),
      // never when `withSafeRelativeFile` rejected a symlink or unsafe path.
      if (!logResult.missing) continue;
      const fallbackActivityMs = Number.isFinite(startedMs) ? startedMs : transcriptMtimeMs;
      if (Number.isFinite(fallbackActivityMs) && nowMs - fallbackActivityMs > STALE_TASK_MS) {
        continue;
      }
      items.push({
        taskId: descriptor.taskId,
        command: descriptor.command,
        summary: descriptor.summary,
        startedAt: descriptor.startedAt,
        updatedAtMs: null,
        logBytes: 0,
        latestLine: null,
        tail: "",
        progress: null,
      });
    }

    return { conversationId, tasks: items, recentOutcomes: parsed.recentOutcomes };
  }

  private async readLogCountsFromHandle(
    handle: fs.FileHandle,
    realPath: string,
    size: number,
    mtimeMs: number,
  ): Promise<{ passed: number; failed: number; tapPassed: number; tapFailed: number }> {
    const prev = this.logProgressCache.get(realPath);
    if (prev && prev.size === size && prev.mtimeMs === mtimeMs) {
      this.rememberLogProgress(realPath, prev);
      return prev;
    }

    if (prev && size > prev.size && size - prev.size <= PROGRESS_SCAN_MAX_BYTES) {
      const delta = await readSliceUtf8FromHandle(handle, prev.size, size - prev.size);
      const inc = countTestLines(delta, prev.carry);
      const next: CachedLogProgress = {
        size,
        mtimeMs,
        passed: prev.passed + inc.passed,
        failed: prev.failed + inc.failed,
        tapPassed: prev.tapPassed + inc.tapPassed,
        tapFailed: prev.tapFailed + inc.tapFailed,
        carry: inc.carry,
      };
      this.rememberLogProgress(realPath, next);
      return next;
    }

    const offset = Math.max(0, size - PROGRESS_SCAN_MAX_BYTES);
    let chunk = await readSliceUtf8FromHandle(handle, offset, size - offset);
    if (offset > 0) {
      const nl = chunk.indexOf("\n");
      if (nl >= 0) chunk = chunk.slice(nl + 1);
    }
    const fresh = countTestLines(chunk, "");
    const next: CachedLogProgress = {
      size,
      mtimeMs,
      passed: fresh.passed,
      failed: fresh.failed,
      tapPassed: fresh.tapPassed,
      tapFailed: fresh.tapFailed,
      carry: fresh.carry,
    };
    this.rememberLogProgress(realPath, next);
    return next;
  }

  forget(conversationId?: string): void {
    if (!conversationId) return;
    this.transcriptCache.delete(conversationId);
    this.pruneInactiveLogCaches(conversationId, new Set());
  }
}
