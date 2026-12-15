import path from "node:path";
import {
  MAX_RECENT_CALLS,
  UNATTRIBUTED_ACCOUNT_ID,
  computeTps,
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
import { buildCalendarBins } from "../stats-bins";
import type { ContextReader } from "./context";
import {
  ConversationDbCache,
  parseGenerationRecord,
  readStepRecords,
  resolveGenerationTimes,
  type CheckpointStepRecord,
  type ParsedConversationFile,
  type ParsedGenerationRecord,
  type ParsedStepRecords,
  type ToolStepRecord,
} from "./conversationDb";
import { REAL_CLI_DIR, SHARED_CLI_DIRS } from "./paths";
import {
  readConversationMeta,
  type AntigravityPricerCallback,
  type UsageStatsReader,
} from "./stats";
import type { PaseoApi } from "./types";

export {
  parseGenerationRecord,
  readStepRecords,
  type CheckpointStepRecord,
  type ParsedGenerationRecord,
  type ParsedStepRecords,
  type ToolStepRecord,
};

const MAX_TELEMETRY_CACHE_FILES = 1_500;
const HEALTH_CONCURRENCY = 12;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAEMON_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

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
  hasFirstToken: boolean;
  hasGeneration: boolean;
  retries: number;
  error: boolean;
  isCompaction: boolean;
}

function hasCompleteTiming(
  call: Pick<ParsedGenerationRecord, "hasFirstToken" | "hasGeneration" | "firstTokenSeconds" | "generationSeconds">,
): boolean {
  return call.hasFirstToken && call.hasGeneration && call.firstTokenSeconds + call.generationSeconds > 0;
}

/**
 * Resolves timestamps for `generations` (reusing precomputed `generationTimes` when passed) and
 * merges `CHECKPOINT` compaction steps with non-zero usage, attributing each compaction to the
 * closest preceding generation call (or following one if none precedes).
 */
export function resolveConversationCalls(
  generations: readonly ParsedGenerationRecord[],
  steps: Pick<ParsedStepRecords, "started" | "checkpoints">,
  fallbackAt: number,
  generationTimes?: readonly number[],
): {
  calls: ResolvedConversationCall[];
  genCalls: ResolvedConversationCall[];
  lastCompactionAt: number | null;
  compactionsCount: number;
  lastCompactionAfterRequests: number | null;
} {
  const times =
    generationTimes && generationTimes.length === generations.length
      ? generationTimes
      : resolveGenerationTimes(generations, steps.started, fallbackAt, fallbackAt);
  const genCalls: ResolvedConversationCall[] = generations.map((gen, i) => ({
    kind: "call",
    at: times[i]!,
    orderIndex: gen.idx,
    responseId: gen.responseId,
    modelId: gen.modelId,
    label: gen.label,
    pricingKey: gen.pricingKey,
    priceable: gen.hasUsage,
    input: gen.input,
    cached: gen.cached,
    output: gen.output,
    thinking: gen.thinking,
    firstTokenSeconds: gen.firstTokenSeconds,
    generationSeconds: gen.generationSeconds,
    hasFirstToken: gen.hasFirstToken,
    hasGeneration: gen.hasGeneration,
    retries: gen.retries,
    error: gen.error,
    isCompaction: false,
  }));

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
      hasFirstToken: false,
      hasGeneration: false,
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
  private readonly dbCache: ConversationDbCache;
  private readonly now: () => number;

  constructor(options?: { cliDir?: string; now?: () => number; dbCache?: ConversationDbCache }) {
    this.cliDir = options?.cliDir ?? REAL_CLI_DIR;
    this.now = options?.now ?? Date.now;
    this.dbCache = options?.dbCache ?? new ConversationDbCache(MAX_TELEMETRY_CACHE_FILES);
  }

  private conversationsDir(): string {
    return path.join(this.cliDir, SHARED_CLI_DIRS[0]);
  }

  async readConversationFile(conversationId: string): Promise<ParsedConversationFile | null> {
    if (!UUID_RE.test(conversationId)) return null;
    const file = path.join(this.conversationsDir(), `${conversationId}.db`);
    return this.dbCache.read(file, conversationId);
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
      const resolved = resolveConversationCalls(
        parsed.generations,
        parsed.steps,
        parsed.updatedAtMs,
        parsed.generationTimes,
      );
      const last = resolved.genCalls.at(-1);
      if (!last) return;
      const prompt = last.input + last.cached;
      briefs[agentId] = {
        conversationId: convId,
        tps: hasCompleteTiming(last)
          ? computeTps(last.output, last.firstTokenSeconds, last.generationSeconds)
          : null,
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

    const resolved = resolveConversationCalls(
      parsed.generations,
      parsed.steps,
      parsed.updatedAtMs,
      parsed.generationTimes,
    );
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
    let tpsOutput = 0;
    let tpsElapsedSeconds = 0;
    let peakTps: number | null = null;

    for (const call of resolved.calls) {
      session.requests += 1;
      session.input += call.input;
      session.cached += call.cached;
      session.output += call.output;
      session.thinking += call.thinking;
      if (call.kind === "call") {
        if (call.hasFirstToken) {
          session.timedRequests += 1;
          session.firstTokenSeconds += call.firstTokenSeconds;
        }
        session.generationSeconds += call.generationSeconds;
        if (call.error) session.errors += 1;
        session.retries += call.retries;
        if (hasCompleteTiming(call)) {
          const elapsed = call.firstTokenSeconds + call.generationSeconds;
          tpsOutput += call.output;
          tpsElapsedSeconds += elapsed;
          const tps = computeTps(call.output, call.firstTokenSeconds, call.generationSeconds);
          if (tps !== null && (peakTps === null || tps > peakTps)) peakTps = tps;
        }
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
    let recentTpsOutput = 0;
    let recentTpsElapsedSeconds = 0;
    const recent: CallSample[] = recentCalls.map((call) => {
      const complete = hasCompleteTiming(call);
      if (complete) {
        recentTpsOutput += call.output;
        recentTpsElapsedSeconds += call.firstTokenSeconds + call.generationSeconds;
      }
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
        tps: complete ? computeTps(call.output, call.firstTokenSeconds, call.generationSeconds) : null,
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
        tps: tpsElapsedSeconds > 0 ? tpsOutput / tpsElapsedSeconds : null,
        recentTps: recentTpsElapsedSeconds > 0 ? recentTpsOutput / recentTpsElapsedSeconds : null,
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
    const isToday = input.range === "today";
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
      lastEnd = isToday ? windowEnd : Math.max(windowEnd, now + 60_000);
    }

    const { conversations, parentById } = await stats.telemetrySnapshot();
    const filterAccount = stats.resolveFilterIdentity(input.accountId, now);
    const inWindow = (at: number): boolean =>
      isToday ? at >= firstStart && at < lastEnd : at >= firstStart && at <= lastEnd;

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
        tpsOutput: number;
        tpsElapsedSeconds: number;
      }
    >();

    const includeCall = (
      convId: string,
      subagentSpawnAt: number | undefined,
      at: number,
      label: string,
      pricingKey: string,
      inputTokens: number,
      cachedTokens: number,
      outputTokens: number,
    ) => {
      if (!inWindow(at)) return null;
      if (filterAccount) {
        const acc = stats.resolveAccountFor(convId, at, parentById, subagentSpawnAt);
        if ((acc ?? UNATTRIBUTED_ACCOUNT_ID) !== filterAccount) return null;
      }
      let row = byModel.get(label);
      if (!row) {
        row = {
          label,
          pricingKey,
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
          tpsOutput: 0,
          tpsElapsedSeconds: 0,
        };
        byModel.set(label, row);
      }
      row.requests += 1;
      row.input += inputTokens;
      row.cached += cachedTokens;
      row.output += outputTokens;
      return row;
    };

    const accumulateGeneration = (
      convId: string,
      subagentSpawnAt: number | undefined,
      at: number,
      gen: Pick<
        ParsedGenerationRecord,
        | "label"
        | "pricingKey"
        | "input"
        | "cached"
        | "output"
        | "hasFirstToken"
        | "hasGeneration"
        | "firstTokenSeconds"
        | "generationSeconds"
        | "error"
        | "retries"
      >,
    ) => {
      const row = includeCall(
        convId,
        subagentSpawnAt,
        at,
        gen.label,
        gen.pricingKey,
        gen.input,
        gen.cached,
        gen.output,
      );
      if (!row) return;
      if (gen.hasFirstToken) {
        row.timedRequests += 1;
        row.firstTokenSeconds += gen.firstTokenSeconds;
      }
      row.generationSeconds += gen.generationSeconds;
      if (hasCompleteTiming(gen)) {
        row.tpsOutput += gen.output;
        row.tpsElapsedSeconds += gen.firstTokenSeconds + gen.generationSeconds;
      }
      if (gen.error) row.errors += 1;
      row.retries += gen.retries;
    };

    for (const conv of conversations) {
      if (scope === "main" && conv.isSubagent) continue;
      if (scope === "subagent" && !conv.isSubagent) continue;
      const parsed = conv.snapshot;
      if (parsed.minCallAtMs === null || parsed.maxCallAtMs === null) continue;
      if (parsed.maxCallAtMs < firstStart) continue;
      if (isToday ? parsed.minCallAtMs >= lastEnd : parsed.minCallAtMs > lastEnd) continue;

      if (!parsed.hasUsageCheckpoints) {
        // Fast path: reuse single-source generationTimes with zero sorting and zero temporary objects.
        for (let i = 0; i < parsed.generations.length; i += 1) {
          const gen = parsed.generations[i]!;
          accumulateGeneration(conv.conversationId, conv.subagentSpawnAt, parsed.generationTimes[i]!, gen);
        }
        continue;
      }

      const resolved = resolveConversationCalls(
        parsed.generations,
        parsed.steps,
        parsed.updatedAtMs,
        parsed.generationTimes,
      );
      for (const call of resolved.calls) {
        if (call.kind === "compaction") {
          const row = includeCall(
            conv.conversationId,
            conv.subagentSpawnAt,
            call.at,
            call.label,
            call.pricingKey,
            call.input,
            call.cached,
            call.output,
          );
          if (!row) continue;
          if (call.isCompaction) row.compactions += 1;
          row.compactionOutput += call.output;
        } else {
          accumulateGeneration(conv.conversationId, conv.subagentSpawnAt, call.at, call);
        }
      }
    }

    const models: ModelHealthRow[] = [...byModel.values()]
      .map(({ tpsOutput, tpsElapsedSeconds, ...row }) => {
        const prompt = row.input + row.cached;
        return {
          ...row,
          successRate: row.requests > 0 ? Math.max(0, 1 - row.errors / row.requests) : null,
          avgFirstTokenSeconds: row.timedRequests > 0 ? row.firstTokenSeconds / row.timedRequests : null,
          tps: tpsElapsedSeconds > 0 ? tpsOutput / tpsElapsedSeconds : null,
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

    const resolved = resolveConversationCalls(
      parsed.generations,
      parsed.steps,
      parsed.updatedAtMs,
      parsed.generationTimes,
    );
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
      } else if (call.input + call.cached + call.output > 0) {
        unpricedRequests += 1;
      }
      if (call.kind === "compaction") {
        if (call.isCompaction) totals.compactions += 1;
        totals.compactionOutput += call.output;
      } else {
        if (call.hasFirstToken) {
          totals.timedRequests += 1;
          totals.firstTokenSeconds += call.firstTokenSeconds;
        }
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
        firstTokenSeconds: call.kind === "call" && call.hasFirstToken ? call.firstTokenSeconds : null,
        generationSeconds: call.kind === "call" && call.hasGeneration ? call.generationSeconds : null,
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
