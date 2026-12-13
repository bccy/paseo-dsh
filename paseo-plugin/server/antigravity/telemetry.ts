import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  MAX_RECENT_CALLS,
  type AgentSpeedBrief,
  type AgentTelemetry,
  type CallSample,
  type ConversationRequestRow,
  type ConversationUsageDetail,
  type ModelHealthRow,
  type ModelHealthState,
  type RequestFlag,
  type SessionTelemetryUsage,
  type StatsScope,
} from "../../shared/antigravity/contracts";
import { resolvePricingKey } from "../../shared/antigravity/pricing-defaults";
import { buildCalendarBins } from "../stats-bins";
import type { ContextReader } from "./context";
import { REAL_CLI_DIR, SHARED_CLI_DIRS } from "./paths";
import { decode, int, message, seconds, text } from "./protobuf";
import {
  WalSnapshotBusyError,
  openUsageDatabase,
  readConversationMeta,
  type AntigravityPricerCallback,
  type UsageStatsReader,
} from "./stats";
import type { PaseoApi } from "./types";

const STEP_TYPE_CHECKPOINT = 23;
const STEP_TYPE_GENERIC = 132;
const CHECKPOINT_DONE_WITH_COMPACTION_STATUS = 5;
const MAX_TELEMETRY_CACHE_FILES = 1_500;
const HEALTH_CONCURRENCY = 12;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAEMON_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

type SqliteModule = typeof import("node:sqlite");

async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  }
}

export interface ParsedGenerationRecord {
  idx: number;
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  firstTokenSeconds: number;
  generationSeconds: number;
  retries: number;
  error: boolean;
}

export interface CheckpointStepRecord {
  stepIdx: number;
  createdAtMs: number | null;
  isCompaction: boolean;
  requestId: string | null;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  hasUsage: boolean;
}

export interface ToolStepRecord {
  stepIdx: number;
  durationSeconds: number | null;
}

export interface ParsedStepRecords {
  started: Map<string, number>;
  checkpoints: CheckpointStepRecord[];
  toolSteps: ToolStepRecord[];
}

export interface ResolvedConversationCall {
  kind: "call" | "compaction";
  at: number;
  orderIndex: number;
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  priceable: boolean;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  firstTokenSeconds: number;
  generationSeconds: number;
  retries: number;
  error: boolean;
  isCompaction: boolean;
}

interface ParsedConversationFile {
  signature: string;
  updatedAtMs: number;
  generations: ParsedGenerationRecord[];
  steps: ParsedStepRecords;
}

/**
 * Shared speed definition across speed popover, model health, and conversation audit:
 * `output / (firstTokenSeconds + generationSeconds)`; null when total time is 0.
 */
export function computeTps(
  output: number,
  firstTokenSeconds: number | null,
  generationSeconds: number | null,
  compactionOutput = 0,
): number | null {
  if (firstTokenSeconds === null || generationSeconds === null) return null;
  const totalSeconds = firstTokenSeconds + generationSeconds;
  if (totalSeconds <= 0) return null;
  const effectiveOutput = Math.max(0, output - compactionOutput);
  return effectiveOutput / totalSeconds;
}

/** Decodes one `gen_metadata.data` protobuf row; includes retries, thinking tokens, and error state. */
export function parseGenerationRecord(idx: number, data: Uint8Array): ParsedGenerationRecord | null {
  const root = decode(data);
  if (!root) return null;
  const request = message(root, [1]);
  if (!request) return null;
  const usage = message(request, [4]);
  const errorText = text(root, 5)?.trim() ?? "";
  const error = errorText.length > 0;
  if (!usage && !error) return null;
  const input = Math.max(0, int(usage, 2));
  const output = Math.max(0, int(usage, 3));
  const cached = Math.max(0, int(usage, 5));
  if (input + output + cached === 0 && !error) return null;
  const thinking = Math.max(0, int(usage, 9));
  const responseId = text(usage, 7)?.trim() || null;
  const modelId = text(request, 19)?.trim() || text(message(root, [3]), 28)?.trim() || null;
  const rawLabel =
    text(request, 21) ?? text(message(root, [3]), 28) ?? text(request, 19) ?? "Unknown model";
  const label = rawLabel.trim() || "Unknown model";
  return {
    idx,
    responseId,
    modelId,
    label,
    pricingKey: resolvePricingKey(modelId, label),
    input,
    cached,
    output,
    thinking,
    firstTokenSeconds: Math.max(0, seconds(message(request, [11]))),
    generationSeconds: Math.max(0, seconds(message(request, [12]))),
    retries: Math.max(0, Math.trunc(int(request, 14))),
    error,
  };
}

export function readStepRecords(db: DatabaseSync): ParsedStepRecords {
  const started = new Map<string, number>();
  const checkpoints: CheckpointStepRecord[] = [];
  const toolSteps: ToolStepRecord[] = [];
  const colRows = db.prepare("PRAGMA table_info(steps)").all() as Array<{ name?: unknown }>;
  const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
  if (!cols.has("metadata")) return { started, checkpoints, toolSteps };

  const hasIdx = cols.has("idx");
  const hasStepType = cols.has("step_type");
  const hasStatus = cols.has("status");
  const hasPayload = cols.has("step_payload");
  const selectCols = [
    hasIdx ? "idx" : "rowid AS idx",
    "metadata",
    ...(hasStepType ? ["step_type"] : []),
    ...(hasStatus ? ["status"] : []),
    ...(hasPayload ? ["step_payload"] : []),
  ];
  const rows = db
    .prepare(`SELECT ${selectCols.join(", ")} FROM steps ORDER BY idx`)
    .all() as Array<{
    idx?: unknown;
    step_type?: unknown;
    status?: unknown;
    metadata?: unknown;
    step_payload?: unknown;
  }>;

  for (const row of rows) {
    const idx = typeof row.idx === "number" ? row.idx : -1;
    if (idx < 0) continue;
    const metaBytes = row.metadata instanceof Uint8Array ? row.metadata : null;
    const meta = metaBytes ? decode(new Uint8Array(metaBytes)) : null;
    const createdSec = seconds(message(meta, [1]));
    const createdAtMs = createdSec > 0 ? createdSec * 1000 : null;
    const meta9 = message(meta, [9]);
    const stepReqId = text(meta9, 7)?.trim() || text(meta9, 11)?.trim() || null;

    if (stepReqId && createdAtMs !== null) {
      started.set(stepReqId, createdAtMs);
    }

    const stepType = typeof row.step_type === "number" ? row.step_type : 0;
    if (stepType === STEP_TYPE_CHECKPOINT) {
      const status = typeof row.status === "number" ? row.status : 0;
      const payloadBytes = row.step_payload instanceof Uint8Array ? row.step_payload : null;
      const payload = payloadBytes ? decode(new Uint8Array(payloadBytes)) : null;
      const summary = text(message(payload, [30]), 5)?.trim() ?? "";
      const isCompaction = summary.length > 0 || status === CHECKPOINT_DONE_WITH_COMPACTION_STATUS;
      const input = Math.max(0, int(meta9, 2));
      const output = Math.max(0, int(meta9, 3));
      const cached = Math.max(0, int(meta9, 5));
      const thinking = Math.max(0, int(meta9, 9));
      const hasUsage = input + output + cached > 0;
      checkpoints.push({
        stepIdx: idx,
        createdAtMs,
        isCompaction,
        requestId: stepReqId,
        input,
        cached,
        output,
        thinking,
        hasUsage,
      });
    } else if (stepType === STEP_TYPE_GENERIC) {
      const endedSec = seconds(message(meta, [8])) || seconds(message(meta, [7]));
      const durationSeconds = createdSec > 0 && endedSec > 0 ? Math.max(0, endedSec - createdSec) : null;
      toolSteps.push({ stepIdx: idx, durationSeconds });
    }
  }
  return { started, checkpoints, toolSteps };
}

/**
 * Resolves timestamps for `generations` and merges `CHECKPOINT` compaction steps with non-zero usage,
 * attributing each compaction to the closest preceding generation call (or following one if none precedes).
 */
export function resolveConversationCalls(
  generations: readonly ParsedGenerationRecord[],
  steps: Pick<ParsedStepRecords, "started" | "checkpoints">,
  fallbackAt: number,
): {
  calls: ResolvedConversationCall[];
  genCalls: ResolvedConversationCall[];
  lastCompactionAt: number | null;
  compactionsCount: number;
  lastCompactionAfterRequests: number | null;
} {
  let lastAt = fallbackAt;
  const genCalls: ResolvedConversationCall[] = generations.map((gen) => {
    const at = (gen.responseId && steps.started.get(gen.responseId)) || lastAt;
    lastAt = at;
    return {
      kind: "call",
      at,
      orderIndex: gen.idx,
      responseId: gen.responseId,
      modelId: gen.modelId,
      label: gen.label,
      pricingKey: gen.pricingKey,
      priceable: true,
      input: gen.input,
      cached: gen.cached,
      output: gen.output,
      thinking: gen.thinking,
      firstTokenSeconds: gen.firstTokenSeconds,
      generationSeconds: gen.generationSeconds,
      retries: gen.retries,
      error: gen.error,
      isCompaction: false,
    };
  });

  const sortedGens = [...genCalls].sort((a, b) => a.at - b.at || a.orderIndex - b.orderIndex);
  const attributeGen = (ckptAt: number): ResolvedConversationCall | null => {
    if (sortedGens.length === 0) return null;
    let lo = 0;
    let hi = sortedGens.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedGens[mid]!.at <= ckptAt) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? sortedGens[lo - 1]! : sortedGens[0]!;
  };

  let compactionsCount = 0;
  let lastCompactionAt: number | null = null;
  const checkpointCalls: ResolvedConversationCall[] = [];
  const orderedCheckpoints = [...steps.checkpoints].sort((a, b) => a.stepIdx - b.stepIdx);
  for (const ckpt of orderedCheckpoints) {
    const at = ckpt.createdAtMs ?? fallbackAt;
    if (ckpt.isCompaction) {
      if (lastCompactionAt === null || at > lastCompactionAt) lastCompactionAt = at;
      if (ckpt.hasUsage) compactionsCount += 1;
    }
    if (!ckpt.hasUsage) continue;
    const attributed = attributeGen(at);
    checkpointCalls.push({
      kind: "compaction",
      at,
      orderIndex: ckpt.stepIdx,
      responseId: ckpt.requestId,
      modelId: attributed?.modelId ?? null,
      label: attributed?.label ?? "Unknown model",
      pricingKey: attributed?.pricingKey ?? "unknown",
      priceable: attributed !== null,
      input: ckpt.input,
      cached: ckpt.cached,
      output: ckpt.output,
      thinking: ckpt.thinking,
      firstTokenSeconds: 0,
      generationSeconds: 0,
      retries: 0,
      error: false,
      isCompaction: ckpt.isCompaction,
    });
  }

  const calls = [...sortedGens, ...checkpointCalls].sort(
    (a, b) =>
      a.at - b.at || (a.kind === "call" ? 0 : 1) - (b.kind === "call" ? 0 : 1) || a.orderIndex - b.orderIndex,
  );

  let lastCompactionAfterRequests: number | null = null;
  if (lastCompactionAt !== null) {
    let before = 0;
    for (const call of sortedGens) {
      if (call.at < lastCompactionAt) before += 1;
    }
    lastCompactionAfterRequests = before;
  }

  return {
    calls,
    genCalls: sortedGens,
    lastCompactionAt,
    compactionsCount,
    lastCompactionAfterRequests,
  };
}

/**
 * Computes per-request diagnostic flags in canonical REQUEST_FLAGS order:
 * `["compaction", "error", "retried", "cache-drop", "model-changed"]`.
 */
export function computeRequestFlags(
  calls: readonly ResolvedConversationCall[],
): Array<{ gapSeconds: number | null; flags: RequestFlag[] }> {
  let prevAt: number | null = null;
  let prevCallCacheHit: number | null = null;
  let prevCallResponseModel: string | null = null;

  return calls.map((call) => {
    const gapSeconds = prevAt !== null ? Math.max(0, (call.at - prevAt) / 1000) : null;
    prevAt = call.at;

    const flags: RequestFlag[] = [];
    if (call.kind === "compaction" && call.isCompaction) flags.push("compaction");
    if (call.error) flags.push("error");
    if (call.retries > 0) flags.push("retried");

    if (call.kind === "call") {
      const prompt = call.input + call.cached;
      const cacheHit = prompt > 0 ? call.cached / prompt : null;
      if (
        prevCallCacheHit !== null &&
        prevCallCacheHit >= 0.7 &&
        cacheHit !== null &&
        cacheHit < 0.5 &&
        prompt >= 10_000
      ) {
        flags.push("cache-drop");
      }
      if (
        prevCallResponseModel !== null &&
        call.modelId !== null &&
        prevCallResponseModel !== call.modelId
      ) {
        flags.push("model-changed");
      }
      if (cacheHit !== null) prevCallCacheHit = cacheHit;
      if (call.modelId !== null) prevCallResponseModel = call.modelId;
    }

    return { gapSeconds, flags };
  });
}

export function classifyModelHealthState(requests: number, errors: number, retries: number): ModelHealthState {
  if (requests < 20) return "low-sample";
  if (errors / requests > 0.05) return "errors";
  if (retries / requests > 0.1) return "retries";
  return "healthy";
}

function priceCall(
  pricer: AntigravityPricerCallback | undefined,
  call: Pick<ResolvedConversationCall, "modelId" | "pricingKey" | "input" | "cached" | "output" | "at" | "priceable">,
): { cost: number; priced: boolean } | null {
  if (!call.priceable || !pricer) return null;
  return pricer(call.modelId ?? call.pricingKey, call.input, call.cached, call.output, call.at);
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export class TelemetryReader {
  private readonly cliDir: string;
  private readonly files = new Map<string, ParsedConversationFile>();
  private readonly now: () => number;

  constructor(options?: { cliDir?: string; now?: () => number }) {
    this.cliDir = options?.cliDir ?? REAL_CLI_DIR;
    this.now = options?.now ?? Date.now;
  }

  private conversationsDir(): string {
    return path.join(this.cliDir, SHARED_CLI_DIRS[0]);
  }

  private remember(file: string, entry: ParsedConversationFile): void {
    this.files.delete(file);
    this.files.set(file, entry);
    while (this.files.size > MAX_TELEMETRY_CACHE_FILES) {
      const oldest = this.files.keys().next().value;
      if (oldest) this.files.delete(oldest);
      else break;
    }
  }

  async readConversationFile(conversationId: string): Promise<ParsedConversationFile | null> {
    if (!UUID_RE.test(conversationId)) return null;
    const file = path.join(this.conversationsDir(), `${conversationId}.db`);
    const [stat, wal] = await Promise.all([
      fs.stat(file).catch(() => null),
      fs.stat(`${file}-wal`).catch(() => null),
    ]);
    if (!stat?.isFile()) {
      this.files.delete(file);
      return null;
    }
    const updatedAtMs = Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0);
    const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
    const cached = this.files.get(file);
    if (cached && cached.signature === signature) return cached;

    const sqlite = await loadSqlite();
    if (!sqlite) return null;
    try {
      const opened = await openUsageDatabase(sqlite, file);
      try {
        const gens: ParsedGenerationRecord[] = [];
        try {
          const rows = opened.db
            .prepare("SELECT rowid AS idx, data FROM gen_metadata ORDER BY rowid")
            .all() as Array<{ idx?: unknown; data?: unknown }>;
          for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i]!;
            const data = row.data instanceof Uint8Array ? row.data : null;
            if (!data) continue;
            const parsed = parseGenerationRecord(typeof row.idx === "number" ? row.idx : i, new Uint8Array(data));
            if (parsed) gens.push(parsed);
          }
        } catch {
          // Table may not exist on brand-new conversations.
        }
        const steps = readStepRecords(opened.db);
        const entry: ParsedConversationFile = {
          signature,
          updatedAtMs,
          generations: gens,
          steps,
        };
        this.remember(file, entry);
        return entry;
      } finally {
        await opened.close();
      }
    } catch (error) {
      if (error instanceof WalSnapshotBusyError) return cached ?? null;
      return cached ?? null;
    }
  }

  /** Lightweight per-agent speed + cache brief for bottom composer pills. */
  async readBriefs(
    paseo: PaseoApi,
    context: ContextReader,
    agentIds: readonly string[],
  ): Promise<Record<string, AgentSpeedBrief>> {
    const briefs: Record<string, AgentSpeedBrief> = {};
    await mapConcurrent(agentIds, HEALTH_CONCURRENCY, async (agentId) => {
      const convId = await context.conversationId(paseo, agentId);
      if (!convId) return;
      const parsed = await this.readConversationFile(convId);
      if (!parsed || parsed.generations.length === 0) return;
      const resolved = resolveConversationCalls(parsed.generations, parsed.steps, parsed.updatedAtMs);
      const last = resolved.genCalls.at(-1);
      if (!last) return;
      const prompt = last.input + last.cached;
      briefs[agentId] = {
        conversationId: convId,
        tps: computeTps(last.output, last.firstTokenSeconds, last.generationSeconds),
        cacheHit: prompt > 0 ? last.cached / prompt : null,
        at: last.at,
        endAt: last.at + (last.firstTokenSeconds + last.generationSeconds) * 1000,
        requests: resolved.calls.length,
      };
    });
    return briefs;
  }

  /** Detailed single-agent conversation telemetry for the speed & cache popover. */
  async readAgentTelemetry(
    paseo: PaseoApi,
    context: ContextReader,
    stats: UsageStatsReader,
    agentId: string,
    pricer?: AntigravityPricerCallback,
  ): Promise<AgentTelemetry | null> {
    const info = await context.conversationOf(paseo, agentId, { fresh: false });
    if (!info?.conversationId) return null;
    const convId = info.conversationId;
    const parsed = await this.readConversationFile(convId);
    if (!parsed) return null;

    const resolved = resolveConversationCalls(parsed.generations, parsed.steps, parsed.updatedAtMs);
    const session: SessionTelemetryUsage = {
      requests: 0,
      input: 0,
      cached: 0,
      output: 0,
      thinking: 0,
      cost: 0,
      pricedRequests: 0,
      compactions: resolved.compactionsCount,
      errors: 0,
      retries: 0,
      timedRequests: 0,
      firstTokenSeconds: 0,
      generationSeconds: 0,
    };

    const modelBuckets = new Map<
      string,
      { model: string | null; label: string; requests: number; tokens: number; cost: number; pricedRequests: number }
    >();
    let timedOutput = 0;
    let peakTps: number | null = null;

    for (const call of resolved.calls) {
      session.requests += 1;
      session.input += call.input;
      session.cached += call.cached;
      session.output += call.output;
      session.thinking += call.thinking;
      if (call.kind === "call") {
        session.timedRequests += 1;
        session.firstTokenSeconds += call.firstTokenSeconds;
        session.generationSeconds += call.generationSeconds;
        if (call.error) session.errors += 1;
        session.retries += call.retries;
        timedOutput += call.output;
        const tps = computeTps(call.output, call.firstTokenSeconds, call.generationSeconds);
        if (tps !== null && (peakTps === null || tps > peakTps)) peakTps = tps;
      }
      const priced = priceCall(pricer, call);
      if (priced?.priced) {
        session.cost += priced.cost;
        session.pricedRequests += 1;
      }
      const bucketKey = `${call.modelId ?? ""}\0${call.label}`;
      let bucket = modelBuckets.get(bucketKey);
      if (!bucket) {
        bucket = { model: call.modelId, label: call.label, requests: 0, tokens: 0, cost: 0, pricedRequests: 0 };
        modelBuckets.set(bucketKey, bucket);
      }
      bucket.requests += 1;
      bucket.tokens += call.input + call.cached + call.output;
      if (priced?.priced) {
        bucket.cost += priced.cost;
        bucket.pricedRequests += 1;
      }
    }

    const recentCalls = resolved.genCalls.slice(-MAX_RECENT_CALLS);
    let recentOutput = 0;
    let recentFirstTokenSeconds = 0;
    let recentGenSeconds = 0;
    const recent: CallSample[] = recentCalls.map((call) => {
      recentOutput += call.output;
      recentFirstTokenSeconds += call.firstTokenSeconds;
      recentGenSeconds += call.generationSeconds;
      const denom = call.input + call.cached;
      return {
        at: call.at,
        model: call.modelId,
        label: call.label,
        input: call.input,
        cached: call.cached,
        output: call.output,
        thinking: call.thinking,
        firstTokenSeconds: call.firstTokenSeconds,
        generationSeconds: call.generationSeconds,
        tps: computeTps(call.output, call.firstTokenSeconds, call.generationSeconds),
        cacheHit: denom > 0 ? call.cached / denom : null,
        ...(call.error ? { error: true } : {}),
        ...(call.retries > 0 ? { retries: call.retries } : {}),
      };
    });

    const sessionPrompt = session.input + session.cached;
    let toolSecondsSum = 0;
    let hasToolDuration = false;
    for (const step of parsed.steps.toolSteps) {
      if (step.durationSeconds !== null) {
        toolSecondsSum += step.durationSeconds;
        hasToolDuration = true;
      }
    }

    let subagents: AgentTelemetry["subagents"] = null;
    try {
      const parentById = await stats.parentMap();
      const childIds = new Set<string>();
      for (const id of parentById.keys()) {
        let cur: string | undefined = id;
        for (let depth = 0; depth < 8 && cur; depth += 1) {
          const parent = parentById.get(cur);
          if (!parent) break;
          if (parent === convId) {
            childIds.add(id);
            break;
          }
          cur = parent;
        }
      }
      if (childIds.size === 0) {
        subagents = { conversations: 0, requests: 0, tokens: 0, cost: 0, pricedRequests: 0 };
      } else {
        let requests = 0;
        let tokens = 0;
        let cost = 0;
        let pricedRequests = 0;
        const records = await stats.allRecords();
        for (const rec of records) {
          if (!childIds.has(rec.conversationId)) continue;
          requests += 1;
          tokens += rec.input + rec.cached + rec.output;
          const priced = pricer?.(rec.modelId ?? rec.pricingKey, rec.input, rec.cached, rec.output, rec.at) ?? null;
          if (priced?.priced) {
            cost += priced.cost;
            pricedRequests += 1;
          }
        }
        subagents = { conversations: childIds.size, requests, tokens, cost, pricedRequests };
      }
    } catch {
      subagents = null;
    }

    const hasRecords =
      session.requests > 0 || resolved.lastCompactionAt !== null || parsed.steps.toolSteps.length > 0;
    return {
      conversationId: convId,
      updatedAt: hasRecords ? new Date(parsed.updatedAtMs).toISOString() : null,
      recent,
      averages: {
        tps: computeTps(timedOutput, session.firstTokenSeconds, session.generationSeconds),
        recentTps: computeTps(recentOutput, recentFirstTokenSeconds, recentGenSeconds),
        peakTps,
        firstTokenSeconds: session.timedRequests > 0 ? session.firstTokenSeconds / session.timedRequests : null,
        cacheHit: sessionPrompt > 0 ? session.cached / sessionPrompt : null,
      },
      session,
      byModel: [...modelBuckets.values()].sort((a, b) => b.requests - a.requests || b.tokens - a.tokens),
      time: {
        modelSeconds: session.firstTokenSeconds + session.generationSeconds,
        toolSeconds: hasToolDuration ? toolSecondsSum : null,
        toolSteps: parsed.steps.toolSteps.length,
      },
      compactions: {
        count: session.compactions,
        lastAt: resolved.lastCompactionAt,
        lastAfterRequests: resolved.lastCompactionAfterRequests,
      },
      subagents,
    };
  }

  /** Aggregated per-model health table for the console usage tab (errors, retries, TTFT, TPS, cache hit). */
  async queryModelHealth(
    stats: UsageStatsReader,
    input: { range: "today" | "24h" | "7d" | "30d" | "weekly"; scope?: StatsScope; accountId?: string },
  ): Promise<{ models: ModelHealthRow[]; generatedAt: string }> {
    const now = this.now();
    const scope = input.scope ?? "all";
    let firstStart: number;
    let lastEnd: number;
    if (input.range === "weekly") {
      const weekly = await stats.weeklyWindow(input.accountId, undefined, now);
      firstStart = weekly.windowStart;
      lastEnd = Math.max(weekly.windowEnd, now + 60_000);
    } else {
      const bins = buildCalendarBins(now, input.range);
      firstStart = bins[0]!.start;
      const windowEnd = bins[bins.length - 1]!.end;
      lastEnd = input.range === "today" ? windowEnd : Math.max(windowEnd, now + 60_000);
    }

    const allRecs = await stats.allRecords();
    const filterAccount = stats.resolveFilterIdentity(input.accountId, now);
    const candidateConvs = new Set<string>();
    for (const rec of allRecs) {
      if (scope === "main" && rec.isSubagent) continue;
      if (scope === "subagent" && !rec.isSubagent) continue;
      if (rec.at < firstStart || rec.at > lastEnd) continue;
      if (filterAccount && rec.accountId !== filterAccount) continue;
      candidateConvs.add(rec.conversationId);
    }

    const parentById = await stats.parentMap();
    const parsedList = await mapConcurrent([...candidateConvs], HEALTH_CONCURRENCY, async (convId) => ({
      convId,
      parsed: await this.readConversationFile(convId),
    }));

    const byModel = new Map<
      string,
      {
        label: string;
        pricingKey: string;
        requests: number;
        errors: number;
        retries: number;
        timedRequests: number;
        firstTokenSeconds: number;
        generationSeconds: number;
        input: number;
        cached: number;
        output: number;
        compactions: number;
        compactionOutput: number;
      }
    >();

    for (const { convId, parsed } of parsedList) {
      if (!parsed) continue;
      const resolved = resolveConversationCalls(parsed.generations, parsed.steps, parsed.updatedAtMs);
      for (const call of resolved.calls) {
        if (input.range === "today") {
          if (call.at < firstStart || call.at >= lastEnd) continue;
        } else if (call.at < firstStart || call.at > lastEnd) {
          continue;
        }
        if (filterAccount) {
          const acc = stats.resolveAccountFor(convId, call.at, parentById);
          if (acc !== filterAccount) continue;
        }
        let row = byModel.get(call.label);
        if (!row) {
          row = {
            label: call.label,
            pricingKey: call.pricingKey,
            requests: 0,
            errors: 0,
            retries: 0,
            timedRequests: 0,
            firstTokenSeconds: 0,
            generationSeconds: 0,
            input: 0,
            cached: 0,
            output: 0,
            compactions: 0,
            compactionOutput: 0,
          };
          byModel.set(call.label, row);
        }
        row.requests += 1;
        row.input += call.input;
        row.cached += call.cached;
        row.output += call.output;
        if (call.kind === "compaction") {
          if (call.isCompaction) row.compactions += 1;
          row.compactionOutput += call.output;
        } else {
          row.timedRequests += 1;
          row.firstTokenSeconds += call.firstTokenSeconds;
          row.generationSeconds += call.generationSeconds;
          if (call.error) row.errors += 1;
          row.retries += call.retries;
        }
      }
    }

    const models: ModelHealthRow[] = [...byModel.values()]
      .map((row) => {
        const prompt = row.input + row.cached;
        return {
          ...row,
          successRate: row.requests > 0 ? Math.max(0, 1 - row.errors / row.requests) : null,
          avgFirstTokenSeconds: row.timedRequests > 0 ? row.firstTokenSeconds / row.timedRequests : null,
          tps: computeTps(row.output, row.firstTokenSeconds, row.generationSeconds, row.compactionOutput),
          cacheHit: prompt > 0 ? row.cached / prompt : null,
          state: classifyModelHealthState(row.requests, row.errors, row.retries),
        };
      })
      .sort((a, b) => b.requests - a.requests || b.output - a.output);

    return { models, generatedAt: new Date(now).toISOString() };
  }

  /** Per-request conversation bill with anomaly flags (error, retried, cache-drop, model-changed, compaction). */
  async queryConversationDetail(
    stats: UsageStatsReader,
    conversationId: string,
    pricer?: AntigravityPricerCallback,
  ): Promise<ConversationUsageDetail> {
    const parsed = await this.readConversationFile(conversationId);
    const metaMap = await readConversationMeta([conversationId], this.cliDir).catch(() => new Map());
    const meta = metaMap.get(conversationId) ?? null;
    const labels = stats.accountLabels();
    const parentById = await stats.parentMap();

    const totals = {
      requests: 0,
      input: 0,
      cached: 0,
      output: 0,
      generationSeconds: 0,
      firstTokenSeconds: 0,
      cost: 0,
      pricedRequests: 0,
      compactions: 0,
      errors: 0,
      retries: 0,
      timedRequests: 0,
      compactionOutput: 0,
    };

    if (!parsed) {
      return {
        conversationId,
        title: meta?.title ?? null,
        workspaceName: meta?.workspaceName ?? null,
        timeZone: DAEMON_TIME_ZONE,
        totals,
        unpricedRequests: 0,
        requests: [],
      };
    }

    const resolved = resolveConversationCalls(parsed.generations, parsed.steps, parsed.updatedAtMs);
    const annotated = computeRequestFlags(resolved.calls);
    let unpricedRequests = 0;

    const requests: ConversationRequestRow[] = resolved.calls.map((call, idx) => {
      const accountId = stats.resolveAccountFor(conversationId, call.at, parentById);
      const accountLabel = accountId ? (labels[accountId] ?? accountId) : null;
      const priced = priceCall(pricer, call);
      const cost = priced?.priced ? priced.cost : null;
      const isPriced = Boolean(priced?.priced);
      const prompt = call.input + call.cached;

      totals.requests += 1;
      totals.input += call.input;
      totals.cached += call.cached;
      totals.output += call.output;
      if (isPriced && cost !== null) {
        totals.cost += cost;
        totals.pricedRequests += 1;
      } else {
        unpricedRequests += 1;
      }
      if (call.kind === "compaction") {
        if (call.isCompaction) totals.compactions += 1;
        totals.compactionOutput += call.output;
      } else {
        totals.timedRequests += 1;
        totals.firstTokenSeconds += call.firstTokenSeconds;
        totals.generationSeconds += call.generationSeconds;
        if (call.error) totals.errors += 1;
        totals.retries += call.retries;
      }

      const { gapSeconds, flags } = annotated[idx]!;
      return {
        timestamp: call.at,
        model: call.label,
        pricingKey: call.pricingKey,
        accountId,
        accountLabel,
        input: call.input,
        cached: call.cached,
        output: call.output,
        cost,
        priced: isPriced,
        longContext: prompt > 200_000,
        kind: call.kind,
        responseModel: call.kind === "call" ? call.modelId : null,
        thinking: call.thinking,
        firstTokenSeconds: call.kind === "call" ? call.firstTokenSeconds : null,
        generationSeconds: call.kind === "call" ? call.generationSeconds : null,
        retries: call.retries,
        error: call.error,
        gapSeconds,
        flags,
      };
    });

    return {
      conversationId,
      title: meta?.title ?? null,
      workspaceName: meta?.workspaceName ?? null,
      timeZone: DAEMON_TIME_ZONE,
      totals,
      unpricedRequests,
      requests,
    };
  }
}
