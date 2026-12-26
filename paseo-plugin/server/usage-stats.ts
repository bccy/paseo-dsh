/**
 * DSH session usage indexing, incremental disk cache, and analytics aggregation.
 *
 * Scans `$DSH_HOME/sessions/**\/*.v4.jsonl.zstd` (and uncompressed `*.jsonl`),
 * extracts per-call token counts, provider/model routing, TTFT, and decode
 * throughput using DSH's own first-token rules (`server/first-token.ts`), and
 * caches parsed call records per file at
 * `$DSH_HOME/.cache/paseo-dsh-usage-v1.json` with atomic `tmp + rename` writes.
 *
 * Zero external runtime dependencies: decompresses zstd via Node's built-in
 * `zlib.zstdDecompress` (Node >= 22.15) with a streaming `zstd -d -c` CLI
 * fallback for older runtimes.
 *
 * @module dsh-paseo/server/usage-stats
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  UNATTRIBUTED_ACCOUNT_ID,
  type WeeklyPoolEstimate,
  type WeeklyWindow,
} from "../shared/antigravity/contracts";
import {
  DAILY_HISTORY_DAYS,
  DEFAULT_USD_TO_CNY_RATE,
  UNPRICED_PRICER,
  USAGE_MAX_TPS,
  USAGE_MAX_TTFT_SECONDS,
  convertUsageCurrency,
  deriveUsageMetrics,
  emptyUsageTotals,
  normalizeUsagePricingKey,
  usageDailyRpc,
  usageStatsRpc,
  type UsageAccountRow,
  type UsageBin,
  type UsageCurrency,
  type UsageDaily,
  type UsageDailyInput,
  type UsageDailyMaxDay,
  type UsageDay,
  type UsageIndexingStatus,
  type UsageModelPricedState,
  type UsageModelRow,
  type UsagePricer,
  type UsagePricerSource,
  type UsageProviderRow,
  type UsageRange,
  type UsageScope,
  type UsageSource,
  type UsageSparklines,
  type UsageStats,
  type UsageStatsInput,
  type UsageTopConversation,
  type UsageTotals,
} from "../shared/usage";
import { dshHome } from "./bootstrap";
import { assistantStreamFirstTokenTime } from "./first-token";
import { PricingStore } from "./pricing";
import {
  CALENDAR_BIN_RANGES as RANGES,
  buildCalendarBins,
  findBinIndex,
  localDayKey,
} from "./stats-bins";
import {
  extractAssistantUsageRecord,
  streamHasFinishChunk,
  TokenUsageFold,
  totalUsageTokens,
  usageBucketsFromRecord,
  usageStepKeyOf,
} from "../shared/token-usage";

export { buildCalendarBins, localDayKey };

// v3: align token usage extraction and retry/same-step folding with DSH `dsh-token-meter`
// (`assistant/attempt` stream usage, `assistant/message` stream fallback, `llm/retry-started` boundary).
const CACHE_VERSION = 3 as const;
const DEFAULT_CACHE_FILENAME = "paseo-dsh-usage-v1.json";
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_PREWARM_DELAY_MS = 3_000;
const DEFAULT_RPC_WAIT_MS = 250;
const DAY_MS = 86_400_000;
const CTIME_COLLISION_WINDOW_MS = 1_000;
/** Corrupt files modified within this window are not cached as empty (may still be mid-write). */
const RECENT_CORRUPT_GRACE_MS = 10_000;

/** One parsed LLM call extracted from a DSH session log file. */
export interface CachedCallRecord {
  /** Call completion timestamp (ms since epoch). */
  at: number;
  provider: string;
  model: string;
  /** Fresh uncached input tokens. */
  input: number;
  /** Cache-read input tokens. */
  cached: number;
  /** Cache-write input tokens (omitted when 0). */
  cacheWrite?: number;
  /** Output tokens including reasoning and tool-call arguments. */
  output: number;
  /** Model context window recorded by `request/context`, when present. */
  contextWindow?: number;
  /** Time to first token in seconds, clamped to `0..300s`, omitted if unmeasured. */
  firstTokenSec?: number;
  /** Decode window in seconds, omitted when invalid or speed > `3000 tok/s`. */
  generationSec?: number;
}

/** One file's cached parse output stored in `paseo-dsh-usage-v1.json`. */
export interface CachedSessionEntry {
  mtimeMs: number;
  size: number;
  isSubagent: boolean;
  calls: CachedCallRecord[];
  corrupt?: boolean;
  ctimeMs?: number;
  fingerprint?: string;
}

export interface UsageCacheFile {
  version: typeof CACHE_VERSION;
  files: Record<string, CachedSessionEntry>;
}

export interface UsageRefreshReport {
  scanned: number;
  parsed: number;
  pruned: number;
  corrupt: number;
  incomplete?: UsageIndexingStatus["incomplete"];
}

/** Normalized Antigravity model call record supplied by `server/antigravity/stats.ts`. */
export interface AntigravityUsageRecord {
  at: number;
  conversationId: string;
  isSubagent: boolean;
  accountId: string | null;
  title?: string | null;
  workspaceName?: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  input: number;
  cached: number;
  output: number;
  firstToken: number;
  generation: number;
}

/** Structural adapter for querying Antigravity usage alongside DSH session logs. */
export interface AntigravityStatsAdapter {
  allRecords(): Promise<readonly AntigravityUsageRecord[]>;
  seenPricingModels?(): Promise<ReadonlyMap<string, string>>;
  accountLabels?(): Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;
  /**
   * Weekly quota window of the selected identity (or the active identity when
   * `account` is omitted). Optional: adapters without a quota timeline make
   * `range: "weekly"` fall back to the trailing 7 days. `model` is accepted for
   * forward compatibility (quota pools are model-family scoped, not per model).
   */
  weeklyWindow?(account?: string, model?: string, now?: number): Promise<WeeklyWindow> | WeeklyWindow;
  /** Optional weekly quota capacity estimator per pool (USD/tokens) for `range: "weekly"`. */
  weeklyEstimates?(
    account?: string,
    pricer?: (
      pricingKey: string,
      input: number,
      cached: number,
      output: number,
      at: number,
    ) => { cost: number; priced: boolean } | null,
    now?: number,
  ): Promise<WeeklyPoolEstimate[]> | WeeklyPoolEstimate[];
  /** Google email `agy` is currently signed in with, or `null` when not observable. */
  activeAccountEmail?(): Promise<string | null> | string | null;
}

export interface UsageStatsEngineOptions {
  /** Override `$DSH_HOME` (primarily for tests and benchmarks). */
  dshHome?: string;
  /** Override the sessions root directory (defaults to `<dshHome>/sessions`). */
  sessionsDir?: string;
  /** Override the cache JSON file path (defaults to `<dshHome>/.cache/paseo-dsh-usage-v1.json`). */
  cachePath?: string;
  /** Structural pricer, factory, or `PricingStore` for dual-currency cost aggregation (defaults to unpriced). */
  pricer?: UsagePricerSource;
  /** Optional Antigravity usage stats reader (`server/antigravity/stats.ts`) for unified multi-source analytics. */
  antigravityStats?: AntigravityStatsAdapter | null;
  /** Files processed concurrently per async batch during indexing (clamped 1..32, default 8). */
  concurrency?: number;
  /** Delay before background prewarm starts (ms, default 3000). */
  prewarmDelayMs?: number;
  /** Max time RPC handlers wait for an in-flight/cold scan before returning live progress (ms, default 250). */
  rpcWaitMs?: number;
  /** Injectable wall clock for deterministic unit tests (defaults to `Date.now`). */
  now?: () => number;
}

export interface UsageQueryOptions {
  /**
   * Maximum time (ms) to wait for a refresh scan before returning the current
   * in-memory snapshot alongside live `indexing` status. Omit to await the full
   * scan (deterministic for tests and direct callers).
   */
  waitMs?: number;
}

interface DiscoveredFile {
  relPath: string;
  absPath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  isZstd: boolean;
}

interface ZlibWithZstd {
  zstdDecompress?: (
    buffer: zlib.InputType,
    callback: (error: Error | null, result: Buffer) => void,
  ) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function roundMillis(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Default path of the incremental usage cache under `$DSH_HOME`. */
export function usageCachePath(home: string = dshHome()): string {
  return path.join(home, ".cache", DEFAULT_CACHE_FILENAME);
}

/**
 * Decompress a zstd payload using Node's built-in `zlib.zstdDecompress` when
 * available, falling back to streaming `zstd -d -c` on older Node versions.
 */
export function decompressZstd(buffer: Buffer, filePath?: string): Promise<Buffer> {
  const zstdFn = (zlib as unknown as ZlibWithZstd).zstdDecompress;
  if (typeof zstdFn === "function") {
    return new Promise<Buffer>((resolve, reject) => {
      zstdFn(buffer, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    });
  }
  return decompressZstdViaCli(buffer, filePath);
}

function decompressZstdViaCli(buffer: Buffer, filePath?: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const args = filePath ? ["-d", "-c", "--", filePath] : ["-d", "-c"];
    const child = spawn("zstd", args, { stdio: [filePath ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    child.on("error", fail);
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks));
      } else {
        const msg = Buffer.concat(stderrChunks).toString("utf8").trim() || `zstd exited with code ${String(code)}`;
        reject(new Error(msg));
      }
    });

    if (!filePath && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(buffer);
    }
  });
}

const TYPE_PREFIX = '{"type":"';
const RELEVANT_PREFIXES = [
  '{"type":"assistant/message"',
  '{"type":"assistant/attempt"',
  '{"type":"llm/retry-started"',
  '{"type":"step/start"',
  '{"type":"request/context"',
  '{"type":"model/selection"',
] as const;

/**
 * Fast line pre-filter fallback for non-canonical JSONL (reordered keys or
 * leading whitespace). Canonical DSH lines hit the O(1) prefix check first.
 */
function lineMayBeRelevant(line: string): boolean {
  return (
    line.indexOf('"assistant/message"') !== -1 ||
    line.indexOf('"assistant/attempt"') !== -1 ||
    line.indexOf('"llm/retry-started"') !== -1 ||
    line.indexOf('"step/start"') !== -1 ||
    line.indexOf('"request/context"') !== -1 ||
    line.indexOf('"model/selection"') !== -1
  );
}

/** Canonical row prefix of a DSH v4 `session/end-seed` event (fast pre-scan). */
const END_SEED_ROW_PREFIX = '{"type":"session/end-seed"';
/** Substring form for non-canonical rows whose keys are reordered. */
const END_SEED_TYPE_TOKEN = '"session/end-seed"';

/**
 * Locate the fork-inherited cut of a seeded DSH v4 session file: the `seq` of
 * the final `session/end-seed` event carrying `data.inherited === true`.
 * DSH's own v4 decoder derives `inheritedEventCount` from exactly that event
 * (a seeded header must carry one and no inherited marker may follow it), so
 * every event at `seq <= cut` belongs to the fork parent and the child file
 * must not count it again.
 *
 * Only rows that can be a marker event are JSON-parsed; quoted copies of the
 * marker text inside messages/tool results carry escaped quotes and are skipped.
 *
 * @returns the cut seq, or `undefined` when the file has no inherited marker.
 */
function findInheritedSeedCut(content: string): number | undefined {
  let cut: number | undefined;
  let from = 0;
  for (;;) {
    const hit = content.indexOf(END_SEED_TYPE_TOKEN, from);
    if (hit === -1) return cut;
    const lineStart = content.lastIndexOf("\n", hit) + 1;
    let lineEnd = content.indexOf("\n", hit + END_SEED_TYPE_TOKEN.length);
    if (lineEnd === -1) lineEnd = content.length;
    const line = content.slice(lineStart, lineEnd);
    // Canonical rows are O(1)-classified; reordered keys also surface as `"inherited"`.
    if (line.startsWith(END_SEED_ROW_PREFIX) || line.includes('"inherited"')) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        event = undefined;
      }
      if (
        isRecord(event) &&
        event.type === "session/end-seed" &&
        isRecord(event.data) &&
        event.data.inherited === true &&
        typeof event.seq === "number" &&
        Number.isSafeInteger(event.seq) &&
        event.seq >= 0
      ) {
        cut = event.seq;
      }
    }
    from = lineEnd + 1;
  }
}

/**
 * Parse the decompressed JSONL text of one DSH v4 session file into subagent
 * classification and metered LLM call records.
 *
 * Tolerates trailing/mid-file corrupt JSON lines without throwing so partially
 * flushed or damaged logs yield all valid calls they contain.
 *
 * For seeded (fork) sessions — whose log begins with a copy of the parent's
 * event prefix — only events after the inherited cut are counted, so parent
 * usage is not double-counted in the child file. A seeded file without an
 * inherited `session/end-seed` marker is structurally corrupt and throws (the
 * caller records it via the existing corrupt-file path).
 */
export function parseSessionJsonl(
  content: string,
  fallbackTimeMs?: number,
): { isSubagent: boolean; calls: CachedCallRecord[]; incomplete?: true } {
  let isSubagent = false;
  let incomplete = false;
  /** Last inherited `session/end-seed` seq; only events after it are child-owned. */
  let inheritedCut: number | undefined;
  const calls: CachedCallRecord[] = [];
  const usageFold = new TokenUsageFold();
  /** Index in `calls` for `usageFold`'s active keyed `(turn, step)` replacement slot, if materialized. */
  let activeCallIndex: number | null = null;
  const stepStarts = new Map<string, number>();
  /** Currently open `(turn, step)` from `step/start`, guarding per-call retry TTFT updates. */
  let activeStepKey: string | null = null;
  let lastContext: { provider?: string; model?: string; contextWindow?: number } | null = null;
  let lastSelection: { provider?: string; model?: string } | null = null;

  let lineStart = 0;
  let sawFirstLine = false;
  let sawRecord = false;
  const len = content.length;

  while (lineStart < len) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = len;
    const trimmedEnd =
      lineEnd > lineStart && content.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const start = lineStart;
    lineStart = lineEnd + 1;

    if (trimmedEnd <= start) continue;

    if (!sawFirstLine) {
      sawFirstLine = true;
      let header: unknown;
      try {
        header = JSON.parse(content.slice(start, trimmedEnd));
      } catch {
        if (content.slice(start, trimmedEnd).trim()) incomplete = true;
        continue;
      }
      sawRecord = isRecord(header) && typeof header.type === "string";
      if (isRecord(header) && header.type === "session") {
        isSubagent =
          header.origin === "subagent" ||
          (typeof header.delegationDepth === "number" && header.delegationDepth > 0);
        if (header.isSeeded === true) {
          inheritedCut = findInheritedSeedCut(content);
          if (inheritedCut === undefined) {
            throw new Error("seeded session is missing its inherited session/end-seed marker");
          }
        }
        continue;
      }
      // If line 0 wasn't a session header (e.g. truncated/headless log), process it normally below.
      if (isRecord(header)) {
        processEvent(header);
      }
      continue;
    }

    if (content[trimmedEnd - 1] !== "}") {
      const trimmed = content.slice(start, trimmedEnd).trimEnd();
      if (!trimmed) continue;
      if (!trimmed.endsWith("}")) {
        incomplete = true;
        continue;
      }
    }

    // O(1) zero-allocation skip for canonical DSH events (tool/result, user/message, etc.).
    let rawLine: string;
    if (content.startsWith(TYPE_PREFIX, start)) {
      let matched = false;
      for (let i = 0; i < RELEVANT_PREFIXES.length; i += 1) {
        if (content.startsWith(RELEVANT_PREFIXES[i]!, start)) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      rawLine = content.slice(start, trimmedEnd);
    } else {
      rawLine = content.slice(start, trimmedEnd);
      if (!lineMayBeRelevant(rawLine)) continue;
    }

    let event: unknown;
    try {
      event = JSON.parse(rawLine);
    } catch {
      incomplete = true;
      continue;
    }
    if (isRecord(event)) {
      if (typeof event.type === "string") sawRecord = true;
      // Seeded sessions: everything at or before the inherited cut is the fork
      // parent's history, already counted in the parent file. Keep only routing
      // metadata (`request/context`, `model/selection`) so child-owned attempts
      // that lack a `finish` chunk still inherit the active route without leaking
      // any parent usage, step timings, or replacement slots.
      if (inheritedCut !== undefined && !(typeof event.seq === "number" && event.seq > inheritedCut)) {
        if (event.type === "request/context" || event.type === "model/selection") {
          processRouteMetadata(event);
        }
        continue;
      }
      processEvent(event);
    }
  }

  function processRouteMetadata(event: Record<string, unknown>): void {
    const type = event.type;
    if (type === "request/context") {
      const data = isRecord(event.data) ? event.data : null;
      if (!data) return;
      const provider = nonEmptyString(data.provider) ?? lastContext?.provider;
      const model = nonEmptyString(data.model) ?? lastContext?.model;
      const cwRaw = data.contextWindow;
      const contextWindow =
        typeof cwRaw === "number" && Number.isFinite(cwRaw) && cwRaw > 0
          ? cwRaw
          : lastContext?.contextWindow;
      lastContext = { provider, model, contextWindow };
      return;
    }

    if (type === "model/selection") {
      const data = isRecord(event.data) ? event.data : null;
      if (!data) return;
      const provider = nonEmptyString(data.provider) ?? lastSelection?.provider;
      const model = nonEmptyString(data.model) ?? lastSelection?.model;
      lastSelection = { provider, model };
    }
  }

  function processEvent(event: Record<string, unknown>): void {
    const type = event.type;
    if (type === "step/start") {
      const data = isRecord(event.data) ? event.data : null;
      const key = data ? usageStepKeyOf(data) : null;
      if (key !== null) {
        const keyStr = `${key.turn}:${key.step}`;
        activeStepKey = keyStr;
        if (typeof event.time === "number" && Number.isFinite(event.time)) {
          stepStarts.set(keyStr, event.time);
        }
      }
      return;
    }

    if (type === "request/context" || type === "model/selection") {
      processRouteMetadata(event);
      return;
    }

    if (type === "llm/retry-started") {
      const data = isRecord(event.data) ? event.data : null;
      if (!data) return;
      if (usageFold.onRetryStarted(data)) {
        activeCallIndex = null;
      }
      // Per-call TTFT (`shared/usage.ts:75`): DSH `dsh-llm-retry` appends
      // `llm/retry-started` right after `cancellableDelay` finishes and right
      // before `dsh-agent-loop` dispatches the next attempt (distinct from
      // upstream `dsh-session-stats`, which measures per-step TTFT from
      // `step/start`). Only advance the start timestamp for the currently active
      // step and never move it backwards, so stray/mismatched retry markers
      // cannot invent or overwrite unrelated step starts.
      const key = usageStepKeyOf(data);
      if (key !== null && typeof event.time === "number" && Number.isFinite(event.time)) {
        const keyStr = `${key.turn}:${key.step}`;
        const prevStart = stepStarts.get(keyStr);
        if (activeStepKey === keyStr && prevStart !== undefined && event.time >= prevStart) {
          stepStarts.set(keyStr, event.time);
        }
      }
      return;
    }

    if (type !== "assistant/message" && type !== "assistant/attempt") return;

    const data = isRecord(event.data) ? event.data : null;
    if (!data) return;

    const buckets = usageBucketsFromRecord(extractAssistantUsageRecord(type, data));
    const stepKey = usageStepKeyOf(data);
    const closeSlot = type === "assistant/attempt" && streamHasFinishChunk(data.stream);
    const step = usageFold.applyBuckets(stepKey, buckets, { closeSlot });
    if (step.mode === "none" || buckets === null) return;

    const { input, cacheRead: cached, cacheWrite, output } = buckets;
    let record: CachedCallRecord | null = null;
    if (totalUsageTokens(buckets) > 0) {
      // Extract first-token time (using DSH's own reader) and final `finish` chunk metadata.
      const stream = Array.isArray(data.stream) ? data.stream : undefined;
      const firstTokenMs = stream
        ? assistantStreamFirstTokenTime(stream)
        : typeof data.firstTokenTime === "number" && Number.isFinite(data.firstTokenTime)
          ? data.firstTokenTime
          : undefined;

      let finishTimeMs: number | undefined;
      let finishProvider: string | undefined;
      let finishModel: string | undefined;

      if (stream) {
        for (let i = stream.length - 1; i >= 0; i -= 1) {
          const rec = stream[i];
          if (!isRecord(rec) || rec.type !== "chunk" || !isRecord(rec.chunk)) continue;
          if (rec.chunk.type !== "finish") continue;
          if (typeof rec.time === "number" && Number.isFinite(rec.time)) {
            finishTimeMs = rec.time;
          }
          const replayState = isRecord(rec.chunk.replayState) ? rec.chunk.replayState : undefined;
          const response = replayState && isRecord(replayState.response) ? replayState.response : undefined;
          if (response) {
            finishProvider = nonEmptyString(response.provider);
            finishModel = nonEmptyString(response.model);
          }
          break;
        }
      }

      const message = isRecord(data.message) ? data.message : undefined;
      const messageSource = message && isRecord(message.source) ? message.source : undefined;
      const sourceProvider = messageSource ? nonEmptyString(messageSource.provider) : undefined;
      const sourceModel = messageSource ? nonEmptyString(messageSource.model) : undefined;

      const provider = finishProvider ?? sourceProvider ?? lastContext?.provider ?? lastSelection?.provider ?? "unknown";
      const model = finishModel ?? sourceModel ?? lastContext?.model ?? lastSelection?.model ?? "unknown";

      const eventTimeMs = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : undefined;
      const at = eventTimeMs ?? finishTimeMs ?? firstTokenMs ?? fallbackTimeMs;
      if (at !== undefined && Number.isFinite(at) && at > 0) {
        // TTFT: `firstChunk.time - stepStart.time` matched by same (turn, step), clamped 0..300s.
        let firstTokenSec: number | undefined;
        if (stepKey !== null && firstTokenMs !== undefined) {
          const stepStartMs = stepStarts.get(`${stepKey.turn}:${stepKey.step}`);
          if (stepStartMs !== undefined) {
            const rawSec = (firstTokenMs - stepStartMs) / 1000;
            firstTokenSec = roundMillis(Math.min(USAGE_MAX_TTFT_SECONDS, Math.max(0, rawSec)));
          }
        }

        // Generation duration: `finish.time - firstChunk.time` (fallback to event.time), excluding speed > 3000 tok/s.
        let generationSec: number | undefined;
        const decodeEndMs = finishTimeMs ?? eventTimeMs;
        if (decodeEndMs !== undefined && firstTokenMs !== undefined && output > 0) {
          const rawGenSec = (decodeEndMs - firstTokenMs) / 1000;
          if (rawGenSec > 0) {
            const tps = output / rawGenSec;
            if (tps <= USAGE_MAX_TPS) {
              generationSec = roundMillis(rawGenSec);
            }
          }
        }

        const built: CachedCallRecord = {
          at,
          provider,
          model,
          input,
          cached,
          output,
        };
        if (cacheWrite > 0) built.cacheWrite = cacheWrite;
        if (lastContext?.contextWindow !== undefined) built.contextWindow = lastContext.contextWindow;
        if (firstTokenSec !== undefined) built.firstTokenSec = firstTokenSec;
        if (generationSec !== undefined) built.generationSec = generationSec;
        record = built;
      }
    }

    // Legacy unkeyed rows append independently without touching the active keyed
    // replacement slot; only valid non-empty records enter `calls`.
    if (stepKey === null) {
      if (record !== null) calls.push(record);
      return;
    }
    if (step.mode === "append") activeCallIndex = null;
    if (activeCallIndex !== null) {
      calls.splice(activeCallIndex, 1);
      activeCallIndex = null;
    }
    if (record !== null) {
      calls.push(record);
      activeCallIndex = closeSlot ? null : calls.length - 1;
    }
  }

  if (!sawRecord) throw new Error("session log contains no readable records");
  return { isSubagent, calls, ...(incomplete ? { incomplete: true } : {}) };
}

function dayNumberFromKey(key: string): number {
  const [year = 1970, month = 1, day = 1] = key.split("-").map(Number);
  return Math.round(Date.UTC(year, month - 1, day) / DAY_MS);
}

function accumulateCall(totals: UsageTotals, call: CachedCallRecord, cost: number | null): void {
  const cacheWrite = call.cacheWrite ?? 0;
  totals.requests += 1;
  totals.input += call.input;
  totals.cached += call.cached;
  totals.cacheWrite += cacheWrite;
  totals.output += call.output;
  totals.totalTokens += call.input + call.cached + cacheWrite + call.output;
  if (call.generationSec !== undefined && call.generationSec > 0) {
    totals.generationSeconds += call.generationSec;
    totals.generationOutput += call.output;
  }
  if (call.firstTokenSec !== undefined) {
    totals.firstTokenSeconds += call.firstTokenSec;
    totals.firstTokenRequests += 1;
  }
  if (cost !== null) {
    totals.cost += cost;
    totals.pricedRequests += 1;
  }
}

function matchesModelFilter(
  provider: string,
  model: string,
  filterModel: string,
  extraCandidates?: readonly (string | null | undefined)[],
): boolean {
  if (model === filterModel || `${provider}/${model}` === filterModel) return true;
  if (extraCandidates) {
    for (const candidate of extraCandidates) {
      if (candidate && (candidate === filterModel || `${provider}/${candidate}` === filterModel)) {
        return true;
      }
    }
  }
  return false;
}

const ANTIGRAVITY_PROVIDER = "antigravity" as const;
const ANTIGRAVITY_PRICE_ROW_PREFIX = `${ANTIGRAVITY_PROVIDER}/pricing/`;

function matchesAntigravityFilter(
  filter: string,
  record: AntigravityUsageRecord,
  label: string,
  pricingKey: string,
): boolean {
  if (filter.startsWith(ANTIGRAVITY_PRICE_ROW_PREFIX)) {
    return filter === `${ANTIGRAVITY_PRICE_ROW_PREFIX}${pricingKey}`;
  }
  return matchesModelFilter(ANTIGRAVITY_PROVIDER, label, filter, [record.modelId, record.pricingKey, pricingKey]);
}

function antigravityPricingModel(record: AntigravityUsageRecord): string {
  return nonEmptyString(record.modelId) ?? nonEmptyString(record.pricingKey) ?? record.label;
}

function antigravityRecordToCall(record: AntigravityUsageRecord): CachedCallRecord {
  const input = nonNegNumber(record.input);
  const cached = nonNegNumber(record.cached);
  const output = nonNegNumber(record.output);
  const label = nonEmptyString(record.label) ?? nonEmptyString(record.modelId) ?? nonEmptyString(record.pricingKey) ?? "Unknown model";

  let firstTokenSec: number | undefined;
  if (typeof record.firstToken === "number" && Number.isFinite(record.firstToken) && record.firstToken > 0) {
    firstTokenSec = roundMillis(Math.min(USAGE_MAX_TTFT_SECONDS, record.firstToken));
  }

  let generationSec: number | undefined;
  if (
    typeof record.generation === "number" &&
    Number.isFinite(record.generation) &&
    record.generation > 0 &&
    output > 0
  ) {
    const tps = output / record.generation;
    if (tps <= USAGE_MAX_TPS) {
      generationSec = roundMillis(record.generation);
    }
  }

  const call: CachedCallRecord = {
    at: record.at,
    provider: ANTIGRAVITY_PROVIDER,
    model: label,
    input,
    cached,
    output,
  };
  if (firstTokenSec !== undefined) call.firstTokenSec = firstTokenSec;
  if (generationSec !== undefined) call.generationSec = generationSec;
  return call;
}

function isSupportedSessionFile(name: string): { supported: boolean; isZstd: boolean } {
  if (name.endsWith(".v4.jsonl.zstd")) return { supported: true, isZstd: true };
  if (name.endsWith(".jsonl")) return { supported: true, isZstd: false };
  return { supported: false, isZstd: false };
}

async function discoverSessionFiles(sessionsDir: string, hasCache: boolean) {
  const found: DiscoveredFile[] = [];
  const failedDirectories = new Set<string>();
  const failedFiles = new Set<string>();

  async function walk(dir: string, relPrefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!relPrefix && !hasCache && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      failedDirectories.add(relPrefix);
      return;
    }

    const subdirs: Array<{ abs: string; rel: string }> = [];
    const fileCandidates: Array<{ abs: string; rel: string; isZstd: boolean }> = [];

    for (const ent of entries) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        subdirs.push({ abs, rel });
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        const check = isSupportedSessionFile(ent.name);
        if (check.supported) {
          fileCandidates.push({ abs, rel, isZstd: check.isZstd });
        }
      }
    }

    if (fileCandidates.length > 0) {
      await Promise.all(
        fileCandidates.map(async (item) => {
          const stat = await fs.stat(item.abs).catch(() => null);
          if (!stat) {
            failedFiles.add(item.rel);
            return;
          }
          if (!stat.isFile()) return;
          found.push({
            relPath: item.rel,
            absPath: item.abs,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            size: stat.size,
            isZstd: item.isZstd,
          });
        }),
      );
    }

    // Walk subdirectories in modest parallel chunks so huge trees stay fast without fd exhaustion.
    const DIR_BATCH = 16;
    for (let i = 0; i < subdirs.length; i += DIR_BATCH) {
      const slice = subdirs.slice(i, i + DIR_BATCH);
      await Promise.all(slice.map((sub) => walk(sub.abs, sub.rel)));
    }
  }

  await walk(sessionsDir, "");
  return { found, failedDirectories, failedFiles };
}

function inFailedDirectory(relPath: string, directories: ReadonlySet<string>): boolean {
  if (directories.has("")) return true;
  for (let slash = relPath.indexOf("/"); slash >= 0; slash = relPath.indexOf("/", slash + 1)) {
    if (directories.has(relPath.slice(0, slash))) return true;
  }
  return false;
}

function isNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeCachedEntry(raw: unknown): CachedSessionEntry | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.mtimeMs !== "number" ||
    !Number.isFinite(raw.mtimeMs) ||
    typeof raw.size !== "number" ||
    !Number.isFinite(raw.size) ||
    typeof raw.isSubagent !== "boolean" ||
    !Array.isArray(raw.calls)
  ) {
    return null;
  }

  const calls: CachedCallRecord[] = [];
  for (const item of raw.calls) {
    if (!isRecord(item)) return null;
    if (
      typeof item.at !== "number" ||
      !Number.isFinite(item.at) ||
      typeof item.provider !== "string" ||
      typeof item.model !== "string" ||
      !isNonNegative(item.input) ||
      !isNonNegative(item.cached) ||
      !isNonNegative(item.output) ||
      (item.cacheWrite !== undefined && !isNonNegative(item.cacheWrite)) ||
      (item.firstTokenSec !== undefined &&
        (!isNonNegative(item.firstTokenSec) || item.firstTokenSec > USAGE_MAX_TTFT_SECONDS)) ||
      (item.generationSec !== undefined && !isNonNegative(item.generationSec))
    ) {
      return null;
    }
    const rec: CachedCallRecord = {
      at: item.at,
      provider: item.provider,
      model: item.model,
      input: item.input,
      cached: item.cached,
      output: item.output,
    };
    if (typeof item.cacheWrite === "number" && item.cacheWrite > 0) rec.cacheWrite = item.cacheWrite;
    if (typeof item.contextWindow === "number" && item.contextWindow > 0) rec.contextWindow = item.contextWindow;
    if (typeof item.firstTokenSec === "number" && Number.isFinite(item.firstTokenSec)) {
      rec.firstTokenSec = item.firstTokenSec;
    }
    if (typeof item.generationSec === "number" && Number.isFinite(item.generationSec) && item.generationSec > 0) {
      rec.generationSec = item.generationSec;
    }
    calls.push(rec);
  }

  const entry: CachedSessionEntry = {
    mtimeMs: raw.mtimeMs,
    size: raw.size,
    isSubagent: raw.isSubagent,
    calls,
  };
  if (raw.corrupt === true) entry.corrupt = true;
  if (typeof raw.ctimeMs === "number") entry.ctimeMs = raw.ctimeMs;
  if (typeof raw.fingerprint === "string") entry.fingerprint = raw.fingerprint;
  return entry;
}

function raceWithTimeout(promise: Promise<unknown>, waitMs: number): Promise<void> {
  if (waitMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    timer.unref?.();
    void promise.then(done, done);
  });
}

async function resolvePricer(source: UsagePricerSource): Promise<UsagePricer> {
  if (typeof source === "function") return await source();
  if ("resolver" in source && typeof source.resolver === "function") return await source.resolver();
  return source as UsagePricer;
}

function priceCallInCurrency(
  pricer: UsagePricer,
  call: CachedCallRecord,
  targetCurrency: UsageCurrency,
  usdToCnyRate: number,
  pricingModelOverride?: string,
): { pricingKey: string; cost: number | null } {
  const result = pricer.priceCall({
    model: pricingModelOverride ?? call.model,
    provider: call.provider,
    tokens: {
      input: call.input,
      cached: call.cached,
      cacheWrite: call.cacheWrite ?? 0,
      output: call.output,
    },
    at: call.at,
  });
  if (!result.priced) {
    return { pricingKey: result.pricingKey, cost: null };
  }
  if (result.displayCurrency === targetCurrency && result.cost !== null && Number.isFinite(result.cost)) {
    return { pricingKey: result.pricingKey, cost: result.cost };
  }
  if (result.nativeCost !== null && result.nativeCurrency !== null && Number.isFinite(result.nativeCost)) {
    return {
      pricingKey: result.pricingKey,
      cost: convertUsageCurrency(result.nativeCost, result.nativeCurrency, targetCurrency, usdToCnyRate),
    };
  }
  if (result.cost !== null && Number.isFinite(result.cost)) {
    return {
      pricingKey: result.pricingKey,
      cost: convertUsageCurrency(result.cost, result.displayCurrency, targetCurrency, usdToCnyRate),
    };
  }
  return { pricingKey: result.pricingKey, cost: null };
}

type CallPrice = ReturnType<typeof priceCallInCurrency>;

class UsagePrices {
  readonly dsh = new WeakMap<CachedSessionEntry, CallPrice[]>();
  readonly antigravity: Array<{
    account: string | null;
    conversation: string;
    model: string;
    call: CachedCallRecord;
    price: CallPrice;
  }> = [];
  readonly priceCall: UsagePricer["priceCall"];

  constructor(
    readonly pricer: UsagePricer,
    readonly currency: UsageCurrency,
    readonly rate: number,
    readonly day: string,
  ) {
    this.priceCall = pricer.priceCall;
  }

  forSession(entry: CachedSessionEntry): CallPrice[] {
    let prices = this.dsh.get(entry);
    if (!prices) {
      prices = [];
      this.dsh.set(entry, prices);
    }
    return prices;
  }

  forAntigravity(index: number, record: AntigravityUsageRecord, call: CachedCallRecord): CallPrice {
    const model = antigravityPricingModel(record);
    const cached = this.antigravity[index];
    if (cached && cached.account === record.accountId && cached.conversation === record.conversationId &&
        cached.model === model && cached.call.at === call.at && cached.call.input === call.input &&
        cached.call.cached === call.cached && cached.call.output === call.output) {
      return cached.price;
    }
    const price = priceCallInCurrency(this.pricer, call, this.currency, this.rate, model);
    if (!price.pricingKey) price.pricingKey = record.pricingKey || normalizeUsagePricingKey(model);
    this.antigravity[index] = { account: record.accountId, conversation: record.conversationId, model, call, price };
    return price;
  }
}

/**
 * Stateful incremental usage indexer and analytics engine.
 *
 * Keeps parsed call entries in memory backed by an atomic JSON disk cache.
 * Supports background prewarming, single-flight incremental refreshes, and
 * non-blocking live indexing progress reporting for RPC clients.
 */
export class UsageStatsEngine {
  readonly sessionsDir: string;
  readonly cachePath: string;
  readonly concurrency: number;
  readonly prewarmDelayMs: number;
  readonly rpcWaitMs: number;

  private readonly now: () => number;
  private pricer: UsagePricerSource;
  private storeResolver?: { revision: string; pricer: UsagePricer };
  private prices?: UsagePrices;
  private antigravityStats: AntigravityStatsAdapter | null;
  private readonly entries = new Map<string, CachedSessionEntry>();
  private diskCacheLoaded: Promise<void> | null = null;
  private activeRefresh: Promise<UsageRefreshReport> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private writeSeq = 0;
  private prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private indexing: UsageIndexingStatus = { active: false, done: 0, total: 0 };

  constructor(options: UsageStatsEngineOptions = {}) {
    const resolvedHome = options.dshHome ?? dshHome();
    this.sessionsDir = options.sessionsDir ?? path.join(resolvedHome, "sessions");
    this.cachePath = options.cachePath ?? usageCachePath(resolvedHome);
    this.pricer = options.pricer ?? UNPRICED_PRICER;
    this.antigravityStats = options.antigravityStats ?? null;
    const rawConc = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.concurrency = Math.min(32, Math.max(1, Math.floor(rawConc)));
    this.prewarmDelayMs = Math.max(0, options.prewarmDelayMs ?? DEFAULT_PREWARM_DELAY_MS);
    this.rpcWaitMs = Math.max(0, options.rpcWaitMs ?? DEFAULT_RPC_WAIT_MS);
    this.now = options.now ?? Date.now;
  }

  setPricer(pricer: UsagePricerSource): void {
    this.pricer = pricer;
    this.storeResolver = undefined;
    this.prices = undefined;
  }

  setAntigravityStats(adapter: AntigravityStatsAdapter | null): void {
    this.antigravityStats = adapter;
    this.prices = undefined;
  }

  private async pricingSnapshot(): Promise<UsagePricer> {
    const source = this.pricer;
    if (!(source instanceof PricingStore)) return resolvePricer(source);
    await source.load();
    const revision = JSON.stringify([source.snapshot(), source.catalogSnapshot()]);
    if (this.storeResolver?.revision === revision) return this.storeResolver.pricer;
    const pricer = source.createResolver();
    if (this.pricer === source) this.storeResolver = { revision, pricer };
    return pricer;
  }

  private callPrices(pricer: UsagePricer, currency: UsageCurrency, rate: number, now: number): UsagePrices {
    const day = localDayKey(now);
    const prices = this.prices;
    if (prices && prices.pricer === pricer && prices.priceCall === pricer.priceCall &&
        prices.currency === currency && prices.rate === rate && prices.day === day) {
      return prices;
    }
    this.prices = new UsagePrices(pricer, currency, rate, day);
    return this.prices;
  }

  getIndexingStatus(): UsageIndexingStatus {
    const { incomplete, ...progress } = this.indexing;
    return incomplete ? { ...progress, incomplete: { ...incomplete } } : progress;
  }

  /**
   * Schedule a delayed background prewarm (default 3s) so cold indexing runs
   * off the startup critical path without keeping Node alive on shutdown.
   */
  startBackgroundPrewarm(delayMs: number = this.prewarmDelayMs): void {
    if (this.disposed || this.prewarmTimer !== null) return;
    const delay = Math.max(0, delayMs);
    this.prewarmTimer = setTimeout(() => {
      this.prewarmTimer = null;
      if (this.disposed) return;
      void this.refresh().catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[dsh-paseo] usage background prewarm failed: ${msg}\n`);
      });
    }, delay);
    this.prewarmTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.prewarmTimer !== null) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = null;
    }
  }

  private loadDiskCache(): Promise<void> {
    this.diskCacheLoaded ??= (async () => {
      try {
        const raw = await fs.readFile(this.cachePath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !isRecord(parsed.files)) {
          return;
        }
        for (const [relPath, rawEntry] of Object.entries(parsed.files)) {
          const entry = sanitizeCachedEntry(rawEntry);
          if (entry) this.entries.set(relPath, entry);
        }
        this.indexing = {
          active: this.indexing.active,
          done: this.entries.size,
          total: Math.max(this.indexing.total, this.entries.size),
        };
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== "ENOENT") {
          const msg = error instanceof Error ? error.message : String(error);
          process.stderr.write(`[dsh-paseo] usage cache ignored (will rebuild): ${msg}\n`);
        }
      }
    })();
    return this.diskCacheLoaded;
  }

  private persistDiskCache(): Promise<void> {
    const files: Record<string, CachedSessionEntry> = {};
    for (const [relPath, entry] of this.entries) {
      files[relPath] = entry;
    }
    const payload: UsageCacheFile = { version: CACHE_VERSION, files };
    const serialized = JSON.stringify(payload);

    const run = this.writeChain.then(async () => {
      if (this.disposed) return;
      const dir = path.dirname(this.cachePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = `${this.cachePath}.${process.pid}.${Date.now()}.${++this.writeSeq}.tmp`;
      try {
        await fs.writeFile(temp, serialized, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temp, this.cachePath);
      } catch (error) {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async parseOneFile(file: DiscoveredFile, cached?: CachedSessionEntry): Promise<{
    entry: CachedSessionEntry | null;
    corrupt: boolean;
    verified?: boolean;
  }> {
    const readStarted = Date.now();
    const recent = readStarted - file.ctimeMs <= CTIME_COLLISION_WINDOW_MS;
    const metadata = { mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, size: file.size };
    let read = false;
    let fingerprint: string | undefined;
    try {
      const bytes = await fs.readFile(file.absPath);
      read = true;
      if (recent || cached?.fingerprint) {
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (cached?.fingerprint === digest && cached.mtimeMs === file.mtimeMs &&
            cached.ctimeMs === file.ctimeMs && cached.size === file.size) {
          if (!recent) delete cached.fingerprint;
          return { entry: cached, corrupt: !!cached.corrupt, verified: true };
        }
        if (recent) fingerprint = digest;
      }
      const text = (file.isZstd ? await decompressZstd(bytes) : bytes).toString("utf8");
      const parsed = parseSessionJsonl(text, file.mtimeMs);
      return {
        entry: {
          ...metadata,
          fingerprint,
          isSubagent: parsed.isSubagent,
          calls: parsed.calls,
          ...(parsed.incomplete ? { corrupt: true } : {}),
        },
        corrupt: !!parsed.incomplete,
      };
    } catch {
      // Gracefully tolerate corrupt/truncated zstd or unreadable files.
      // If the file was modified very recently, skip caching so an active writer is retried.
      const ageMs = readStarted - file.mtimeMs;
      if (!read || ageMs < RECENT_CORRUPT_GRACE_MS) {
        return { entry: null, corrupt: true };
      }
      return {
        entry: {
          ...metadata,
          fingerprint,
          isSubagent: false,
          calls: [],
          corrupt: true,
        },
        corrupt: true,
      };
    }
  }

  /**
   * Incrementally synchronize the in-memory and disk cache with `$DSH_HOME/sessions`.
   * Concurrent callers share one single-flight scan.
   */
  refresh(): Promise<UsageRefreshReport> {
    if (this.activeRefresh) return this.activeRefresh;
    const run = this.runRefresh().finally(() => {
      this.activeRefresh = null;
    });
    this.activeRefresh = run;
    return run;
  }

  private async runRefresh(): Promise<UsageRefreshReport> {
    if (this.prewarmTimer !== null) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = null;
    }

    if (this.disposed) {
      return { scanned: 0, parsed: 0, pruned: 0, corrupt: 0 };
    }

    this.indexing = { ...this.indexing, active: true, done: this.entries.size, total: this.entries.size };

    try {
      await this.loadDiskCache();
      if (this.disposed) {
        return { scanned: 0, parsed: 0, pruned: 0, corrupt: 0 };
      }

      const { found, failedDirectories, failedFiles } = await discoverSessionFiles(this.sessionsDir, this.entries.size > 0);
      const seen = new Set<string>();
      const dirty: DiscoveredFile[] = [];
      const issues = { directories: failedDirectories.size, staleFiles: 0, missingFiles: 0 };
      const markUnavailable = (relPath: string) => {
        const cached = this.entries.get(relPath);
        if (cached && !cached.corrupt) issues.staleFiles += 1;
        else issues.missingFiles += 1;
      };
      for (const relPath of failedFiles) markUnavailable(relPath);
      let corruptCount = 0;

      for (const file of found) {
        seen.add(file.relPath);
        const cached = this.entries.get(file.relPath);
        if (!cached || cached.fingerprint || cached.mtimeMs !== file.mtimeMs ||
            cached.size !== file.size || cached.ctimeMs !== file.ctimeMs) {
          dirty.push(file);
        } else if (cached.corrupt) {
          corruptCount += 1;
          markUnavailable(file.relPath);
        }
      }

      // Auto-prune deleted session files from cache.
      let pruned = 0;
      for (const relPath of this.entries.keys()) {
        if (seen.has(relPath) || failedFiles.has(relPath)) continue;
        if (inFailedDirectory(relPath, failedDirectories)) {
          markUnavailable(relPath);
        } else {
          this.entries.delete(relPath);
          pruned += 1;
        }
      }

      const total = found.length;
      const unchanged = total - dirty.length;
      let done = unchanged;
      let parsedCount = 0;
      let cacheMutated = pruned > 0;

      const diagnostics = () => issues.directories || issues.staleFiles || issues.missingFiles
        ? { incomplete: issues }
        : {};
      this.indexing = { ...this.indexing, active: true, done, total, ...diagnostics() };

      if (dirty.length > 0) {
        for (let offset = 0; offset < dirty.length; offset += this.concurrency) {
          if (this.disposed) break;
          const batch = dirty.slice(offset, offset + this.concurrency);
          await Promise.all(
            batch.map(async (file) => {
              const cached = this.entries.get(file.relPath);
              const result = await this.parseOneFile(file, cached);
              if (result.corrupt) {
                corruptCount += 1;
                markUnavailable(file.relPath);
                this.indexing.incomplete = issues;
              }
              if (result.verified) {
                if (!cached?.fingerprint) cacheMutated = true;
              } else if (result.entry && (!result.corrupt || !cached || cached.corrupt)) {
                this.entries.set(file.relPath, result.entry);
                cacheMutated = true;
              }
              if (!result.verified) parsedCount += 1;
              done += 1;
              this.indexing.done = done;
            }),
          );
          if (offset + this.concurrency < dirty.length) {
            await yieldToEventLoop();
          }
        }
      }

      if (cacheMutated && !this.disposed) {
        await this.persistDiskCache().catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          process.stderr.write(`[dsh-paseo] could not save usage cache: ${msg}\n`);
        });
      }

      this.indexing = { active: true, done, total, ...diagnostics() };
      return { scanned: total, parsed: parsedCount, pruned, corrupt: corruptCount, ...diagnostics() };
    } finally {
      this.indexing.active = false;
    }
  }

  private async prepareSnapshot(options?: UsageQueryOptions): Promise<void> {
    await this.loadDiskCache();
    const waitMs = options?.waitMs;
    if (this.activeRefresh) {
      if (waitMs === undefined) {
        await this.activeRefresh;
      } else {
        await raceWithTimeout(this.activeRefresh, waitMs);
      }
      return;
    }

    const scan = this.refresh();
    if (waitMs === undefined) {
      await scan;
    } else {
      await raceWithTimeout(scan, waitMs);
    }
  }

  private resolveEffectiveSource(requested?: UsageSource): UsageSource {
    if (requested !== undefined) return requested;
    return this.antigravityStats ? "all" : "dsh";
  }

  private availableSources(): Array<"dsh" | "antigravity"> {
    return this.antigravityStats ? ["dsh", "antigravity"] : ["dsh"];
  }

  private async loadAntigravityRecords(): Promise<readonly AntigravityUsageRecord[]> {
    if (!this.antigravityStats) return [];
    return await this.antigravityStats.allRecords();
  }

  private async loadAntigravityAccountLabels(): Promise<Readonly<Record<string, string>>> {
    if (!this.antigravityStats?.accountLabels) return {};
    try {
      return (await this.antigravityStats.accountLabels()) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * List distinct models observed across indexed sessions (useful for seeding
   * the pricing dialog with locally seen models).
   */
  async seenModels(options?: UsageQueryOptions): Promise<Array<{ provider: string; model: string; pricingKey: string }>> {
    const [, agRecords, pricerSnapshot] = await Promise.all([
      this.prepareSnapshot(options),
      this.loadAntigravityRecords().catch(() => [] as readonly AntigravityUsageRecord[]),
      this.pricingSnapshot(),
    ]);
    const seen = new Map<string, { provider: string; model: string; pricingKey: string }>();
    const resolveKeyFor = (model: string, provider: string): string =>
      pricerSnapshot.resolveKey
        ? pricerSnapshot.resolveKey(model, provider)
        : pricerSnapshot.priceCall({
            model,
            provider,
            tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0 },
          }).pricingKey || normalizeUsagePricingKey(model);

    for (const entry of this.entries.values()) {
      for (const call of entry.calls) {
        const key = `${call.provider}/${call.model}`;
        if (seen.has(key)) continue;
        seen.set(key, {
          provider: call.provider,
          model: call.model,
          pricingKey: resolveKeyFor(call.model, call.provider),
        });
      }
    }

    for (const record of agRecords) {
      const label =
        nonEmptyString(record.label) ??
        nonEmptyString(record.modelId) ??
        nonEmptyString(record.pricingKey) ??
        "Unknown model";
      const pricingLookup = antigravityPricingModel(record);
      const key = `${ANTIGRAVITY_PROVIDER}/${pricingLookup}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        provider: ANTIGRAVITY_PROVIDER,
        model: label,
        pricingKey: resolveKeyFor(pricingLookup, ANTIGRAVITY_PROVIDER),
      });
    }

    return [...seen.values()].sort((a, b) => a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider));
  }

  /** Map of `pricingKey -> display model label` compatible with `PricingStore.state(seenModels)`. */
  async seenPricingModels(options?: UsageQueryOptions): Promise<Map<string, string>> {
    const [list, agSeen, pricerSnapshot] = await Promise.all([
      this.seenModels(options),
      this.antigravityStats?.seenPricingModels
        ? this.antigravityStats.seenPricingModels().catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
      this.pricingSnapshot(),
    ]);
    const map = new Map<string, string>();
    // Prefer clean Antigravity family labels (e.g. "Gemini 4 Carbon" without effort suffix).
    for (const [rawKey, rawLabel] of agSeen.entries()) {
      const key = pricerSnapshot.resolveKey
        ? pricerSnapshot.resolveKey(rawKey, ANTIGRAVITY_PROVIDER)
        : normalizeUsagePricingKey(rawKey);
      if (key && key !== "unknown" && !map.has(key)) {
        map.set(key, rawLabel.trim() || key);
      }
    }
    for (const item of list) {
      if (!map.has(item.pricingKey)) {
        map.set(item.pricingKey, item.model);
      }
    }
    return map;
  }

  /** Compute time-windowed usage analytics (`dsh.usage.stats`). */
  async stats(input: UsageStatsInput, options?: UsageQueryOptions): Promise<UsageStats> {
    const effectiveSource = this.resolveEffectiveSource(input.source);
    const availableSources = this.availableSources();
    const includeDsh = effectiveSource === "dsh" || effectiveSource === "all";
    const includeAntigravity =
      (effectiveSource === "antigravity" || effectiveSource === "all") &&
      this.antigravityStats !== null;

    const range: UsageRange = (input.range as string) === "24h" ? "today" : input.range;
    const isWeekly = range === "weekly";
    const now = this.now();

    const [, agRecords, accountLabels, pricerSnapshot, agWeekly, agActiveEmail] = await Promise.all([
      includeDsh ? this.prepareSnapshot(options) : Promise.resolve(),
      includeAntigravity
        ? effectiveSource === "all"
          ? this.loadAntigravityRecords().catch((error: unknown) => {
              console.warn(
                `dsh-paseo: failed to load Antigravity usage records for unified stats: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              return [] as readonly AntigravityUsageRecord[];
            })
          : this.loadAntigravityRecords()
        : Promise.resolve([] as readonly AntigravityUsageRecord[]),
      includeAntigravity ? this.loadAntigravityAccountLabels() : Promise.resolve({} as Readonly<Record<string, string>>),
      this.pricingSnapshot(),
      // The rolling weekly axis is anchored at the Antigravity quota window when the
      // adapter can observe one; adapters without a quota timeline leave this `null`.
      includeAntigravity && this.antigravityStats?.weeklyWindow
        ? Promise.resolve(this.antigravityStats.weeklyWindow(input.account, input.model, now)).catch(() => null)
        : null,
      includeAntigravity && this.antigravityStats?.activeAccountEmail
        ? Promise.resolve(this.antigravityStats.activeAccountEmail()).catch(() => null)
        : null,
    ]);

    const displayCurrency: UsageCurrency = input.currency ?? pricerSnapshot.displayCurrency;
    const usdToCnyRate =
      Number.isFinite(pricerSnapshot.usdToCnyRate) && pricerSnapshot.usdToCnyRate > 0
        ? pricerSnapshot.usdToCnyRate
        : DEFAULT_USD_TO_CNY_RATE;

    const agWeeklyEstimates =
      range === "weekly" && includeAntigravity && this.antigravityStats?.weeklyEstimates
        ? await Promise.resolve(
            this.antigravityStats.weeklyEstimates(
              input.account,
              (pricingKey, inputTokens, cachedTokens, outputTokens, at) => {
                const { cost } = priceCallInCurrency(
                  pricerSnapshot,
                  {
                    at,
                    provider: ANTIGRAVITY_PROVIDER,
                    model: pricingKey,
                    input: inputTokens,
                    cached: cachedTokens,
                    output: outputTokens,
                  },
                  "USD",
                  usdToCnyRate,
                );
                return cost === null ? null : { cost, priced: true };
              },
              now,
            ),
          ).catch(() => [])
        : [];

    const prices = this.callPrices(pricerSnapshot, displayCurrency, usdToCnyRate, now);
    const scope: UsageScope = input.scope ?? "all";
    const filterProvider = input.provider;
    const filterAccount = input.account;
    const filterModel = input.model;

    // `range: "weekly"` is a rolling window: it starts at the Antigravity quota reset
    // (or 7 days back when no quota timeline is available) and ends at `now`. Bins use
    // the coarsest step that keeps the bucket count <= 32, with a short trailing bucket.
    const weeklyStart = agWeekly?.windowStart ?? now - 7 * DAY_MS;
    const weeklyEnd = now;
    let binMs: number;
    let windows: Array<{ start: number; end: number }>;
    let firstStart: number;
    let windowEnd: number;
    let lastEnd: number;
    if (range === "weekly") {
      binMs =
        [60_000, 300_000, 900_000, 3_600_000, 21_600_000].find(
          (step) => (weeklyEnd - weeklyStart) / step <= 32,
        ) ?? 21_600_000;
      const weeklyBins: Array<{ start: number; end: number }> = [];
      let from = weeklyStart;
      do {
        const end = Math.min(from + binMs, weeklyEnd);
        weeklyBins.push({ start: from, end });
        from = end;
      } while (from < weeklyEnd);
      windows = weeklyBins;
      firstStart = weeklyStart;
      windowEnd = weeklyEnd;
      lastEnd = Math.max(weeklyEnd, now + 60_000);
    } else {
      binMs = RANGES[range].binMs;
      windows = buildCalendarBins(now, range);
      firstStart = windows[0]!.start;
      windowEnd = windows[windows.length - 1]!.end;
      lastEnd = Math.max(windowEnd, now + 60_000);
    }

    // Also inspect the 371-day window for `hasSubagents` so the scope switcher stays visible
    // when subagent activity appears in the 53-week heatmap even if today's window is quiet.
    const anchor = new Date(now);
    const dailyStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - (DAILY_HISTORY_DAYS - 1),
    ).getTime();

    const bins: UsageBin[] = windows.map((win) => ({
      start: win.start,
      end: win.end,
      ...emptyUsageTotals(),
    }));
    const totals = emptyUsageTotals();
    const breakdown = { main: emptyUsageTotals(), subagent: emptyUsageTotals() };
    const providerMap = new Map<string, { totals: UsageTotals; sessions: Set<string> }>();
    const accountMap = new Map<string, { totals: UsageTotals; sessions: Set<string> }>();
    const modelMap = new Map<
      string,
      {
        provider: string;
        model: string;
        pricingKey: string;
        totals: UsageTotals;
        sessions: Set<string>;
      }
    >();
    const sessionSet = new Set<string>();
    const conversationMap = new Map<
      string,
      {
        id: string;
        source: "dsh" | "antigravity";
        title: string;
        workspaceName: string | null;
        accountId: string | null;
        totals: UsageTotals;
        lastAt: number;
      }
    >();
    /**
     * Antigravity account identities each conversation ran under, registered BEFORE the
     * provider/account/model/scope filters narrow the rows so the Top Conversations chips
     * can show multi-account attribution. Kept outside `conversationMap`: only records that
     * pass every filter create/update a Top row, so a filtered-out account never leaks its
     * accountId or lastAt into the row.
     */
    const conversationAccounts = new Map<string, Set<string>>();
    let hasSubagents = false;

    const recordConversationUsage = (
      convKey: string,
      meta: {
        id: string;
        source: "dsh" | "antigravity";
        title: string;
        workspaceName: string | null;
        accountId: string | null;
      },
      call: CachedCallRecord,
      callCost: number | null,
    ) => {
      let conv = conversationMap.get(convKey);
      if (!conv) {
        conv = {
          id: meta.id,
          source: meta.source,
          title: meta.title,
          workspaceName: meta.workspaceName,
          accountId: meta.accountId,
          totals: emptyUsageTotals(),
          lastAt: call.at,
        };
        conversationMap.set(convKey, conv);
      } else {
        if (call.at > conv.lastAt) conv.lastAt = call.at;
        if (!conv.accountId && meta.accountId) conv.accountId = meta.accountId;
      }
      accumulateCall(conv.totals, call, callCost);
    };

    const inRange = (at: number): boolean => {
      if (range === "weekly") return at >= weeklyStart && at <= weeklyEnd;
      return range === "today" ? at >= firstStart && at < windowEnd : at >= firstStart && at <= lastEnd;
    };

    if (includeDsh) {
      for (const [sessionKey, entry] of this.entries) {
        const dshTitle = path.basename(sessionKey).replace(/\.v4\.jsonl\.zstd$|\.jsonl$/i, "");
        const sessionPrices = prices.forSession(entry);
        for (const [index, call] of entry.calls.entries()) {
          if (entry.isSubagent && call.at >= dailyStart && call.at <= lastEnd) {
            hasSubagents = true;
          }
          if (!inRange(call.at)) continue;

          const { pricingKey, cost: callCost } = sessionPrices[index] ??=
            priceCallInCurrency(pricerSnapshot, call, displayCurrency, usdToCnyRate);

          // Provider chips: scoped by range + scope, BEFORE provider/model filters so users can switch freely.
          if (!filterAccount && (scope === "all" || (scope === "subagent") === entry.isSubagent)) {
            let prov = providerMap.get(call.provider);
            if (!prov) {
              prov = { totals: emptyUsageTotals(), sessions: new Set() };
              providerMap.set(call.provider, prov);
            }
            accumulateCall(prov.totals, call, callCost);
            prov.sessions.add(sessionKey);
          }

          if (filterAccount) continue;
          if (filterProvider && call.provider !== filterProvider) continue;

          // Main vs subagent split within selected range & provider (before scope/model filter).
          accumulateCall(entry.isSubagent ? breakdown.subagent : breakdown.main, call, callCost);

          if (scope === "main" && entry.isSubagent) continue;
          if (scope === "subagent" && !entry.isSubagent) continue;

          // Model table: scoped by range + provider + scope, BEFORE model filter so clicking a row cross-filters cleanly.
          const modelKey = `${call.provider}/${call.model}`;
          let modelEntry = modelMap.get(modelKey);
          if (!modelEntry) {
            modelEntry = {
              provider: call.provider,
              model: call.model,
              pricingKey,
              totals: emptyUsageTotals(),
              sessions: new Set(),
            };
            modelMap.set(modelKey, modelEntry);
          }
          accumulateCall(modelEntry.totals, call, callCost);
          modelEntry.sessions.add(sessionKey);

          if (filterModel && !matchesModelFilter(call.provider, call.model, filterModel)) continue;

          const binIdx = findBinIndex(windows, call.at);
          if (binIdx >= 0) {
            accumulateCall(bins[binIdx]!, call, callCost);
          } else if (call.at >= windows[windows.length - 1]!.start) {
            accumulateCall(bins[bins.length - 1]!, call, callCost);
          }

          accumulateCall(totals, call, callCost);
          sessionSet.add(sessionKey);
          recordConversationUsage(
            `dsh:${sessionKey}`,
            { id: dshTitle, source: "dsh", title: dshTitle, workspaceName: null, accountId: null },
            call,
            callCost,
          );
        }
      }
    }

    if (includeAntigravity) {
      prices.antigravity.length = agRecords.length;
      for (const [index, record] of agRecords.entries()) {
        if (record.isSubagent && record.at >= dailyStart && record.at <= lastEnd) {
          hasSubagents = true;
        }
        if (!inRange(record.at)) continue;

        const call = antigravityRecordToCall(record);
        const { pricingKey, cost: callCost } = prices.forAntigravity(index, record, call);
        const sessionKey = `ag:${record.conversationId}`;
        const effectiveAccountId = record.accountId ?? UNATTRIBUTED_ACCOUNT_ID;

        // Register multi-account attribution BEFORE the provider/account/model/scope
        // filters narrow the rows so the Top Conversations chips still show every identity
        // the conversation ran under. The Top row itself is only created/updated by records
        // that pass every filter (see `recordConversationUsage`).
        let convAccounts = conversationAccounts.get(sessionKey);
        if (!convAccounts) {
          convAccounts = new Set<string>();
          conversationAccounts.set(sessionKey, convAccounts);
        }
        convAccounts.add(effectiveAccountId);

        // Account chips & breakdown: scoped by range + scope, BEFORE account/model filters so users can switch freely.
        if (
          (!filterProvider || filterProvider === ANTIGRAVITY_PROVIDER) &&
          (scope === "all" || (scope === "subagent") === record.isSubagent)
        ) {
          let acct = accountMap.get(effectiveAccountId);
          if (!acct) {
            acct = { totals: emptyUsageTotals(), sessions: new Set() };
            accountMap.set(effectiveAccountId, acct);
          }
          accumulateCall(acct.totals, call, callCost);
          acct.sessions.add(sessionKey);
        }

        if (filterProvider && filterProvider !== ANTIGRAVITY_PROVIDER) continue;
        if (filterAccount && effectiveAccountId !== filterAccount) continue;

        accumulateCall(record.isSubagent ? breakdown.subagent : breakdown.main, call, callCost);

        if (scope === "main" && record.isSubagent) continue;
        if (scope === "subagent" && !record.isSubagent) continue;

        const modelKey = `${ANTIGRAVITY_PRICE_ROW_PREFIX}${pricingKey}`;
        let modelEntry = modelMap.get(modelKey);
        if (!modelEntry) {
          modelEntry = {
            provider: ANTIGRAVITY_PROVIDER,
            model: call.model,
            pricingKey,
            totals: emptyUsageTotals(),
            sessions: new Set(),
          };
          modelMap.set(modelKey, modelEntry);
        } else if (call.model < modelEntry.model) {
          modelEntry.model = call.model;
        }
        accumulateCall(modelEntry.totals, call, callCost);
        modelEntry.sessions.add(sessionKey);

        if (filterModel && !matchesAntigravityFilter(filterModel, record, call.model, pricingKey)) continue;

        const binIdx = findBinIndex(windows, call.at);
        if (binIdx >= 0) {
          accumulateCall(bins[binIdx]!, call, callCost);
        } else if (call.at >= windows[windows.length - 1]!.start) {
          accumulateCall(bins[bins.length - 1]!, call, callCost);
        }

        accumulateCall(totals, call, callCost);
        sessionSet.add(sessionKey);
        recordConversationUsage(
          sessionKey,
          {
            id: record.conversationId,
            source: "antigravity",
            title: record.title?.trim() || record.workspaceName?.trim() || record.conversationId.slice(0, 8),
            workspaceName: record.workspaceName ?? null,
            accountId: record.accountId,
          },
          call,
          callCost,
        );
      }
    }

    const sparklines: UsageSparklines = {
      tokens: [],
      cost: [],
      requests: [],
      tps: [],
      cacheHitRate: [],
      firstTokenSec: [],
    };
    for (const bin of bins) {
      const derived = deriveUsageMetrics(bin);
      sparklines.tokens.push(derived.totalTokens);
      sparklines.cost.push(derived.cost);
      sparklines.requests.push(bin.requests);
      sparklines.tps.push(derived.tps);
      sparklines.cacheHitRate.push(derived.cacheHitRate);
      sparklines.firstTokenSec.push(derived.firstTokenSec);
    }

    let modelTableTotalTokens = 0;
    for (const item of modelMap.values()) {
      modelTableTotalTokens += item.totals.totalTokens;
    }

    const models: UsageModelRow[] = [...modelMap.entries()]
      .map(([id, item]) => {
        const derived = deriveUsageMetrics(item.totals);
        const priced: UsageModelPricedState =
          item.totals.pricedRequests === 0
            ? "none"
            : item.totals.pricedRequests >= item.totals.requests
              ? "full"
              : "partial";
        return {
          id,
          provider: item.provider,
          model: item.model,
          label: item.model,
          pricingKey: item.pricingKey,
          sessions: item.sessions.size,
          share: modelTableTotalTokens > 0 ? item.totals.totalTokens / modelTableTotalTokens : 0,
          priced,
          tps: derived.tps,
          cacheHitRate: derived.cacheHitRate,
          firstTokenSec: derived.firstTokenSec,
          ...item.totals,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.id.localeCompare(b.id));

    const providers: UsageProviderRow[] = [...providerMap.entries()]
      .map(([provider, item]) => ({
        provider,
        sessions: item.sessions.size,
        ...item.totals,
      }))
      .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider));

    const accounts: UsageAccountRow[] = [...accountMap.entries()]
      .map(([id, item]) => ({
        id,
        label: id === UNATTRIBUTED_ACCOUNT_ID ? UNATTRIBUTED_ACCOUNT_ID : (accountLabels[id] ?? id),
        sessions: item.sessions.size,
        ...item.totals,
      }))
      .sort((a, b) => {
        if (a.id === UNATTRIBUTED_ACCOUNT_ID && b.id !== UNATTRIBUTED_ACCOUNT_ID) return 1;
        if (b.id === UNATTRIBUTED_ACCOUNT_ID && a.id !== UNATTRIBUTED_ACCOUNT_ID) return -1;
        return b.totalTokens - a.totalTokens || b.requests - a.requests || a.label.localeCompare(b.label);
      });

    const topConversations: UsageTopConversation[] = [...conversationMap.entries()]
      .map(([convKey, conv]) => {
        const convAccounts = conversationAccounts.get(convKey);
        return {
          id: conv.id,
          source: conv.source,
          title: conv.title,
          workspaceName: conv.workspaceName,
          accountId: conv.accountId,
          accountLabel: conv.accountId ? (accountLabels[conv.accountId] ?? conv.accountId) : null,
          accounts: convAccounts && convAccounts.size > 0 ? [...convAccounts].sort() : undefined,
          lastAt: new Date(conv.lastAt).toISOString(),
          ...conv.totals,
        };
      })
      .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.totalTokens - a.totalTokens || b.requests - a.requests)
      .slice(0, 10);

    return {
      range,
      scope,
      source: effectiveSource,
      availableSources,
      binMs,
      bins,
      sparklines,
      totals,
      breakdown,
      hasSubagents: hasSubagents || breakdown.subagent.requests > 0,
      providers,
      accounts,
      models,
      topConversations,
      sessions: sessionSet.size,
      displayCurrency,
      usdToCnyRate,
      hasCustomPricing: pricerSnapshot.hasCustomPricing,
      indexing: includeDsh ? this.getIndexingStatus() : { active: false, done: 0, total: 0 },
      // The weekly quota window is only meaningful for the rolling `range: "weekly"` axis.
      ...(isWeekly ? { weeklyWindow: agWeekly ?? null } : {}),
      ...(isWeekly && agWeeklyEstimates.length > 0 ? { weeklyEstimates: agWeeklyEstimates } : {}),
      // Only advertise the active identity when the adapter can observe one.
      ...(includeAntigravity && this.antigravityStats?.activeAccountEmail ? { activeAccountEmail: agActiveEmail } : {}),
      generatedAt: new Date(now).toISOString(),
    };
  }

  /** Compute 53-week (371-day) daily rollup (`dsh.usage.daily`). */
  async daily(input: UsageDailyInput = {}, options?: UsageQueryOptions): Promise<UsageDaily> {
    const effectiveSource = this.resolveEffectiveSource(input.source);
    const availableSources = this.availableSources();
    const includeDsh = effectiveSource === "dsh" || effectiveSource === "all";
    const includeAntigravity =
      (effectiveSource === "antigravity" || effectiveSource === "all") &&
      this.antigravityStats !== null;

    const [, agRecords, pricerSnapshot] = await Promise.all([
      includeDsh ? this.prepareSnapshot(options) : Promise.resolve(),
      includeAntigravity
        ? effectiveSource === "all"
          ? this.loadAntigravityRecords().catch((error: unknown) => {
              console.warn(
                `dsh-paseo: failed to load Antigravity usage records for unified daily rollup: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              return [] as readonly AntigravityUsageRecord[];
            })
          : this.loadAntigravityRecords()
        : Promise.resolve([] as readonly AntigravityUsageRecord[]),
      this.pricingSnapshot(),
    ]);

    const displayCurrency: UsageCurrency = input.currency ?? pricerSnapshot.displayCurrency;
    const usdToCnyRate =
      Number.isFinite(pricerSnapshot.usdToCnyRate) && pricerSnapshot.usdToCnyRate > 0
        ? pricerSnapshot.usdToCnyRate
        : DEFAULT_USD_TO_CNY_RATE;

    const scope: UsageScope = input.scope ?? "all";
    const filterProvider = input.provider;
    const filterAccount = input.account;
    const filterModel = input.model;
    const now = this.now();
    const prices = this.callPrices(pricerSnapshot, displayCurrency, usdToCnyRate, now);
    const anchor = new Date(now);
    const firstStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - (DAILY_HISTORY_DAYS - 1),
    ).getTime();
    const tomorrowStart = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1).getTime();
    const lastEnd = Math.max(tomorrowStart, now + 60_000);

    const dayMap = new Map<string, UsageTotals>();
    let hasSubagents = false;

    if (includeDsh) {
      for (const entry of this.entries.values()) {
        const sessionPrices = prices.forSession(entry);
        for (const [index, call] of entry.calls.entries()) {
          if (call.at < firstStart || call.at > lastEnd) continue;
          if (entry.isSubagent) hasSubagents = true;
          if (filterAccount) continue;
          if (filterProvider && call.provider !== filterProvider) continue;
          if (scope === "main" && entry.isSubagent) continue;
          if (scope === "subagent" && !entry.isSubagent) continue;
          if (filterModel && !matchesModelFilter(call.provider, call.model, filterModel)) continue;

          const { cost: callCost } = sessionPrices[index] ??=
            priceCallInCurrency(pricerSnapshot, call, displayCurrency, usdToCnyRate);

          const key = localDayKey(Math.min(call.at, tomorrowStart - 1));
          let totals = dayMap.get(key);
          if (!totals) {
            totals = emptyUsageTotals();
            dayMap.set(key, totals);
          }
          accumulateCall(totals, call, callCost);
        }
      }
    }

    if (includeAntigravity) {
      prices.antigravity.length = agRecords.length;
      for (const [index, record] of agRecords.entries()) {
        if (!Number.isFinite(record.at) || record.at < firstStart || record.at > lastEnd) continue;
        if (record.isSubagent) hasSubagents = true;
        if (filterProvider && filterProvider !== ANTIGRAVITY_PROVIDER) continue;
        const effectiveAccountId = record.accountId ?? UNATTRIBUTED_ACCOUNT_ID;
        if (filterAccount && effectiveAccountId !== filterAccount) continue;
        if (scope === "main" && record.isSubagent) continue;
        if (scope === "subagent" && !record.isSubagent) continue;

        const call = antigravityRecordToCall(record);
        const { pricingKey, cost: callCost } = prices.forAntigravity(index, record, call);
        if (filterModel && !matchesAntigravityFilter(filterModel, record, call.model, pricingKey)) continue;

        const key = localDayKey(Math.min(call.at, tomorrowStart - 1));
        let totals = dayMap.get(key);
        if (!totals) {
          totals = emptyUsageTotals();
          dayMap.set(key, totals);
        }
        accumulateCall(totals, call, callCost);
      }
    }

    const days: UsageDay[] = [...dayMap.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([date, totals]) => ({ date, ...totals }));

    const today = localDayKey(now);
    const todayNum = dayNumberFromKey(today);
    const tokensByDayNum = new Map<number, number>();

    let totalTokens = 0;
    let totalRequests = 0;
    let totalCostSum = 0;
    let pricedRequests = 0;
    let activeDays = 0;
    let maxDay: UsageDailyMaxDay | null = null;

    for (const day of days) {
      totalTokens += day.totalTokens;
      totalRequests += day.requests;
      totalCostSum += day.cost;
      pricedRequests += day.pricedRequests;
      if (day.totalTokens > 0) {
        activeDays += 1;
        tokensByDayNum.set(dayNumberFromKey(day.date), day.totalTokens);
        if (!maxDay || day.totalTokens > maxDay.tokens) {
          maxDay = {
            date: day.date,
            tokens: day.totalTokens,
            requests: day.requests,
            cost: day.pricedRequests > 0 ? day.cost : null,
          };
        }
      }
    }

    // Active streak continues while today has no calls yet (starts at yesterday if today is 0).
    let streak = 0;
    const streakStart = (tokensByDayNum.get(todayNum) ?? 0) > 0 ? todayNum : todayNum - 1;
    for (let cursor = streakStart; (tokensByDayNum.get(cursor) ?? 0) > 0; cursor -= 1) {
      streak += 1;
    }

    return {
      today,
      source: effectiveSource,
      availableSources,
      days,
      summary: {
        totalTokens,
        totalRequests,
        totalCost: pricedRequests > 0 ? totalCostSum : null,
        pricedRequests,
        activeDays,
        maxDay,
        activeDailyAvgTokens: activeDays > 0 ? totalTokens / activeDays : 0,
        streak,
      },
      hasSubagents,
      displayCurrency,
      usdToCnyRate,
      indexing: includeDsh ? this.getIndexingStatus() : { active: false, done: 0, total: 0 },
      generatedAt: new Date(now).toISOString(),
    };
  }
}

export interface RegisterUsageStatsRpcOptions {
  /** Schedule delayed background prewarm on registration (default true). */
  startPrewarm?: boolean;
  /** Override prewarm delay in ms (defaults to engine.prewarmDelayMs). */
  prewarmDelayMs?: number;
  /** Optional callback invoked on every RPC call (e.g. to capture Paseo API handle). */
  onContext?: (context: PluginHandlerContext) => void;
}

/**
 * Wire `dsh.usage.stats` and `dsh.usage.daily` RPC handlers onto a Paseo plugin
 * server context and start the delayed background prewarm.
 */
export function registerUsageStatsRpc(
  server: PluginServerContext,
  engine: UsageStatsEngine,
  options: RegisterUsageStatsRpcOptions = {},
): () => void {
  server.handle(usageStatsRpc, async (input, context) => {
    options.onContext?.(context);
    return engine.stats(input, { waitMs: engine.rpcWaitMs });
  });
  server.handle(usageDailyRpc, async (input, context) => {
    options.onContext?.(context);
    return engine.daily(input, { waitMs: engine.rpcWaitMs });
  });

  if (options.startPrewarm !== false) {
    engine.startBackgroundPrewarm(options.prewarmDelayMs);
  }

  return () => engine.dispose();
}
