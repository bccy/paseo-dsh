import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  cleanSwarmPlanLabel,
  extractSwarmBriefLabel,
  normalizeCommandKey,
  type ArtifactKind,
  type SubagentArtifactInfo,
  type SubagentDetail,
  type SubagentList,
  type SubagentOrigin,
  type SubagentState,
  type SubagentSummary,
  type ToolSummaries,
  type TranscriptEntry,
} from "../../shared/antigravity/contracts";
import {
  IMAGE_MIME,
  MAX_IMAGE_BYTES,
  classifyArtifactKind,
  decodeTextPrefix,
  readSafeRelativeFile,
  splitArtifactPath,
  type ScanBudget,
} from "./artifacts";
import type { ContextReader } from "./context";
import { REAL_CLI_DIR } from "./paths";
import { extractDelegationSender, isHookSystemMessage, isSwarmSystemMessage } from "./transcriptHead";
import type { PaseoApi } from "./types";

/**
 * agy runs subagents and `/swarm` workers as conversations of their own. Every conversation keeps
 * a JSON-lines log at `brain/<id>/.system_generated/logs/transcript.jsonl` (agy hands the same path
 * to the parent model). A parent's log holds `invoke_subagent` and `swarm` calls, while agy also
 * writes registry files under `.system_generated/subagents/*.json` and swarm metadata/board logs
 * under `.system_generated/swarm/{members.json,board.jsonl}`.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CREATED_ID = /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{36})"/i;
const SWARM_WORKER_ROLE = /^Swarm Worker \((.+)\)$/i;
const SWARM_NUDGE_BODY = /^\[swarm\]\s+new board message\b/i;
const SWARM_BOOT_BODY = /^You have just started\.\s+Your assignment\b/i;
const STATE_SORT_ORDER: Readonly<Record<SubagentState, number>> = {
  running: 0,
  failed: 1,
  idle: 2,
  done: 3,
  stopped: 4,
};
const TIME_HEADER = /^(?:(?:Created|Completed) At: [^\n]*\n)+/;
/** A child with no new step for this long is no longer running, whatever its last step says. */
const STALE_MS = 12 * 60_000;
const MAX_DEPTH = 3;
const MAX_ENTRIES = 300;
const MAX_LOG_CACHE = 120;
const MAX_LIST_CACHE = 250;
const MAX_INBOX_CACHE = 100;
const MAX_ARTIFACT_BYTES = 256 * 1024;
/** Step states agy may still rewrite in place. */
const UNFINISHED = new Set(["RUNNING", "PENDING", "GENERATING", "WAITING", "QUEUED"]);
/** How far back an unfinished step is looked for when resuming a read. */
const RESUME_WINDOW = 64;

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface Row {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: ToolCall[];
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

interface Child {
  id: string;
  role: string | null;
  type: string | null;
  origin: SubagentOrigin;
  task: string;
  /** Set when terminated via `manage_subagents`, `swarm kill`, `members.json`, or `subagents/*.json`. */
  killedAt: string | null;
  /** True when directly registered under the parent's own `swarm/members.json` or `subagents/*.json`. */
  trustedParent: boolean;
  /** Fallback model from `swarm/members.json` or `swarm add` output when the child log has none yet. */
  fallbackModel: string | null;
  /** Live `wake_mode` from `swarm/members.json` (e.g. `"working"`, `"waiting"`, `"mentions"`, `"all"`). */
  swarmWakeMode: string | null;
  /** Live killed state from `swarm/members.json`. */
  swarmKilled: boolean;
  /** True when `swarm/members.json` explicitly reports this conversationId as not killed. */
  authoritativeAlive: boolean;
  /** File modification time of the on-disk descriptor so workers that never write a transcript still time out cleanly. */
  descriptorMtimeMs?: number;
}

interface SwarmMemberInfo {
  id: string;
  name: string;
  type: string;
  killed: boolean;
  model: string | null;
  wakeMode: string | null;
  /** File modification time of `members.json`, used as a liveness fallback for silent workers. */
  mtimeMs?: number;
}

interface SubagentRegistryEntry {
  id: string;
  role: string | null;
  type: string | null;
  origin: SubagentOrigin;
  killed: boolean;
  /** File modification time of the descriptor, used as a liveness fallback for silent workers. */
  mtimeMs?: number;
}

interface BoardPost {
  seq: number;
  agent: string;
  text: string;
  at: string | null;
}

interface CachedLog {
  size: number;
  mtimeMs: number;
  rows: Row[];
  /** Byte offset where each row's line starts. */
  starts: number[];
}

interface CachedInboxFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  sender: string | null;
  at: string | null;
  content: string;
}

interface CachedToolSummaries {
  file: string;
  mtimeMs: number;
  size: number;
  value: ToolSummaries;
}

const CLIENT_COMMAND_BODY_LIMIT = 6000;
const LONG_COMMAND_PREFIX_RAW_LEN = 5800;

function brainDir(cliDir: string, conversationId: string): string {
  return path.join(cliDir, "brain", conversationId);
}

function logPath(cliDir: string, conversationId: string): string {
  return path.join(brainDir(cliDir, conversationId), ".system_generated", "logs", "transcript.jsonl");
}

function fullLogPath(cliDir: string, conversationId: string): string {
  return path.join(brainDir(cliDir, conversationId), ".system_generated", "logs", "transcript_full.jsonl");
}

function inboxDir(cliDir: string, conversationId: string): string {
  return path.join(brainDir(cliDir, conversationId), ".system_generated", "messages");
}

function swarmDir(cliDir: string, conversationId: string): string {
  return path.join(brainDir(cliDir, conversationId), ".system_generated", "swarm");
}

function subagentsDir(cliDir: string, conversationId: string): string {
  return path.join(brainDir(cliDir, conversationId), ".system_generated", "subagents");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Matches agy-cli's compact-transcript truncation trailer (`\n<truncated 2591 bytes>`). */
const TRUNCATED_BYTES_MARKER_RE = /\r?\n?<truncated\s+\d+\s+bytes>\s*$/i;

/** Removes a dangling incomplete JSON escape (`\`, `\u00`, `\x0`) left when agy cuts a string mid-escape. */
function trimDanglingJsonEscape(body: string): string {
  // Trim incomplete `\uXXXX` / `\xXX` only when preceded by an even number of backslashes.
  let out = body.replace(/(^|[^\\])((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3}|x[0-9a-fA-F]{0,1})$/, "$1$2");
  // Trim a lone trailing backslash (odd count of trailing backslashes).
  let trailingSlashes = 0;
  for (let i = out.length - 1; i >= 0 && out[i] === "\\"; i -= 1) trailingSlashes += 1;
  if (trailingSlashes % 2 === 1) out = out.slice(0, -1);
  return out;
}

/**
 * Tool arguments are JSON-encoded strings in the log (`"Role": "\"Auditor\""`). Long values are
 * cut short by agy (`\n<truncated N bytes>`), leaving an unterminated JSON string; those are
 * decoded leniently.
 */
function argValue(value: unknown): unknown {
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
      const decoded = JSON.parse(`"${body}"`) as string;
      const last = decoded.length > 0 ? decoded.charCodeAt(decoded.length - 1) : 0;
      return last >= 0xd800 && last <= 0xdbff ? decoded.slice(0, -1) : decoded;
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

function argText(call: ToolCall, key: string): string | null {
  const value = argValue(call.args?.[key]);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function oneLine(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const SUMMARY_KEYS = [
  "toolSummary",
  "CommandLine",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
  "SearchPath",
  "Query",
  "Pattern",
  "Url",
  "Role",
  "Action",
  "action",
  "name",
];

export function describeCall(call: ToolCall): string {
  if (call.name === "read_board") {
    const status = argValue(call.args?.status);
    if (status === true || status === "true") return "status";
    const since = argText(call, "since") ?? argText(call, "since_seq");
    return since ? `since=#${since}` : "";
  }
  if (call.name === "swarm_wait") {
    const mentionsOnly = argValue(call.args?.mentions_only);
    const mode = argText(call, "mode");
    const since = argText(call, "since") ?? argText(call, "since_seq");
    const modeTag =
      mode ||
      (mentionsOnly === true || mentionsOnly === "true"
        ? "mentions_only"
        : mentionsOnly === false || mentionsOnly === "false"
          ? "all"
          : "");
    return [modeTag, since ? `since=#${since}` : ""].filter(Boolean).join(" ");
  }
  if (call.name === "schedule") {
    const cron = argText(call, "CronExpression");
    if (cron) return `cron=${cron}`;
    const seconds = argText(call, "DurationSeconds");
    if (seconds) return `in ${seconds}s`;
  }
  const pathLike = new Set(["Path", "AbsolutePath", "TargetFile", "File", "DirectoryPath", "SearchPath"]);
  for (const key of SUMMARY_KEYS) {
    const value = argText(call, key);
    if (!value) continue;
    if (pathLike.has(key)) {
      const start = argText(call, "StartLine");
      const end = argText(call, "EndLine");
      const range = start && end ? ` ${start}–${end}` : "";
      return oneLine(`${path.basename(value)}${range}`);
    }
    return oneLine(value);
  }
  for (const value of Object.values(call.args ?? {})) {
    const parsed = argValue(value);
    if (typeof parsed === "string" && parsed.trim()) return oneLine(parsed);
  }
  return "";
}

function stripTimes(text: string): string {
  return text.replace(TIME_HEADER, "").trim();
}

function clip(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** True when a transcript row is an Antigravity hook injection rather than a real task or message. */
function isHookRow(row: Row): boolean {
  return isHookSystemMessage(row.type ?? null, row.content ?? null);
}

/** The text of a message, without agy's `<SYSTEM_MESSAGE>` or `<USER_REQUEST>` wrapper. */
function messageBody(content: string): string {
  const sysTag = "<SYSTEM_MESSAGE>";
  const sysIdx = content.lastIndexOf(sysTag);
  if (sysIdx !== -1) {
    const afterOpen = content.slice(sysIdx + sysTag.length);
    const closeIdx = afterOpen.indexOf("</SYSTEM_MESSAGE>");
    const block = (closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)).trim();
    const inner = /content=([\s\S]*)$/.exec(block)?.[1];
    return (inner !== undefined ? inner : block).trim();
  }
  const reqTag = "<USER_REQUEST>";
  const reqIdx = content.lastIndexOf(reqTag);
  if (reqIdx !== -1) {
    const afterOpen = content.slice(reqIdx + reqTag.length);
    const closeIdx = afterOpen.indexOf("</USER_REQUEST>");
    return (closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)).trim();
  }
  return content.trim();
}

/**
 * Whether any of a conversation's initial system messages came from `parentId`.
 * Only trusts the `[Message]` header attributes on `SYSTEM_MESSAGE` rows (via
 * `extractDelegationSender`) so a normal `USER_INPUT` mentioning `sender=<uuid>`
 * can never spoof child ownership. Skips leading hook injections and `sender=system`
 * `[swarm]` notifications before the step-1 `sender=<parentId>` brief.
 */
function sentBy(rows: readonly Row[], parentId: string): boolean | null {
  const initial = rows
    .filter((row) => (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") && !isHookRow(row))
    .slice(0, 5);
  if (initial.length === 0) return null;
  const expected = parentId.toLowerCase();
  let sawDecisive = false;
  for (const row of initial) {
    if (!row.content) continue;
    if (row.type === "USER_INPUT") {
      if (!sawDecisive) return false;
      continue;
    }
    sawDecisive = true;
    const sender = extractDelegationSender(row.type ?? null, row.content);
    if (sender === expected) return true;
    if (isSwarmSystemMessage(row.type ?? null, row.content)) continue;
  }
  return sawDecisive ? false : null;
}

/** Roles and types `manage_subagents` listed, by conversation id. */
function listedRoles(content: string): Map<string, { role: string | null; type: string | null }> {
  const result = new Map<string, { role: string | null; type: string | null }>();
  const start = content.indexOf("[");
  const end = content.lastIndexOf("]");
  if (start < 0 || end <= start) return result;
  try {
    const entries: unknown = JSON.parse(content.slice(start, end + 1));
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = entry as { conversationId?: unknown; role?: unknown; type?: unknown };
      if (typeof record.conversationId !== "string") continue;
      result.set(record.conversationId, {
        role: typeof record.role === "string" ? record.role : null,
        type: typeof record.type === "string" ? record.type : null,
      });
    }
  } catch {
    // Not a list.
  }
  return result;
}

function parseJsonFromText(raw: string): unknown {
  const text = stripTimes(raw);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Try extracting the outermost JSON object or array.
  }
  const objStart = text.indexOf("{");
  const arrStart = text.indexOf("[");
  const useArray = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
  const start = useArray ? arrStart : objStart;
  const end = useArray ? text.lastIndexOf("]") : text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

interface SwarmAddEntry {
  id: string;
  name: string | null;
  model: string | null;
}

function extractSwarmAddEntry(entry: unknown): SwarmAddEntry | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as {
    conversation_id?: unknown;
    conversationId?: unknown;
    id?: unknown;
    name?: unknown;
    role?: unknown;
    model?: unknown;
    applied_model?: unknown;
  };
  const id =
    nonEmptyString(record.conversation_id) ??
    nonEmptyString(record.conversationId) ??
    nonEmptyString(record.id);
  if (!id || !UUID.test(id)) return null;
  const rawName = nonEmptyString(record.name) ?? nonEmptyString(record.role);
  const name = rawName && rawName !== "worker" && rawName !== "coordinator" ? rawName : null;
  const model = nonEmptyString(record.applied_model) ?? nonEmptyString(record.model);
  return { id, name, model };
}

/** Extracts spawned worker(s) from a `swarm` `action === "add"` tool result. */
function parseSwarmAddResults(content: string, call: ToolCall): SwarmAddEntry[] {
  const defaultName = argText(call, "name");
  const defaultModel = argText(call, "model");
  const results: SwarmAddEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: SwarmAddEntry | null) => {
    if (!entry || seen.has(entry.id)) return;
    seen.add(entry.id);
    results.push(entry);
  };

  const parsed = parseJsonFromText(content);
  if (Array.isArray(parsed)) {
    for (const item of parsed) push(extractSwarmAddEntry(item));
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as {
      workers?: unknown;
      members?: unknown;
      added?: unknown;
      results?: unknown;
    };
    const direct = extractSwarmAddEntry(record);
    if (direct) push(direct);
    for (const list of [record.workers, record.members, record.added, record.results]) {
      if (Array.isArray(list)) {
        for (const item of list) push(extractSwarmAddEntry(item));
      } else if (list && typeof list === "object") {
        for (const [memberName, memberValue] of Object.entries(list as Record<string, unknown>)) {
          if (memberName === "coordinator") continue;
          const extracted = extractSwarmAddEntry(memberValue);
          if (extracted) push({ ...extracted, name: extracted.name ?? memberName });
        }
      }
    }
  }

  if (results.length === 0) {
    const matches = stripTimes(content).match(UUID_GLOBAL) ?? [];
    for (const id of matches) {
      if (UUID.test(id)) push({ id, name: null, model: null });
    }
  }

  return results.map((entry, index) => ({
    id: entry.id,
    name:
      entry.name ??
      (results.length > 1 && defaultName ? `${defaultName}-${index + 1}` : defaultName),
    model: entry.model ?? defaultModel,
  }));
}

function matchesSwarmKillTarget(role: string | null, targetName: string): boolean {
  if (!role) return false;
  if (role === targetName) return true;
  return new RegExp(`^${escapeRegExp(targetName)}-\\d+$`).test(role);
}

function mentionsAgent(text: string, name: string): boolean {
  return new RegExp(`@${escapeRegExp(name)}(?=$|[^a-zA-Z0-9_-])`, "i").test(text);
}

function startsWithMention(text: string, name: string): boolean {
  return new RegExp(`^\\s*@${escapeRegExp(name)}(?=$|[^a-zA-Z0-9_-])`, "i").test(text);
}

function stripLeadingMention(text: string, name: string): string {
  const stripped = text
    .replace(new RegExp(`^@${escapeRegExp(name)}(?=$|[^a-zA-Z0-9_-])\\s*`, "i"), "")
    .trim();
  return stripped || text.trim();
}

function parseTime(iso: string | null | undefined): number {
  if (!iso) return NaN;
  return Date.parse(iso);
}

function normalizeTimestamp(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("T")) return trimmed;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
}

/** Reads `.system_generated/swarm/members.json` for a conversation. */
async function readSwarmMembers(
  cliDir: string,
  conversationId: string,
): Promise<{ title: string | null; members: SwarmMemberInfo[] }> {
  const file = path.join(swarmDir(cliDir, conversationId), "members.json");
  const stat = await fs.stat(file).catch(() => null);
  const raw = stat ? await fs.readFile(file, "utf8").catch(() => null) : null;
  if (!raw) return { title: null, members: [] };
  try {
    const parsed = JSON.parse(raw) as {
      title?: unknown;
      members?: Record<
        string,
        {
          conversation_id?: unknown;
          conversationId?: unknown;
          role?: unknown;
          desired_state?: unknown;
          phase?: unknown;
          wake_mode?: unknown;
          killed?: unknown;
          model?: unknown;
          applied_model?: unknown;
        }
      >;
    };
    const title = nonEmptyString(parsed?.title);
    const members: SwarmMemberInfo[] = [];
    if (parsed?.members && typeof parsed.members === "object") {
      for (const [memberName, entry] of Object.entries(parsed.members)) {
        if (!entry || typeof entry !== "object") continue;
        const roleField = nonEmptyString(entry.role);
        if (roleField === "coordinator" || memberName === "coordinator") continue;
        const id = nonEmptyString(entry.conversation_id) ?? nonEmptyString(entry.conversationId);
        if (!id || !UUID.test(id) || id === conversationId) continue;
        const phase = nonEmptyString(entry.phase)?.toUpperCase() ?? "";
        const desiredState = nonEmptyString(entry.desired_state)?.toUpperCase() ?? "";
        const killed = entry.killed === true || phase === "KILLED" || desiredState === "KILLED";
        const model = nonEmptyString(entry.applied_model) ?? nonEmptyString(entry.model);
        const wakeMode = nonEmptyString(entry.wake_mode)?.toLowerCase() ?? null;
        members.push({
          id,
          name: memberName,
          type: roleField ?? "worker",
          killed,
          model,
          wakeMode,
          mtimeMs: stat?.mtimeMs,
        });
      }
    }
    return { title, members };
  } catch {
    return { title: null, members: [] };
  }
}

/** Reads `.system_generated/subagents/*.json` for a conversation. */
async function readSubagentRegistry(cliDir: string, conversationId: string): Promise<SubagentRegistryEntry[]> {
  const dir = subagentsDir(cliDir, conversationId);
  const listing = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of listing) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
    const stat = await fs.stat(path.join(dir, entry.name)).catch(() => null);
    if (!stat?.isFile()) continue;
    candidates.push({ name: entry.name, mtimeMs: stat.mtimeMs });
    if (candidates.length >= 2000) break;
  }
  // Keep newest descriptors first when a long-lived session accumulates many subagents.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const entries: SubagentRegistryEntry[] = [];
  for (const { name, mtimeMs } of candidates.slice(0, 64)) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as {
        conversationId?: unknown;
        conversation_id?: unknown;
        subagentDescriptor?: { typeName?: unknown; role?: unknown } | null;
        state?: unknown;
      };
      const id = nonEmptyString(parsed?.conversationId) ?? nonEmptyString(parsed?.conversation_id);
      if (!id || !UUID.test(id) || id === conversationId) continue;
      const typeName = nonEmptyString(parsed?.subagentDescriptor?.typeName);
      const rawRole = nonEmptyString(parsed?.subagentDescriptor?.role);
      const swarmRoleMatch = rawRole ? SWARM_WORKER_ROLE.exec(rawRole) : null;
      const isSwarm = typeName === "worker" || Boolean(swarmRoleMatch);
      const role = swarmRoleMatch ? nonEmptyString(swarmRoleMatch[1]) ?? rawRole : rawRole;
      const killed = parsed?.state === "SUBAGENT_STATE_KILLED";
      entries.push({
        id,
        role,
        type: typeName ?? (isSwarm ? "worker" : null),
        origin: isSwarm ? "swarm" : "subagent",
        killed,
        mtimeMs,
      });
    } catch {
      // Ignore malformed registry files.
    }
  }
  return entries;
}

/** Reads `.system_generated/swarm/plan.json` task descriptions keyed by roster name. */
async function readSwarmPlanTasks(cliDir: string, conversationId: string): Promise<Map<string, string>> {
  const tasks = new Map<string, string>();
  const file = path.join(swarmDir(cliDir, conversationId), "plan.json");
  const raw = await fs.readFile(file, "utf8").catch(() => null);
  if (!raw) return tasks;
  try {
    const parsed = JSON.parse(raw) as { tasks?: unknown };
    if (!parsed?.tasks || typeof parsed.tasks !== "object" || Array.isArray(parsed.tasks)) return tasks;
    for (const [key, value] of Object.entries(parsed.tasks as Record<string, unknown>)) {
      const text = nonEmptyString(value);
      if (text) tasks.set(key, text);
    }
    return tasks;
  } catch {
    return tasks;
  }
}

function resolveSwarmDisplayName(
  rosterName: string | null,
  planTask: string | null,
  brief: string | null,
): string | null {
  const explicit = extractSwarmBriefLabel(brief);
  if (explicit) return explicit;
  // Let the built-in stall monitor use the localized "监工" / "Monitor" label instead of a long task sentence.
  if (rosterName && /^monitor(?:-\d+)?$/i.test(rosterName)) return null;
  return cleanSwarmPlanLabel(planTask);
}

/** Reads `.system_generated/swarm/board.jsonl` for a conversation. */
async function readSwarmBoard(cliDir: string, conversationId: string): Promise<BoardPost[]> {
  const file = path.join(swarmDir(cliDir, conversationId), "board.jsonl");
  const raw = await fs.readFile(file, "utf8").catch(() => null);
  if (!raw) return [];
  const posts: BoardPost[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        seq?: unknown;
        agent?: unknown;
        text?: unknown;
        timestamp?: unknown;
        time?: unknown;
      };
      if (typeof parsed.agent !== "string" || typeof parsed.text !== "string") continue;
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : posts.length + 1;
      const at = normalizeTimestamp(nonEmptyString(parsed.timestamp) ?? nonEmptyString(parsed.time));
      posts.push({ seq, agent: parsed.agent, text: parsed.text, at });
    } catch {
      // Ignore incomplete/malformed lines.
    }
  }
  posts.sort((a, b) => a.seq - b.seq);
  return posts;
}

function findBoardBrief(posts: readonly BoardPost[], workerName: string | null): string | null {
  if (!workerName || posts.length === 0) return null;
  // Prefer the coordinator's assignment post explicitly addressed to `@<workerName>` at the start
  // of the post; never match an unrelated worker's brief that merely mentions `@<workerName>` in its body.
  for (const post of posts) {
    if (post.agent === "coordinator" && startsWithMention(post.text, workerName)) {
      return stripLeadingMention(post.text, workerName);
    }
  }
  for (const post of posts) {
    if (post.agent !== workerName && startsWithMention(post.text, workerName)) {
      return stripLeadingMention(post.text, workerName);
    }
  }
  return null;
}

function findBoardReport(
  posts: readonly BoardPost[],
  workerName: string | null,
): { at: string | null; content: string } | null {
  if (!workerName || posts.length === 0) return null;
  const byAgent = posts.filter((post) => post.agent === workerName);
  if (byAgent.length === 0) return null;
  const preferred = byAgent.filter(
    (post) => mentionsAgent(post.text, "coordinator") || /\[done\]/i.test(post.text),
  );
  const chosen = preferred.length > 0 ? preferred[preferred.length - 1]! : byAgent[byAgent.length - 1]!;
  return { at: chosen.at, content: chosen.text };
}

function summarySortTime(summary: SubagentSummary): number {
  const ts = parseTime(summary.updatedAt ?? summary.startedAt);
  return Number.isFinite(ts) ? ts : -Infinity;
}

/** Lists user-facing artifact files saved directly under a subagent's brain directory. */
async function listArtifacts(cliDir: string, conversationId: string): Promise<SubagentArtifactInfo[]> {
  const root = brainDir(cliDir, conversationId);
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return [];
  const found: SubagentArtifactInfo[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".metadata.json") || entry.name.endsWith(".resolved")) continue;
      const stat = await fs.stat(full).catch(() => null);
      if (!stat) continue;
      const rel = path.relative(root, full).split(path.sep).join("/");
      found.push({
        path: rel,
        name: entry.name,
        size: stat.size,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        isMarkdown: /\.(md|markdown)$/i.test(entry.name),
      });
    }
  }
  await walk(root, 0);
  return found.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 40);
}

export type ConversationCostLookup = (
  conversationId: string,
) => Promise<{ cost: number | null; pricedRequests: number; unpricedRequests: number } | null>;

export class SubagentReader {
  private readonly logs = new Map<string, CachedLog>();
  private readonly toolSummariesCache = new Map<string, CachedToolSummaries>();
  private readonly listCache = new Map<string, { at: number; hasCost: boolean; value: SubagentList }>();
  private readonly inboxCache = new Map<string, {
    dirMtimeMs: number;
    names: string[];
    files: Map<string, CachedInboxFile>;
  }>();
  private readonly firstSeenDescriptor = new Map<string, number>();
  private readonly agents: ContextReader;
  private readonly cliDir: string;
  private readonly costLookup?: ConversationCostLookup;

  constructor(agents: ContextReader, cliDir: string = REAL_CLI_DIR, costLookup?: ConversationCostLookup) {
    this.agents = agents;
    this.cliDir = cliDir;
    this.costLookup = costLookup;
  }

  private rememberList(agentId: string, entry: { at: number; hasCost: boolean; value: SubagentList }): void {
    this.listCache.delete(agentId);
    this.listCache.set(agentId, entry);
    if (this.listCache.size > MAX_LIST_CACHE) {
      const oldest = this.listCache.keys().next().value;
      if (oldest) this.listCache.delete(oldest);
    }
  }

  private rememberLog(file: string, entry: CachedLog): void {
    this.logs.delete(file);
    this.logs.set(file, entry);
    if (this.logs.size > MAX_LOG_CACHE) {
      const oldest = this.logs.keys().next().value;
      if (oldest) this.logs.delete(oldest);
    }
  }

  private rememberToolSummaries(conversationId: string, entry: CachedToolSummaries): void {
    this.toolSummariesCache.delete(conversationId);
    this.toolSummariesCache.set(conversationId, entry);
    if (this.toolSummariesCache.size > MAX_LOG_CACHE) {
      const oldest = this.toolSummariesCache.keys().next().value;
      if (oldest) this.toolSummariesCache.delete(oldest);
    }
  }

  /**
   * Reads a conversation log incrementally. agy appends a line per step and rewrites a step's line
   * while it runs, so reading resumes at the earliest step that may still change.
   */
  private async rows(conversationId: string): Promise<{ rows: Row[]; mtimeMs: number } | null> {
    const file = logPath(this.cliDir, conversationId);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return null;
    const cached = this.logs.get(file);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      this.rememberLog(file, cached);
      return { rows: cached.rows, mtimeMs: stat.mtimeMs };
    }
    let keep = 0;
    if (cached?.rows.length) {
      keep = cached.rows.length - 1;
      for (let index = Math.max(0, cached.rows.length - RESUME_WINDOW); index < cached.rows.length; index += 1) {
        if (UNFINISHED.has(cached.rows[index]!.status ?? "")) {
          keep = index;
          break;
        }
      }
    }
    const offset = cached?.rows.length ? cached.starts[keep]! : 0;
    const parsed = await readRows(file, offset, stat.size);
    // The first line read must be the step it resumes at; anything else means the file was rewritten.
    const aligned =
      !cached?.rows.length || (parsed !== null && parsed.rows[0]?.step_index === cached.rows[keep]!.step_index);
    const next: CachedLog = aligned && parsed
      ? {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          rows: [...(cached?.rows.slice(0, keep) ?? []), ...parsed.rows],
          starts: [...(cached?.starts.slice(0, keep) ?? []), ...parsed.starts],
        }
      : { size: stat.size, mtimeMs: stat.mtimeMs, ...((await readRows(file, 0, stat.size)) ?? { rows: [], starts: [] }) };
    dedupe(next);
    this.rememberLog(file, next);
    return { rows: next.rows, mtimeMs: stat.mtimeMs };
  }

  /**
   * Multi-source child discovery for a conversation:
   * 1. `transcript.jsonl` (`invoke_subagent`, `manage_subagents`, `swarm` `add` & `kill`),
   * 2. `.system_generated/swarm/members.json`,
   * 3. `.system_generated/subagents/*.json`.
   * Deduplicated by conversation id while preserving the richest metadata across sources.
   */
  private async discoverChildren(conversationId: string): Promise<{ children: Child[]; swarmTitle: string | null }> {
    const [log, swarmMembers, registry] = await Promise.all([
      this.rows(conversationId),
      readSwarmMembers(this.cliDir, conversationId),
      readSubagentRegistry(this.cliDir, conversationId),
    ]);

    const byId = new Map<string, Child>();
    const killedIds = new Map<string, string>();
    const killedSwarmNames = new Map<string, string>();
    const listed = new Map<string, { role: string | null; type: string | null }>();

    const upsert = (incoming: {
      id: string;
      role?: string | null;
      type?: string | null;
      origin: SubagentOrigin;
      task?: string;
      killedAt?: string | null;
      trustedParent?: boolean;
      fallbackModel?: string | null;
      swarmWakeMode?: string | null;
      swarmKilled?: boolean;
      authoritativeAlive?: boolean;
      preferRole?: boolean;
      descriptorMtimeMs?: number;
    }) => {
      const existing = byId.get(incoming.id);
      if (!existing) {
        byId.set(incoming.id, {
          id: incoming.id,
          role: incoming.role ?? null,
          type: incoming.type ?? null,
          origin: incoming.origin,
          task: incoming.task ?? "",
          killedAt: incoming.killedAt ?? null,
          trustedParent: Boolean(incoming.trustedParent),
          fallbackModel: incoming.fallbackModel ?? null,
          swarmWakeMode: incoming.swarmWakeMode ?? null,
          swarmKilled: Boolean(incoming.swarmKilled),
          authoritativeAlive: Boolean(incoming.authoritativeAlive),
          descriptorMtimeMs: incoming.descriptorMtimeMs,
        });
        return;
      }
      if (incoming.origin === "swarm") existing.origin = "swarm";
      if (incoming.role && (incoming.preferRole || !existing.role)) existing.role = incoming.role;
      if (incoming.type && !existing.type) existing.type = incoming.type;
      if (incoming.task && !existing.task) existing.task = incoming.task;
      if (incoming.killedAt !== undefined && incoming.killedAt !== null) {
        if (existing.killedAt === null || (!existing.killedAt && incoming.killedAt)) {
          existing.killedAt = incoming.killedAt;
        }
      }
      if (incoming.trustedParent) existing.trustedParent = true;
      if (incoming.fallbackModel) existing.fallbackModel = incoming.fallbackModel;
      if (incoming.descriptorMtimeMs) existing.descriptorMtimeMs = incoming.descriptorMtimeMs;
      if (incoming.swarmWakeMode !== undefined && incoming.swarmWakeMode !== null) {
        existing.swarmWakeMode = incoming.swarmWakeMode;
      }
      if (incoming.swarmKilled) {
        existing.swarmKilled = true;
        existing.authoritativeAlive = false;
      } else if (incoming.authoritativeAlive) {
        existing.authoritativeAlive = true;
      }
    };

    if (log) {
      let queue: ToolCall[] = [];
      for (const row of log.rows) {
        if (row.type === "PLANNER_RESPONSE") {
          // A result that never arrived must not shift the next response's pairing.
          queue = [...(row.tool_calls ?? [])];
          const at = row.created_at ?? "";
          for (const call of queue) {
            if (call.name === "manage_subagents") {
              const action = argText(call, "Action");
              if (action === "kill") {
                const ids = argValue(call.args?.ConversationIds);
                for (const id of Array.isArray(ids) ? ids : []) {
                  if (typeof id === "string") killedIds.set(id, at);
                }
              } else if (action === "kill_all") {
                // Every subagent spawned before this `kill_all` call was terminated.
                for (const child of byId.values()) {
                  if (!killedIds.has(child.id)) killedIds.set(child.id, at);
                }
              }
            } else if (call.name === "swarm") {
              const action = argText(call, "action");
              if (action === "kill") {
                const targetName = argText(call, "name");
                if (targetName) {
                  killedSwarmNames.set(targetName, at);
                  // Apply immediately only to swarm workers already spawned before this `kill` step,
                  // so a newer worker re-added later under the same role name is not marked killed.
                  for (const child of byId.values()) {
                    if (child.origin === "swarm" && matchesSwarmKillTarget(child.role, targetName) && !killedIds.has(child.id)) {
                      killedIds.set(child.id, at);
                    }
                  }
                }
              }
            }
          }
          continue;
        }
        if (row.type !== "GENERIC") continue;
        const call = queue.shift();
        if (!call || !row.content) continue;
        if (call.name === "manage_subagents") {
          for (const [id, entry] of listedRoles(row.content)) listed.set(id, entry);
          continue;
        }
        if (call.name === "invoke_subagent") {
          const id = CREATED_ID.exec(row.content)?.[1];
          if (!id || !UUID.test(id) || id === conversationId) continue;
          upsert({
            id,
            role: argText(call, "Role"),
            type: argText(call, "TypeName"),
            origin: "subagent",
            task: argText(call, "Prompt") ?? "",
          });
          continue;
        }
        if (call.name === "swarm") {
          const action = argText(call, "action");
          if (action !== "add") continue;
          const brief = argText(call, "brief") ?? "";
          const spawned = parseSwarmAddResults(row.content, call);
          for (const entry of spawned) {
            if (entry.id === conversationId) continue;
            upsert({
              id: entry.id,
              role: entry.name,
              type: "worker",
              origin: "swarm",
              task: brief,
              fallbackModel: entry.model,
              preferRole: Boolean(entry.name),
            });
          }
        }
      }
    }

    // Merge `.system_generated/swarm/members.json` (authoritative swarm roster & live wake_mode).
    for (const member of swarmMembers.members) {
      upsert({
        id: member.id,
        role: member.name,
        type: member.type,
        origin: "swarm",
        killedAt: member.killed ? "" : null,
        trustedParent: true,
        fallbackModel: member.model,
        swarmWakeMode: member.wakeMode,
        swarmKilled: member.killed,
        authoritativeAlive: !member.killed,
        preferRole: true,
        descriptorMtimeMs: member.mtimeMs,
      });
    }

    // Merge `.system_generated/subagents/*.json` (authoritative agy subagent/worker registry).
    for (const entry of registry) {
      upsert({
        id: entry.id,
        role: entry.role,
        type: entry.type,
        origin: entry.origin,
        killedAt: entry.killed ? "" : null,
        trustedParent: true,
        descriptorMtimeMs: entry.mtimeMs,
      });
    }

    // Apply `manage_subagents` roles/kills and `swarm kill` timestamps across discovered children.
    for (const child of byId.values()) {
      if (killedIds.has(child.id) && !child.authoritativeAlive) {
        const at = killedIds.get(child.id) ?? "";
        if (child.killedAt === null || (!child.killedAt && at)) child.killedAt = at;
      }
      // Name-based `swarm kill` fallback only fills timestamps for workers already marked killed in
      // authoritative registries (or absent from `members.json` and not spawned after the kill).
      if (child.origin === "swarm" && !child.authoritativeAlive && child.swarmKilled && killedSwarmNames.size > 0) {
        for (const [targetName, at] of killedSwarmNames) {
          if (matchesSwarmKillTarget(child.role, targetName)) {
            if (child.killedAt === null || (!child.killedAt && at)) child.killedAt = at;
            break;
          }
        }
      }
      const entry = listed.get(child.id);
      if (entry) {
        child.role ??= entry.role;
        child.type ??= entry.type;
      }
    }

    return { children: [...byId.values()], swarmTitle: swarmMembers.title };
  }

  /** Messages a conversation received, by sender (incrementally cached by file mtime & size). */
  private async reports(conversationId: string): Promise<Map<string, { at: string | null; content: string }>> {
    const result = new Map<string, { at: string | null; content: string }>();
    const dir = inboxDir(this.cliDir, conversationId);
    const dirStat = await fs.stat(dir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      this.inboxCache.delete(conversationId);
      return result;
    }
    const remember = (file: CachedInboxFile): void => {
      if (!file.sender) return;
      const previous = result.get(file.sender);
      if (!previous || (file.at && (!previous.at || file.at > previous.at))) {
        result.set(file.sender, { at: file.at, content: file.content });
      }
    };
    const cachedInbox = this.inboxCache.get(conversationId);
    const names = cachedInbox?.dirMtimeMs === dirStat.mtimeMs
      ? cachedInbox.names
      : await fs.readdir(dir).catch(() => null);
    if (!names) {
      this.inboxCache.delete(conversationId);
      return result;
    }
    const nextFiles = new Map<string, CachedInboxFile>();
    for (const name of names) {
      if (!name.endsWith(".json") || name === "read.json") continue;
      const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      const prevCached = cachedInbox?.files.get(name);
      if (
        prevCached && prevCached.mtimeMs === stat.mtimeMs &&
        prevCached.ctimeMs === stat.ctimeMs && prevCached.size === stat.size
      ) {
        nextFiles.set(name, prevCached);
        remember(prevCached);
        continue;
      }
      try {
        const message = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as {
          sender?: unknown;
          timestamp?: unknown;
          content?: unknown;
        };
        const sender = typeof message.sender === "string" && typeof message.content === "string" ? message.sender : null;
        const at = typeof message.timestamp === "string" ? message.timestamp : null;
        const content = typeof message.content === "string" ? message.content : "";
        const file: CachedInboxFile = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, sender, at, content };
        nextFiles.set(name, file);
        remember(file);
      } catch {
        // Not a message file.
      }
    }
    this.inboxCache.delete(conversationId);
    this.inboxCache.set(conversationId, { dirMtimeMs: dirStat.mtimeMs, names, files: nextFiles });
    while (this.inboxCache.size > MAX_INBOX_CACHE) {
      const oldest = this.inboxCache.keys().next().value;
      if (oldest) this.inboxCache.delete(oldest);
      else break;
    }
    return result;
  }

  private async summarize(
    child: Child,
    parentId: string,
    depth: number,
    reported: { at: string | null; content: string } | undefined,
    boardBrief: string | null,
    planTask: string | null,
    parentClosed: boolean,
    knownLog?: { rows: Row[]; mtimeMs: number } | null,
    skipCost = false,
  ): Promise<SubagentSummary> {
    const log = knownLog ?? await this.rows(child.id);
    const rows = log?.rows ?? [];
    let tools = 0;
    let input = 0;
    let output = 0;
    let cached = 0;
    let model: string | null = null;
    let lastCall: ToolCall | null = null;
    let lastInputTime = NaN;
    for (const row of rows) {
      tools += row.tool_calls?.length ?? 0;
      input += row.input_tokens ?? 0;
      output += row.output_tokens ?? 0;
      cached += row.cache_read_tokens ?? 0;
      if (row.model) model = row.model;
      if ((row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") && !isHookRow(row)) {
        const at = parseTime(row.created_at);
        if (Number.isFinite(at)) lastInputTime = at;
      }
      const calls = row.tool_calls ?? [];
      if (calls.length) lastCall = calls[calls.length - 1]!;
    }
    const last = rows[rows.length - 1];
    const dbStat = await fs
      .stat(path.join(this.cliDir, "conversations", `${child.id}.db-wal`))
      .catch(() => fs.stat(path.join(this.cliDir, "conversations", `${child.id}.db`)).catch(() => null));
    const touched = Math.max(log?.mtimeMs ?? 0, dbStat?.mtimeMs ?? 0);
    const finalAnswer = last?.type === "PLANNER_RESPONSE" && last.status === "DONE" && !(last.tool_calls?.length);
    // A report only covers the latest turn if it was sent after (or alongside) the latest input to the subagent.
    const reportedMs = parseTime(reported?.at);
    const reportedCurrentTurn = Boolean(
      reported && (!Number.isFinite(lastInputTime) || !Number.isFinite(reportedMs) || reportedMs >= lastInputTime - 2000),
    );
    // A tool error is routine; an error in the model's own step ends the run.
    const failed = Boolean(last && (last.type?.includes("ERROR") || (last.status === "ERROR" && last.type !== "GENERIC")));

    const isKilled = child.killedAt !== null || child.swarmKilled;
    const wakeMode = child.swarmWakeMode;
    const isSwarmWaiting =
      child.origin === "swarm" &&
      !isKilled &&
      (wakeMode === "waiting" || wakeMode === "mentions" || wakeMode === "all" || wakeMode === "anything");
    const parkedOnSwarmWait =
      child.origin === "swarm" &&
      lastCall?.name === "swarm_wait" &&
      last?.type === "GENERIC" &&
      last.status === "DONE";
    const settledTurn = finalAnswer || parkedOnSwarmWait;
    const isSwarmWorking =
      child.origin === "swarm" &&
      !isKilled &&
      wakeMode === "working" &&
      !parentClosed &&
      (touched === 0 || Date.now() - touched <= STALE_MS);

    let state: SubagentState;
    let phase: "thinking" | "tool" | null = null;
    if (isKilled && !(settledTurn && reportedCurrentTurn)) {
      state = "stopped";
    } else if (isKilled) {
      state = "done";
    } else if (!last) {
      if (isSwarmWaiting) state = reportedCurrentTurn ? "done" : parentClosed ? "stopped" : "idle";
      else state = parentClosed ? "stopped" : "running";
      if (state === "running") phase = "thinking";
    } else if (last.status === "CANCELED" || last.status === "INTERRUPTED") {
      state = "stopped";
    } else if (failed) {
      state = "failed";
    } else if (isSwarmWorking) {
      state = "running";
      phase =
        (last.type === "PLANNER_RESPONSE" && last.tool_calls?.length && last.status === "DONE") ||
        (last.type === "GENERIC" && last.status === "RUNNING")
          ? "tool"
          : "thinking";
    } else if (isSwarmWaiting || parkedOnSwarmWait) {
      state = reportedCurrentTurn ? "done" : parentClosed ? "stopped" : "idle";
    } else if (finalAnswer) {
      state = reportedCurrentTurn ? "done" : parentClosed ? "stopped" : "idle";
    } else {
      state = "running";
      phase = last.type === "PLANNER_RESPONSE" && last.tool_calls?.length && last.status === "DONE" ? "tool" : "thinking";
      if (last.type === "GENERIC" && last.status === "RUNNING") phase = "tool";
    }
    if (state === "running" && (parentClosed || (touched > 0 && Date.now() - touched > STALE_MS))) {
      state = "stopped";
      phase = null;
    }

    const activity =
      state === "running" && phase === "thinking"
        ? null
        : lastCall
          ? `${lastCall.name}${describeCall(lastCall) ? ` · ${describeCall(lastCall)}` : ""}`
          : null;
    const updatedAt = last?.created_at ?? (touched ? new Date(touched).toISOString() : null);

    let taskText: string;
    if (child.origin === "swarm") {
      const initialBodies = rows
        .filter((row) => (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") && !isHookRow(row))
        .slice(0, 5)
        .map((row) => messageBody(row.content ?? ""))
        .filter(Boolean);
      const substantiveInitial =
        initialBodies.find((body) => !SWARM_NUDGE_BODY.test(body) && !SWARM_BOOT_BODY.test(body)) ??
        initialBodies[0] ??
        "";
      taskText = boardBrief || child.task || substantiveInitial;
    } else {
      // The child's own first delegation message holds the whole task; skip leading hook injections.
      const nonHookSystem = rows.filter((row) => row.type === "SYSTEM_MESSAGE" && !isHookRow(row));
      const delegationRow =
        nonHookSystem.find((row) => extractDelegationSender(row.type ?? null, row.content ?? null) !== null) ??
        nonHookSystem[0];
      taskText = messageBody(delegationRow?.content ?? "") || child.task;
    }

    const displayName =
      child.origin === "swarm" ? resolveSwarmDisplayName(child.role, planTask, taskText) : null;
    // Compute authoritative per-request API cost when requested (skipped on lightweight count/artifact scans).
    const costInfo = !skipCost && this.costLookup ? await this.costLookup(child.id).catch(() => null) : null;

    return {
      id: child.id,
      parentId,
      depth,
      role: child.role,
      displayName,
      type: child.type,
      origin: child.origin,
      task: oneLine(taskText, 600),
      state,
      phase,
      activity,
      steps: rows.length,
      tools,
      model: model ?? child.fallbackModel,
      inputTokens: input,
      outputTokens: output,
      cachedTokens: cached,
      startedAt: rows[0]?.created_at ?? null,
      updatedAt,
      reportedAt: reportedCurrentTurn ? (reported?.at ?? null) : null,
      ...(costInfo
        ? {
            estimatedCostUsd: costInfo.cost,
            pricedRequests: costInfo.pricedRequests,
            unpricedRequests: costInfo.unpricedRequests,
          }
        : {}),
    };
  }

  private async collect(
    conversationId: string,
    depth: number,
    parentClosed: boolean,
    skipCost = false,
    originFilter: "swarm" | "all" = "swarm",
  ): Promise<{ summaries: SubagentSummary[]; swarmTitle: string | null }> {
    if (depth > MAX_DEPTH) return { summaries: [], swarmTitle: null };
    const { children: rawChildren, swarmTitle } = await this.discoverChildren(conversationId);
    const children =
      originFilter === "swarm" && depth === 1
        ? rawChildren.filter((child) => child.origin === "swarm")
        : rawChildren;
    if (!children.length) return { summaries: [], swarmTitle };
    const hasSwarm = children.some((child) => child.origin === "swarm");
    const [inbox, boardPosts, planTasks] = await Promise.all([
      this.reports(conversationId),
      hasSwarm ? readSwarmBoard(this.cliDir, conversationId) : Promise.resolve([] as BoardPost[]),
      hasSwarm ? readSwarmPlanTasks(this.cliDir, conversationId) : Promise.resolve(new Map<string, string>()),
    ]);

    const nodes: Array<{ summary: SubagentSummary; descendants: SubagentSummary[]; index: number }> = [];
    for (const [index, child] of children.entries()) {
      const own = await this.rows(child.id);
      // Only a conversation whose initial messages came from this parent is its child,
      // unless directly registered in the parent's own `swarm/members.json` or `subagents/*.json`.
      if (!child.trustedParent && own && sentBy(own.rows, conversationId) === false) continue;
      // Use the descriptor mtime (or first-observed timestamp) instead of Date.now() so a worker that
      // never writes a transcript still expires after STALE_MS instead of looking forever running.
      let knownLog: { rows: Row[]; mtimeMs: number } | null = own;
      if (!knownLog) {
        const key = child.id.toLowerCase();
        let mtimeMs = child.descriptorMtimeMs;
        if (!mtimeMs) {
          mtimeMs = this.firstSeenDescriptor.get(key);
          if (!mtimeMs) {
            mtimeMs = Date.now();
            this.firstSeenDescriptor.set(key, mtimeMs);
            if (this.firstSeenDescriptor.size > 500) {
              const oldest = this.firstSeenDescriptor.keys().next().value;
              if (oldest) this.firstSeenDescriptor.delete(oldest);
            }
          }
        }
        knownLog = { rows: [], mtimeMs };
      }
      const boardReport = child.origin === "swarm" ? findBoardReport(boardPosts, child.role) : null;
      const boardBrief = child.origin === "swarm" ? findBoardBrief(boardPosts, child.role) : null;
      const planTask = child.origin === "swarm" && child.role ? (planTasks.get(child.role) ?? null) : null;
      const reported = boardReport ?? inbox.get(child.id);
      const summary = await this.summarize(
        child,
        conversationId,
        depth,
        reported,
        boardBrief,
        planTask,
        parentClosed,
        knownLog,
        skipCost,
      );
      const nested = await this.collect(
        child.id,
        depth + 1,
        parentClosed || summary.state === "stopped",
        skipCost,
        originFilter,
      );
      nodes.push({ summary, descendants: nested.summaries, index });
    }

    // Sort by semantic priority (running -> failed -> idle -> done -> stopped),
    // then reverse-chronological (`updatedAt ?? startedAt` descending), keeping nested children grouped.
    nodes.sort((a, b) => {
      const stateDelta =
        (STATE_SORT_ORDER[a.summary.state] ?? 5) - (STATE_SORT_ORDER[b.summary.state] ?? 5);
      if (stateDelta !== 0) return stateDelta;
      const timeDelta = summarySortTime(b.summary) - summarySortTime(a.summary);
      if (timeDelta !== 0 && Number.isFinite(timeDelta)) return timeDelta;
      return a.index - b.index;
    });

    const summaries: SubagentSummary[] = [];
    for (const node of nodes) {
      summaries.push(node.summary, ...node.descendants);
    }
    return { summaries, swarmTitle };
  }

  private async currentRoot(paseo: PaseoApi, agentId: string) {
    const info = await this.agents.conversationOf(paseo, agentId, { fresh: true });
    const nextConvId = info?.conversationId ?? null;
    for (const cacheKey of [`${agentId}:swarm`, `${agentId}:all`]) {
      const cached = this.listCache.get(cacheKey);
      if (cached && cached.value.conversationId !== nextConvId) {
        this.forget(agentId);
        break;
      }
    }
    return info;
  }

  async list(
    paseo: PaseoApi,
    agentId: string,
    options?:
      | ScanBudget
      | { budget?: ScanBudget; expectedConversationId?: string; skipCost?: boolean; origin?: "swarm" | "all" },
  ): Promise<SubagentList> {
    const {
      budget,
      expectedConversationId,
      skipCost = false,
      origin = "swarm",
    } = options && "dirsLeft" in options ? { budget: options } : options ?? {};
    const info = await this.currentRoot(paseo, agentId);
    const conversationId = info?.conversationId ?? null;
    if (expectedConversationId && expectedConversationId !== conversationId) {
      return { conversationId, swarmTitle: null, subagents: [] };
    }
    const cacheKey = `${agentId}:${origin}`;
    const cached = this.listCache.get(cacheKey);
    if (
      cached &&
      cached.value.conversationId === conversationId &&
      Date.now() - cached.at < 2500 &&
      (skipCost || cached.hasCost)
    ) {
      this.rememberList(cacheKey, cached);
      return cached.value;
    }
    const value: SubagentList = { conversationId, swarmTitle: null, subagents: [] };
    if (conversationId) {
      const collected = await this.collect(conversationId, 1, info?.closed ?? false, skipCost, origin);
      const latest = await this.currentRoot(paseo, agentId);
      if (latest?.conversationId !== conversationId) {
        return { conversationId: latest?.conversationId ?? null, swarmTitle: null, subagents: [] };
      }
      value.subagents = collected.summaries;
      value.swarmTitle = collected.swarmTitle;
    }
    if (!budget) {
      const currentCached = this.listCache.get(cacheKey);
      if (!skipCost || !currentCached?.hasCost || Date.now() - currentCached.at >= 2500) {
        this.rememberList(cacheKey, { at: Date.now(), hasCost: !skipCost, value });
      }
    }
    return value;
  }

  async counts(
    paseo: PaseoApi,
    agentIds: readonly string[],
  ): Promise<
    Record<
      string,
      { total: number; running: number; failed: number; settledIds: string[]; failedIds: string[] }
    >
  > {
    const result: Record<
      string,
      { total: number; running: number; failed: number; settledIds: string[]; failedIds: string[] }
    > = {};
    await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        const list = await this.list(paseo, agentId, { skipCost: true }).catch(() => null);
        if (!list) return;
        const runningCount = list.subagents.filter((subagent) => subagent.state === "running").length;
        const archivable = list.subagents.filter(
          (subagent) => subagent.state !== "running" && subagent.state !== "idle",
        );
        const failed = archivable.filter((subagent) => subagent.state === "failed");
        result[agentId] = {
          total: list.subagents.length,
          running: runningCount,
          failed: failed.length,
          settledIds: archivable.map((subagent) => subagent.id),
          failedIds: failed.map((subagent) => subagent.id),
        };
      }),
    );
    return result;
  }

  async detail(
    paseo: PaseoApi,
    agentId: string,
    subagentId: string,
    options?: { full?: boolean; origin?: "swarm" | "all" },
  ): Promise<SubagentDetail> {
    const list = await this.list(paseo, agentId, options?.origin ? { origin: options.origin } : undefined);
    const summary = list.subagents.find((subagent) => subagent.id === subagentId) ?? null;
    const empty: SubagentDetail = { summary: null, entries: [], report: null, artifacts: [], truncated: false, totalEntries: 0 };
    // Only conversations this agent created can be read through it.
    if (!summary || !this.belongsToRoot(list, subagentId)) return empty;
    const [log, inbox, artifacts, boardPosts] = await Promise.all([
      this.rows(subagentId),
      this.reports(summary.parentId),
      listArtifacts(this.cliDir, subagentId),
      summary.origin === "swarm" ? readSwarmBoard(this.cliDir, summary.parentId) : Promise.resolve([] as BoardPost[]),
    ]);
    if ((await this.currentRoot(paseo, agentId))?.conversationId !== list.conversationId) return empty;
    const rows = log?.rows ?? [];
    const entries: TranscriptEntry[] = [];
    const open: TranscriptEntry["tools"] = [];
    let sendMessageReport: string | null = null;
    let postMessageReport: string | null = null;
    for (const row of rows) {
      if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
        if (isHookRow(row)) continue;
        entries.push({
          index: row.step_index,
          kind: entries.length === 0 ? "task" : "message",
          at: row.created_at ?? null,
          text: clip(messageBody(row.content ?? ""), 4000),
          thinking: null,
          tools: [],
          model: null,
        });
        continue;
      }
      if (row.type === "PLANNER_RESPONSE") {
        const tools = (row.tool_calls ?? []).map((call) => {
          const recipient = argText(call, "Recipient");
          if (call.name === "send_message" && (!recipient || recipient === summary.parentId)) {
            sendMessageReport = argText(call, "Message") ?? sendMessageReport;
          }
          if (call.name === "post_message") {
            const text = argText(call, "text");
            if (text) postMessageReport = text;
          }
          return { name: call.name, summary: describeCall(call), output: null, failed: false };
        });
        // Results of an interrupted response never arrive; they must not shift this one's.
        open.length = 0;
        open.push(...tools);
        entries.push({
          index: row.step_index,
          kind: row.status === "ERROR" ? "error" : "response",
          at: row.created_at ?? null,
          text: clip(row.content, 4000),
          thinking: clip(row.thinking, 1500),
          tools,
          model: row.model ?? null,
        });
        continue;
      }
      if (row.type === "GENERIC") {
        const tool = open.shift();
        if (tool) {
          tool.output = clip(stripTimes(row.content ?? ""), 1200);
          tool.failed = row.status === "ERROR";
        }
        continue;
      }
      if (row.type?.includes("ERROR") || row.status === "ERROR") {
        entries.push({
          index: row.step_index,
          kind: "error",
          at: row.created_at ?? null,
          text: clip(row.content, 1200),
          thinking: null,
          tools: [],
          model: null,
        });
      }
    }
    const boardBrief = summary.origin === "swarm" ? findBoardBrief(boardPosts, summary.role) : null;
    const boardReport = summary.origin === "swarm" ? findBoardReport(boardPosts, summary.role)?.content ?? null : null;
    const inboxReport = inbox.get(subagentId)?.content ?? null;
    if (
      summary.origin === "swarm" &&
      entries[0]?.kind === "task" &&
      (!entries[0].text || SWARM_BOOT_BODY.test(entries[0].text) || SWARM_NUDGE_BODY.test(entries[0].text))
    ) {
      const preferredTask = clip(boardBrief ?? summary.task, 4000);
      if (preferredTask && !SWARM_BOOT_BODY.test(preferredTask) && !SWARM_NUDGE_BODY.test(preferredTask)) {
        entries[0] = { ...entries[0], text: preferredTask };
      }
    }
    const limit = options?.full ? 5000 : MAX_ENTRIES;
    const truncated = entries.length > limit;
    const task = entries[0]?.kind === "task" ? entries[0] : null;
    return {
      summary,
      // Keep the task when only the latest steps fit.
      entries: truncated ? [...(task ? [task] : []), ...entries.slice(-(limit - 1))] : entries,
      report: boardReport ?? inboxReport ?? sendMessageReport ?? postMessageReport,
      artifacts,
      truncated,
      totalEntries: entries.length,
    };
  }

  /** Reads an artifact written by a subagent inside its own brain folder (never follows symlinks). */
  async artifact(
    paseo: PaseoApi,
    agentId: string,
    subagentId: string,
    relativePath: string,
  ): Promise<{
    path: string;
    content: string;
    truncated: boolean;
    isMarkdown: boolean;
    kind: ArtifactKind;
    size: number;
    dataUri: string | null;
    tooLarge: boolean;
  }> {
    if (!UUID.test(subagentId)) throw new Error("Invalid subagent id.");
    const list = await this.list(paseo, agentId);
    if (!this.belongsToRoot(list, subagentId)) {
      throw new Error("That subagent does not belong to this agent.");
    }
    const root = brainDir(this.cliDir, subagentId);
    const { cleaned, segments } = splitArtifactPath(relativePath);
    const kind = classifyArtifactKind(cleaned);
    const limit = kind === "image" ? MAX_IMAGE_BYTES : kind === "binary" ? 0 : MAX_ARTIFACT_BYTES;
    const result = await readSafeRelativeFile(root, segments, limit, { rejectIfTooLarge: kind === "image" });
    if ((await this.currentRoot(paseo, agentId))?.conversationId !== list.conversationId) {
      throw new Error("That subagent does not belong to this agent.");
    }
    if (kind === "image") {
      if (result.tooLarge) {
        return {
          path: cleaned,
          content: "",
          truncated: false,
          isMarkdown: false,
          kind,
          size: result.size,
          dataUri: null,
          tooLarge: true,
        };
      }
      const mime = IMAGE_MIME[path.extname(cleaned).toLowerCase()] ?? "image/png";
      return {
        path: cleaned,
        content: "",
        truncated: false,
        isMarkdown: false,
        kind,
        size: result.size,
        dataUri: `data:${mime};base64,${result.buffer.toString("base64")}`,
        tooLarge: false,
      };
    }
    if (kind === "binary") {
      return {
        path: cleaned,
        content: "",
        truncated: false,
        isMarkdown: false,
        kind,
        size: result.size,
        dataUri: null,
        tooLarge: false,
      };
    }
    return {
      path: cleaned,
      content: decodeTextPrefix(result),
      truncated: result.truncated,
      isMarkdown: kind === "markdown",
      kind,
      size: result.size,
      dataUri: null,
      tooLarge: false,
    };
  }

  /**
   * Maps `run_command` CommandLine values from the parent conversation's transcript
   * back to their model-written `toolSummary` labels, since Paseo's ACP adapter does not
   * forward `toolSummary` into `metadata.description`.
   *
   * Prefers `transcript_full.jsonl` (untruncated native JSON strings, streamed line-by-line
   * with stat-based caching so large tool outputs stay out of memory) and falls back to
   * compact `transcript.jsonl` when only the compact log exists. Ambiguous prefixes shared by
   * commands with different summaries are dropped instead of mislabeling new commands.
   */
  async toolSummaries(paseo: PaseoApi, agentId: string): Promise<ToolSummaries> {
    const rootId = async () => typeof this.agents.conversationOf === "function"
      ? (await this.currentRoot(paseo, agentId))?.conversationId
      : this.agents.conversationId(paseo, agentId);
    const conversationId = await rootId();
    const empty = { byCommand: {}, prefixes: [] };
    if (!conversationId) return empty;
    const summaries = await this.readToolSummaries(conversationId);
    if (await rootId() === conversationId) return summaries;
    this.toolSummariesCache.delete(conversationId);
    return empty;
  }

  private async readToolSummaries(conversationId: string): Promise<ToolSummaries> {
    const fullFile = fullLogPath(this.cliDir, conversationId);
    const fullStat = await fs.stat(fullFile).catch(() => null);
    if (fullStat?.isFile()) {
      const cached = this.toolSummariesCache.get(conversationId);
      if (cached && cached.file === fullFile && cached.size === fullStat.size && cached.mtimeMs === fullStat.mtimeMs) {
        this.rememberToolSummaries(conversationId, cached);
        return cached.value;
      }
      const calls = await readFullRunCommandCalls(fullFile);
      const value = buildToolSummaries(calls);
      this.rememberToolSummaries(conversationId, {
        file: fullFile,
        size: fullStat.size,
        mtimeMs: fullStat.mtimeMs,
        value,
      });
      return value;
    }

    const compactFile = logPath(this.cliDir, conversationId);
    const compactStat = await fs.stat(compactFile).catch(() => null);
    if (!compactStat?.isFile()) return { byCommand: {}, prefixes: [] };
    const cached = this.toolSummariesCache.get(conversationId);
    if (
      cached &&
      cached.file === compactFile &&
      cached.size === compactStat.size &&
      cached.mtimeMs === compactStat.mtimeMs
    ) {
      this.rememberToolSummaries(conversationId, cached);
      return cached.value;
    }
    const log = await this.rows(conversationId);
    if (!log) return { byCommand: {}, prefixes: [] };
    const calls = extractCompactRunCommandCalls(log.rows);
    const value = buildToolSummaries(calls);
    this.rememberToolSummaries(conversationId, {
      file: compactFile,
      size: compactStat.size,
      mtimeMs: compactStat.mtimeMs,
      value,
    });
    return value;
  }

  /** Verifies that `childConversationId` belongs to `agentId`'s subagent / swarm tree. */
  async isVerifiedChild(
    paseo: PaseoApi,
    agentId: string,
    childConversationId: string,
    _budget?: ScanBudget,
    expectedConversationId?: string,
    prelisted?: SubagentList,
  ): Promise<boolean> {
    const listed = prelisted ?? (await this.list(paseo, agentId, { origin: "all", skipCost: true }));
    if (!this.belongsToRoot(listed, childConversationId)) return false;
    const rootId = (await this.currentRoot(paseo, agentId))?.conversationId;
    if (!rootId || listed.conversationId?.toLowerCase() !== rootId.toLowerCase()) return false;
    return !expectedConversationId || expectedConversationId.toLowerCase() === rootId.toLowerCase();
  }

  private belongsToRoot(listed: SubagentList, childConversationId: string): boolean {
    const rootId = listed.conversationId;
    if (!rootId || childConversationId.toLowerCase() === rootId.toLowerCase()) return false;
    const rootLower = rootId.toLowerCase();
    const byId = new Map(listed.subagents.map((entry) => [entry.id.toLowerCase(), entry]));
    let cursor = childConversationId.toLowerCase();
    const chain: SubagentSummary[] = [];
    while (cursor !== rootLower) {
      if (chain.length >= MAX_DEPTH) return false;
      const entry = byId.get(cursor);
      if (!entry) return false;
      chain.push(entry);
      cursor = entry.parentId.toLowerCase();
    }
    return true;
  }

  forget(agentId: string): void {
    for (const cacheKey of [`${agentId}:swarm`, `${agentId}:all`]) {
      const cached = this.listCache.get(cacheKey);
      if (cached) {
        if (cached.value.conversationId) {
          this.logs.delete(logPath(this.cliDir, cached.value.conversationId));
          this.toolSummariesCache.delete(cached.value.conversationId);
          this.inboxCache.delete(cached.value.conversationId);
        }
        for (const subagent of cached.value.subagents) {
          this.logs.delete(logPath(this.cliDir, subagent.id));
          this.toolSummariesCache.delete(subagent.id);
          this.inboxCache.delete(subagent.id);
          this.firstSeenDescriptor.delete(subagent.id.toLowerCase());
        }
      }
      this.listCache.delete(cacheKey);
    }
  }
}

interface RunCommandSummaryCall {
  rawCmd: string;
  summary: string;
  truncated: boolean;
}

function safeRawPrefix(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Streams `transcript_full.jsonl` line-by-line and parses only rows mentioning `run_command`,
 * keeping memory usage proportional to a single line even for multi-MB transcripts.
 * Unlike compact `transcript.jsonl`, `transcript_full.jsonl` stores `args` values as native
 * JSON strings rather than double-encoded JSON strings.
 */
async function readFullRunCommandCalls(file: string): Promise<RunCommandSummaryCall[]> {
  const calls: RunCommandSummaryCall[] = [];
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return calls;
  const CHUNK_SIZE = 64 * 1024;
  const buf = Buffer.alloc(CHUNK_SIZE);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  const consumeLine = (line: string) => {
    if (!line.includes('"run_command"')) return;
    let row: Row;
    try {
      row = JSON.parse(line) as Row;
    } catch {
      return;
    }
    if (!row.tool_calls?.length) return;
    for (const call of row.tool_calls) {
      if (call.name !== "run_command") continue;
      const rawSummary = call.args?.toolSummary;
      const rawCmdArg = call.args?.CommandLine;
      const summary = typeof rawSummary === "string" ? rawSummary.trim() : "";
      const rawCmd = typeof rawCmdArg === "string" ? rawCmdArg.trim() : "";
      if (!summary || !rawCmd) continue;
      calls.push({ rawCmd, summary, truncated: false });
    }
  };
  try {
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
  } finally {
    await handle.close();
  }
  return calls;
}

function extractCompactRunCommandCalls(rows: Row[]): RunCommandSummaryCall[] {
  const calls: RunCommandSummaryCall[] = [];
  for (const row of rows) {
    if (!row.tool_calls?.length) continue;
    for (const call of row.tool_calls) {
      if (call.name !== "run_command") continue;
      const summary = argText(call, "toolSummary");
      const rawCmd = argText(call, "CommandLine");
      if (!summary || !rawCmd) continue;
      const rawArg = call.args?.CommandLine;
      const trimmedRawArg = typeof rawArg === "string" ? rawArg.trim() : "";
      const truncated =
        typeof rawArg === "string" &&
        (TRUNCATED_BYTES_MARKER_RE.test(trimmedRawArg) ||
          (trimmedRawArg.startsWith('"') && !trimmedRawArg.endsWith('"')));
      calls.push({ rawCmd, summary, truncated });
    }
  }
  return calls;
}

function buildToolSummaries(calls: RunCommandSummaryCall[]): ToolSummaries {
  const byCommand: Record<string, string> = {};
  const prefixCandidates = new Map<string, string | null>();
  const recordPrefix = (prefix: string, summary: string) => {
    if (prefix.length < 16) return;
    const existing = prefixCandidates.get(prefix);
    if (existing === undefined) {
      prefixCandidates.set(prefix, summary);
    } else if (existing !== null && existing !== summary) {
      prefixCandidates.set(prefix, null);
    }
  };

  for (const call of calls) {
    const cleaned = normalizeCommandKey(call.rawCmd);
    if (!cleaned) continue;
    if (call.truncated) {
      const prefix = cleaned.replace(/(?:\.\.\.|…)+$/, "").trim();
      recordPrefix(prefix, call.summary);
    } else {
      byCommand[cleaned] = call.summary;
      // Only commands exceeding the client's headline truncation limit (`BODY_LIMIT = 6000`)
      // need a prefix fallback; slicing the raw command before whitespace collapse ensures
      // the client's truncated headline starts with this normalized prefix.
      if (call.rawCmd.length > CLIENT_COMMAND_BODY_LIMIT) {
        const longPrefix = normalizeCommandKey(safeRawPrefix(call.rawCmd, LONG_COMMAND_PREFIX_RAW_LEN));
        recordPrefix(longPrefix, call.summary);
      }
    }
  }

  // Drop any prefix that also matches a full command with a different summary,
  // preventing shared boilerplate prefixes from mislabeling unrelated commands.
  const exactEntries = Object.entries(byCommand);
  const prefixes: Array<{ prefix: string; summary: string }> = [];
  for (const [prefix, summary] of prefixCandidates) {
    if (summary === null) continue;
    let ambiguous = false;
    for (const [cmd, cmdSummary] of exactEntries) {
      if (cmdSummary !== summary && cmd.startsWith(prefix)) {
        ambiguous = true;
        break;
      }
    }
    if (!ambiguous) prefixes.push({ prefix, summary });
  }

  return { byCommand, prefixes: prefixes.slice(-500) };
}

/** Parses the complete lines of `file` between `from` and `to`, with each line's start offset. */
async function readRows(file: string, from: number, to: number): Promise<{ rows: Row[]; starts: number[] } | null> {
  const length = Math.max(0, to - from);
  const buffer = Buffer.alloc(length);
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return null;
  let totalRead = 0;
  try {
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, from + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const view = buffer.subarray(0, totalRead);
  const rows: Row[] = [];
  const starts: number[] = [];
  let start = 0;
  for (;;) {
    const newline = view.indexOf(0x0a, start);
    // A line without its newline is still being written: leave it for the next read.
    if (newline < 0) break;
    const line = view.subarray(start, newline).toString("utf8").trim();
    if (line) {
      try {
        const row = JSON.parse(line) as Row;
        if (typeof row.step_index === "number") {
          rows.push(row);
          starts.push(from + start);
        }
      } catch {
        if (rows.length === 0 && from > 0) return null;
      }
    }
    start = newline + 1;
  }
  return { rows, starts };
}

/** Keeps the newest line of a step that agy wrote more than once. */
function dedupe(log: CachedLog): void {
  const seen = new Set<number>();
  let duplicate = false;
  for (const row of log.rows) {
    if (seen.has(row.step_index)) duplicate = true;
    seen.add(row.step_index);
  }
  if (!duplicate) return;
  const rows: Row[] = [];
  const starts: number[] = [];
  const kept = new Set<number>();
  for (let index = log.rows.length - 1; index >= 0; index -= 1) {
    const row = log.rows[index]!;
    if (kept.has(row.step_index)) continue;
    kept.add(row.step_index);
    rows.unshift(row);
    starts.unshift(log.starts[index]!);
  }
  log.rows = rows;
  log.starts = starts;
}
