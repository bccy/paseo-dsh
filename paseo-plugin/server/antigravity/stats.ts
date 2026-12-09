import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SYSTEM_ACCOUNT_ID,
  UNATTRIBUTED_ACCOUNT_ID,
  type WeeklyPoolEstimate,
  type WeeklyWindow,
} from "../../shared/antigravity/contracts";
import { resolvePricingKey } from "../../shared/antigravity/pricing-defaults";
import { DAILY_HISTORY_DAYS } from "../../shared/usage";
import {
  CALENDAR_BIN_RANGES as RANGES,
  buildCalendarBins,
  findBinIndex,
  localDayKey as dayKey,
} from "../stats-bins";
import { REAL_CLI_DIR, SHARED_CLI_DIRS, dataDir } from "./paths";
import type { AccountHistory } from "./accountHistory";
import { normalizeEmail } from "./activeEmail";
import { decode, int, message, seconds, text } from "./protobuf";
import { readTranscriptHead } from "./transcriptHead";
import { estimateWeeklyPools, resolveWeeklyQuotaWindow, type EstimateCallInput } from "./weeklyQuota";

export { buildCalendarBins };

/** Tolerance for clock skew between Paseo's turn.before timestamp and agy's step start timestamp. */
const TURN_START_SKEW_MS = 2_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Concurrent callers share one scan; repeat reads within this window reuse the snapshot. */
const COLLECT_CACHE_TTL_MS = 5_000;
const STAT_CONCURRENCY = 16;
const MAX_CACHED_FILES = 5_000;
const MAX_ATTRIBUTION_CONVERSATIONS = 10_000;
const MAX_ATTRIBUTION_SPANS = 500;
/** IANA timezone of the daemon that generated the calendar bins (v0.4.0 stats payload contract). */
const DAEMON_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/**
 * Aggregates model calls from agy's conversation databases. Each generation record
 * (`gen_metadata`) carries usage (1.4: 2 input, 3 output, 5 cache reads, 7 response id),
 * time to first token (1.11) and streaming time (1.12) as Durations, the model id (1.19),
 * and the display label (1.21). The step that issued the call (`steps.metadata`,
 * 9.7 = response id) carries its start time (1).
 */

interface Generation {
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  input: number;
  cached: number;
  output: number;
  firstToken: number;
  generation: number;
}

/**
 * Internal per-request record. Account attribution is deliberately *not* stored here: it is
 * resolved dynamically on read so a later `recordConversationAccount` call (e.g. a mid-conversation
 * account switch or a delayed hook dispatch) also re-attributes already scanned generations.
 */
interface CallRecord extends Generation {
  at: number;
  conversationId: string;
  isSubagent: boolean;
  /** Earliest step timestamp of a subagent/worker, used when an async child finishes after the parent's turn. */
  subagentSpawnAt?: number;
  title?: string | null;
  workspaceName?: string | null;
}

interface CollectedSnapshot {
  records: CallRecord[];
  parentById: Map<string, string>;
}

export interface AntigravityCallRecord {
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

export type AntigravityPricerCallback = (
  modelId: string,
  input: number,
  cached: number,
  output: number,
) => { cost: number; priced: boolean } | null;

export type AntigravityRange = "today" | "24h" | "7d" | "30d";
export type AntigravityScope = "all" | "main" | "subagent";

export interface AntigravityUsageTotals {
  requests: number;
  input: number;
  cached: number;
  output: number;
  generationSeconds: number;
  firstTokenSeconds: number;
  cost: number;
  pricedRequests: number;
}

export interface AntigravityUsageBin extends AntigravityUsageTotals {
  start: number;
  end: number;
  /** Local calendar day (`YYYY-MM-DD`) the bin starts on; mirrors the v0.4.0 usage bin contract. */
  dayKey?: string;
}

export interface AntigravityUsageModelRow extends AntigravityUsageTotals {
  label: string;
  pricingKey: string;
}

export interface AntigravityUsageAccountRow extends AntigravityUsageTotals {
  accountId: string;
  label: string;
  conversations: number;
}

export interface AntigravityUsageSummary {
  range: AntigravityRange;
  binMs: number;
  /** IANA timezone of the daemon that generated the calendar bins. */
  timeZone?: string;
  bins: AntigravityUsageBin[];
  totals: AntigravityUsageTotals;
  breakdown: {
    main: AntigravityUsageTotals;
    subagent: AntigravityUsageTotals;
  };
  models: AntigravityUsageModelRow[];
  accounts: AntigravityUsageAccountRow[];
  conversations: number;
  /** True when a custom price override is configured for Antigravity requests (owned by the unified pricing layer). */
  hasCustomPricing: boolean;
  generatedAt: string;
}

export interface AntigravityUsageDay extends AntigravityUsageTotals {
  date: string;
}

export interface AntigravityUsageDaily {
  today: string;
  days: AntigravityUsageDay[];
  generatedAt: string;
}

export interface AntigravitySummaryFilter {
  range: AntigravityRange;
  scope?: AntigravityScope;
  accountId?: string;
  model?: string;
  /** Set by the caller when custom price overrides are active (unified billing owns the answer). */
  hasCustomPricing?: boolean;
}

export interface AntigravityDailyFilter {
  scope?: AntigravityScope;
  accountId?: string;
  model?: string;
}

export interface UsageStatsReaderOptions {
  /** Override `~/.gemini/antigravity-cli` (primarily for tests). */
  cliDir?: string;
  /** Override `conversation-accounts.json` path (primarily for tests). */
  attributionPath?: string;
  /** Live lookup for all known Antigravity account labels (from AccountService). */
  getAccountLabels?: () => Record<string, string>;
  /**
   * Persisted email/slot/quota timeline. Only injected by the real integration: tests that do not
   * pass one keep the legacy profileId-only attribution and never read or write the user's data dir.
   */
  accountHistory?: AccountHistory;
  /** Live Google email of the signed-in system account at `at` (from AccountService). */
  getActiveEmail?: (at: number) => string | null;
  /** Quota identity for the current default account when the system is signed out. */
  getAccountQuota?: (at: number) => { activeEmail: string | null; quotaEmail: string | null };
  /**
   * Awaited before every public usage read (identity sync such as `service.syncUsageIdentity`), so
   * an external Google account switch is observed even when no agent turn happened in between.
   * Failures are swallowed: identity sampling must never break a usage read.
   */
  beforeRead?: () => Promise<void>;
  /** Injectable wall clock for tests (defaults to `Date.now`). */
  now?: () => number;
}

interface StepTimestampCache {
  /** Highest `steps.idx` seen; incremental reads resume after this row. */
  lastStepIdx: number;
  /** Row count at the last read, so truncation/rewrites force a full rebuild. */
  stepCount: number;
  /** response id -> step start timestamp (ms). */
  started: Map<string, number>;
}

interface FileCache {
  ino: number;
  size: number;
  conversationId: string;
  signature: string;
  lastGenIndex: number;
  generations: Generation[];
  steps: StepTimestampCache;
  fallback: number;
}

type SqliteModule = typeof import("node:sqlite");
let sqlite: Promise<SqliteModule | null> | null = null;

function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import("node:sqlite").catch(() => null);
  return sqlite;
}

const WAL_SNAPSHOT_RETRY_DELAYS_MS = [5, 15, 30, 60] as const;

export class WalSnapshotBusyError extends Error {
  constructor(message = "Conversation changed during WAL snapshot") {
    super(message);
    this.name = "WalSnapshotBusyError";
  }
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT");
}

function sameFileStat(a: fsSync.Stats, b: fsSync.Stats): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** An immutable main file never creates sidecars. Replay an outstanding WAL only in a private copy. */
export async function openUsageDatabase(module: SqliteModule, file: string) {
  const wal = file + "-wal";
  for (let attempt = 0; attempt <= WAL_SNAPSHOT_RETRY_DELAYS_MS.length; attempt += 1) {
    const walStat = fsSync.statSync(wal, { throwIfNoEntry: false });
    if (!walStat || walStat.size === 0) {
      const uri = pathToFileURL(file);
      uri.search = "mode=ro&immutable=1";
      const db = new module.DatabaseSync(uri.href, { readOnly: true });
      return { db, close: () => db.close() };
    }
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
    let keepDir = false;
    let snapshotBusy = false;
    try {
      const copy = path.join(dir, "usage.db");
      const before = fsSync.statSync(file);
      fsSync.copyFileSync(file, copy, fsSync.constants.COPYFILE_FICLONE);
      try {
        fsSync.copyFileSync(wal, copy + "-wal", fsSync.constants.COPYFILE_FICLONE);
      } catch (error) {
        if (isEnoent(error)) {
          snapshotBusy = true;
        } else {
          throw error;
        }
      }
      if (!snapshotBusy) {
        const after = fsSync.statSync(file);
        const afterWal = fsSync.statSync(wal, { throwIfNoEntry: false });
        if (!afterWal || !sameFileStat(before, after) || !sameFileStat(walStat, afterWal)) {
          snapshotBusy = true;
        } else {
          const db = new module.DatabaseSync(copy, { readOnly: true });
          keepDir = true;
          return {
            db,
            close: () => {
              try {
                db.close();
              } finally {
                fsSync.rmSync(dir, { recursive: true, force: true });
              }
            },
          };
        }
      }
    } finally {
      if (!keepDir) fsSync.rmSync(dir, { recursive: true, force: true });
    }
    const delayMs = WAL_SNAPSHOT_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
  throw new WalSnapshotBusyError();
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Incrementally reads `steps.metadata` timestamps by primary key `idx`, avoiding full-table
 * protobuf decodes on large (up to 49 MB) conversation DBs. Falls back to a full scan whenever
 * rows were truncated or deleted (`maxIdx < lastStepIdx` or `stepCount < previous.stepCount`),
 * and always re-checks the last 2 trailing steps in case an in-progress step updated in place.
 */
function readStepTimestampsIncremental(
  db: InstanceType<SqliteModule["DatabaseSync"]>,
  previous?: StepTimestampCache,
): { cache: StepTimestampCache; rebuilt: boolean; changedIds: Set<string> } {
  const changedIds = new Set<string>();
  try {
    const summary = db
      .prepare("SELECT COUNT(*) AS count, MAX(idx) AS maxIdx FROM steps")
      .get() as { count?: number | null; maxIdx?: number | null } | undefined;
    const stepCount = typeof summary?.count === "number" ? summary.count : 0;
    const maxIdx = typeof summary?.maxIdx === "number" ? summary.maxIdx : -1;

    const canIncrement =
      Boolean(previous) && maxIdx >= previous!.lastStepIdx && stepCount >= previous!.stepCount;

    if (canIncrement && previous) {
      const started = previous.started;
      const fromIdx = Math.max(-1, previous.lastStepIdx - 2);
      const rows = db
        .prepare("SELECT idx, metadata FROM steps WHERE idx > ? AND metadata IS NOT NULL ORDER BY idx")
        .all(fromIdx) as Array<{ idx: number; metadata: Uint8Array | null }>;
      let lastStepIdx = previous.lastStepIdx;
      for (const step of rows) {
        if (step.idx > lastStepIdx) lastStepIdx = step.idx;
        if (!step.metadata) continue;
        const meta = decode(new Uint8Array(step.metadata));
        const id = text(message(meta, [9]), 7);
        const at = seconds(message(meta, [1]));
        if (id && at > 0) {
          const ts = at * 1000;
          if (started.get(id) !== ts) {
            started.set(id, ts);
            changedIds.add(id);
          }
        }
      }
      return {
        cache: { lastStepIdx: Math.max(lastStepIdx, maxIdx), stepCount, started },
        rebuilt: false,
        changedIds,
      };
    }

    const started = new Map<string, number>();
    let lastStepIdx = -1;
    const rows = db
      .prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx")
      .all() as Array<{ idx: number; metadata: Uint8Array | null }>;
    for (const step of rows) {
      if (step.idx > lastStepIdx) lastStepIdx = step.idx;
      if (!step.metadata) continue;
      const meta = decode(new Uint8Array(step.metadata));
      const id = text(message(meta, [9]), 7);
      const at = seconds(message(meta, [1]));
      if (id && at > 0) started.set(id, at * 1000);
    }
    return {
      cache: { lastStepIdx: Math.max(lastStepIdx, maxIdx), stepCount, started },
      rebuilt: true,
      changedIds,
    };
  } catch (error) {
    if (error instanceof Error && /no such table: steps/i.test(error.message)) {
      return { cache: { lastStepIdx: -1, stepCount: 0, started: new Map() }, rebuilt: false, changedIds };
    }
    throw error;
  }
}

export interface ConversationMeta {
  title: string | null;
  workspaceName: string | null;
  parentId: string | null;
}

interface SummariesCache {
  signature: string;
  fullLoaded: boolean;
  entries: Map<string, ConversationMeta>;
}

let summariesCache: SummariesCache | null = null;
let summariesBackoffUntil = 0;

function parseWorkspaceName(rawUris: string): string | null {
  try {
    const parsed: unknown = JSON.parse(rawUris);
    const first = Array.isArray(parsed)
      ? parsed.find((item): item is string => typeof item === "string" && item.length > 0)
      : null;
    if (!first) return null;
    const decoded = decodeURIComponent(first.replace(/^file:\/\//i, "")).replace(/\/+$/, "");
    const base = path.basename(decoded);
    return base || null;
  } catch {
    return null;
  }
}

/**
 * Reads conversation titles, workspace names, and parent ids from agy's `conversation_summaries.db`.
 */
export async function readConversationMeta(
  ids?: Iterable<string>,
  cliDir = REAL_CLI_DIR,
): Promise<ReadonlyMap<string, ConversationMeta>> {
  const requested = ids ? [...new Set(ids)].filter(Boolean) : null;
  if (requested && requested.length === 0) return new Map();

  const file = path.join(cliDir, "conversation_summaries.db");
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return new Map();
  const wal = await fs.stat(`${file}-wal`).catch(() => null);
  const signature = `${file}:${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;

  const sameSignature = Boolean(summariesCache && summariesCache.signature === signature);
  if (sameSignature && summariesCache) {
    if (!requested && summariesCache.fullLoaded) return summariesCache.entries;
    if (requested && requested.every((id) => summariesCache!.entries.has(id))) {
      return summariesCache.entries;
    }
  }

  // Keep previously cached titles intact while backing off after a SQLITE_BUSY/read error.
  if (Date.now() < summariesBackoffUntil) {
    return summariesCache?.entries ?? new Map();
  }

  const module = await loadSqlite();
  if (!module) return summariesCache?.entries ?? new Map();
  let opened: { db: InstanceType<SqliteModule["DatabaseSync"]>; close: () => void } | null = null;
  try {
    opened = await openUsageDatabase(module, file);
    const db = opened.db;
    const colRows = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
    const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
    if (!cols.has("conversation_id")) return summariesCache?.entries ?? new Map();

    const targetCache: SummariesCache =
      sameSignature && summariesCache
        ? summariesCache
        : { signature, fullLoaded: false, entries: new Map() };

    const selectCols = ["conversation_id"];
    if (cols.has("title")) selectCols.push("title");
    if (cols.has("workspace_uris")) selectCols.push("workspace_uris");
    if (cols.has("parent_conversation_id")) selectCols.push("parent_conversation_id");

    const rows: Array<{
      conversation_id?: unknown;
      title?: unknown;
      workspace_uris?: unknown;
      parent_conversation_id?: unknown;
    }> = [];

    if (requested) {
      const missing = requested.filter((id) => !targetCache.entries.has(id));
      for (let i = 0; i < missing.length; i += 200) {
        const batch = missing.slice(i, i + 200);
        const placeholders = batch.map(() => "?").join(", ");
        const found = db
          .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...batch) as typeof rows;
        rows.push(...found);
        for (const id of batch) {
          if (!targetCache.entries.has(id)) {
            targetCache.entries.set(id, { title: null, workspaceName: null, parentId: null });
          }
        }
      }
    } else {
      const allRows = db.prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`).all() as typeof rows;
      rows.push(...allRows);
      targetCache.fullLoaded = true;
    }

    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
      const workspaceName = typeof row.workspace_uris === "string" ? parseWorkspaceName(row.workspace_uris) : null;
      const parentId =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : null;
      targetCache.entries.set(row.conversation_id, { title, workspaceName, parentId });
    }
    summariesCache = targetCache;
    return targetCache.entries;
  } catch {
    summariesBackoffUntil = Date.now() + 10_000;
    return summariesCache?.entries ?? new Map();
  } finally {
    try {
      opened?.close();
    } catch {
      // Already closed.
    }
  }
}

function parseGeneration(data: Uint8Array): Generation | null {
  const root = decode(data);
  const request = message(root, [1]);
  const usage = message(request, [4]);
  if (!usage) return null;
  const input = int(usage, 2);
  const output = int(usage, 3);
  const cached = int(usage, 5);
  if (input + output + cached === 0) return null;
  const modelId = text(request, 19)?.trim() || text(message(root, [3]), 28)?.trim() || null;
  const rawLabel =
    text(request, 21) ?? text(message(root, [3]), 28) ?? text(request, 19) ?? "Unknown model";
  const label = rawLabel.trim() || "Unknown model";
  return {
    responseId: text(usage, 7),
    modelId,
    label,
    pricingKey: resolvePricingKey(modelId, label),
    input,
    cached,
    output,
    firstToken: seconds(message(request, [11])),
    generation: seconds(message(request, [12])),
  };
}

function emptyTotals(): AntigravityUsageTotals {
  return {
    requests: 0,
    input: 0,
    cached: 0,
    output: 0,
    generationSeconds: 0,
    firstTokenSeconds: 0,
    cost: 0,
    pricedRequests: 0,
  };
}

function add(
  totals: AntigravityUsageTotals,
  record: { input: number; cached: number; output: number; generation: number; firstToken: number },
  priced: { cost: number; priced: boolean } | null,
): void {
  totals.requests += 1;
  totals.input += record.input;
  totals.cached += record.cached;
  totals.output += record.output;
  totals.generationSeconds += record.generation;
  totals.firstTokenSeconds += record.firstToken;
  // Unpriced requests still count as requests/tokens but never contribute a made-up `0` cost.
  if (priced?.priced) {
    totals.cost += priced.cost;
    totals.pricedRequests += 1;
  }
}

interface AccountSpan {
  accountId: string;
  since: number;
  /** Google email identity observed for the account at `since`, when known. */
  email?: string;
}

interface LineageCacheEntry {
  ino: number;
  size: number;
  mtimeMs: number;
  complete: boolean;
  isSubagent: boolean;
  parentId: string | null;
}

export class UsageStatsReader {
  private readonly cliDir: string;
  private readonly attributionPathOverride: string | null;
  private readonly getAccountLabels?: () => Record<string, string>;
  /** Null unless the integration injects one: tests must never touch the real user data dir. */
  private readonly history: AccountHistory | null;
  private readonly getActiveEmail?: (at: number) => string | null;
  private readonly getAccountQuota?: (at: number) => { activeEmail: string | null; quotaEmail: string | null };
  /** Awaited at the start of every public read; failures are swallowed (see the option's docs). */
  private readonly beforeRead?: () => Promise<void>;
  private readonly now: () => number;

  private readonly files = new Map<string, FileCache>();
  private readonly subagentFlags = new Map<string, LineageCacheEntry>();
  private readonly swarmMemberCache = new Map<string, { mtimeMs: number; size: number; members: string[] }>();
  /** Span-based per-conversation account attribution with reorder watermark. */
  private readonly conversationAccounts = new Map<string, { spans: AccountSpan[]; watermark: number }>();
  /** Preserves display labels for accounts that were later removed so historical stats avoid raw IDs. */
  private readonly rememberedAccountLabels = new Map<string, string>();
  private running: Promise<CollectedSnapshot> | null = null;
  private cachedSnapshot: { at: number; snapshot: CollectedSnapshot } | null = null;
  private loadedAttribution = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private saveSeq = 0;
  private writing: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options?: UsageStatsReaderOptions) {
    this.cliDir = options?.cliDir ?? REAL_CLI_DIR;
    this.attributionPathOverride = options?.attributionPath ?? null;
    this.getAccountLabels = options?.getAccountLabels;
    this.history = options?.accountHistory ?? null;
    this.getActiveEmail = options?.getActiveEmail;
    this.getAccountQuota = options?.getAccountQuota;
    this.beforeRead = options?.beforeRead;
    this.now = options?.now ?? Date.now;
  }

  private attributionFile(): string {
    return this.attributionPathOverride ?? path.join(dataDir(), "conversation-accounts.json");
  }

  private loadAttribution(): void {
    if (this.loadedAttribution) return;
    this.loadedAttribution = true;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.attributionFile(), "utf8")) as Record<string, unknown>;
      if (raw && typeof raw.__labels === "object" && raw.__labels && !Array.isArray(raw.__labels)) {
        for (const [accId, label] of Object.entries(raw.__labels as Record<string, unknown>)) {
          if (accId && typeof label === "string" && label.trim()) this.rememberedAccountLabels.set(accId, label.trim());
        }
      }
      for (const [conversationId, value] of Object.entries(raw)) {
        if (conversationId === "__labels") continue;
        if (typeof value === "string" && value) {
          this.conversationAccounts.set(conversationId, { spans: [{ accountId: value, since: 0 }], watermark: -1 });
        } else {
          const history = value as { spans?: unknown; watermark?: unknown } | null;
          const entries = Array.isArray(value) ? value : history?.spans;
          if (!Array.isArray(entries)) continue;
          const watermark = history?.watermark;
          const spans = entries.filter(
            (span): span is AccountSpan =>
              Boolean(span) &&
              typeof span === "object" &&
              typeof (span as AccountSpan).accountId === "string" &&
              ((span as AccountSpan).accountId !== "" || (span as AccountSpan).since === 0) &&
              Number.isFinite((span as AccountSpan).since),
          );
          if (spans.length) {
            spans.sort((a, b) => a.since - b.since);
            this.conversationAccounts.set(conversationId, {
              spans,
              watermark: typeof watermark === "number" && Number.isFinite(watermark) ? watermark : -1,
            });
          }
        }
      }
      // Replay the persisted span emails into the account timeline so slot queries and quota
      // windows agree with what the conversations already attributed.
      for (const { spans } of this.conversationAccounts.values()) this.history?.includeSpans(spans);
    } catch {
      // No attribution file yet.
    }
  }

  /** Span active for `conversationId` at `at`; falls back to the first span during hook-delivery skew. */
  private spanAt(conversationId: string, at: number): AccountSpan | null {
    const spans = this.conversationAccounts.get(conversationId)?.spans;
    if (!spans || spans.length === 0) return null;
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid]!.since <= at) lo = mid + 1;
      else hi = mid;
    }
    if (lo) return spans[lo - 1]!;
    const first = spans[0]!;
    if (first.accountId && first.since - TURN_START_SKEW_MS <= at && !normalizeEmail(first.accountId)) {
      // Hook delivery can lag the first step. Borrow the slot, never a later login's email.
      return { accountId: first.accountId, since: first.since };
    }
    return null;
  }

  /** Google identity carried by a span: the stored email, or a legacy email-shaped account id. */
  private emailOf(span: AccountSpan | null): string | null {
    return normalizeEmail(span?.email) ?? normalizeEmail(span?.accountId);
  }

  /**
   * Resolves the account for a call, walking up subagent / swarm parent chains (up to 8 hops).
   * Email identities win; spans without one keep the profile slot (resolved through the timeline
   * when it knows the email), and a conversation with no spans at all falls back to the global
   * active email. Unattributed calls stay `null` so the unified engine owns the placeholder.
   */
  private accountForConversationCall(
    conversationId: string,
    at: number,
    parentById: ReadonlyMap<string, string>,
    fallbackAt?: number,
  ): string | null {
    let slot: string | null = null;
    let truncated = false;
    const visited = new Set<string>();
    let current: string | null = conversationId;
    for (let depth = 0; depth <= 8; depth += 1) {
      if (!current) break;
      const key = current.toLowerCase();
      if (visited.has(key)) break;
      visited.add(key);
      // A delayed subagent call may land after the parent's turn: the parent span at spawn time is the evidence.
      const span = this.spanAt(current, at) ?? (depth > 0 && fallbackAt !== undefined ? this.spanAt(current, fallbackAt) : null);
      const email = this.emailOf(span);
      if (email) return email;
      if (span?.accountId === "") truncated = true;
      if (!slot && span?.accountId && span.accountId !== SYSTEM_ACCOUNT_ID) slot = span.accountId;
      current = parentById.get(key) ?? null;
    }
    if (slot) return this.history?.forSlot(slot, at) ?? slot;
    // The truncated marker means "unknown", not "whatever account is active now": no global fallback.
    return truncated ? null : (this.history?.emailAt(at) ?? null);
  }

  /** Records the account running a conversation from `at` onward without rewriting earlier turns. */
  recordConversationAccount(
    conversationId: string,
    accountId: string,
    at = this.now(),
    accountLabel?: string,
    email = this.history?.observedForSlot(accountId, at),
  ): void {
    if (this.disposed || !conversationId || !accountId || !Number.isFinite(at) || at < 0) return;
    this.loadAttribution();
    if (accountLabel && accountLabel.trim()) {
      this.rememberedAccountLabels.set(accountId, accountLabel.trim());
    }
    const history = this.conversationAccounts.get(conversationId);
    let watermark = history?.watermark ?? -1;
    if (at <= watermark) return;
    const observations = history?.spans ? [...history.spans] : [];
    if (observations[0]?.accountId === "" && observations[1] && at < observations[1].since) return;
    const next = observations.findIndex((point) => point.since >= at);
    const index = next < 0 ? observations.length : next;
    const replace = observations[index]?.since === at;
    const previous = observations[index];
    // A later login must not rewrite an email we already pinned for this slot at `at`.
    const identity = normalizeEmail(email) ?? (replace && previous?.accountId === accountId ? previous.email : undefined);
    if (identity) this.history?.includeSpans([{ accountId, email: identity, since: at }]);
    if (replace && previous?.accountId === accountId && previous.email === identity) {
      // Refresh LRU recency even when the span didn't change.
      if (history) {
        this.conversationAccounts.delete(conversationId);
        this.conversationAccounts.set(conversationId, history);
      }
      return;
    }
    observations.splice(index, replace ? 1 : 0, { accountId, since: at, email: identity });
    // A delayed batch may be replaying older event times. Keep its reorder window too.
    const cutoff = Math.min(at, this.now()) - 10 * 60_000;
    const retained = observations.filter((point, i) => {
      if (
        point.since >= cutoff ||
        observations[i - 1]?.accountId !== point.accountId ||
        observations[i - 1]?.email !== point.email
      ) {
        return true;
      }
      watermark = Math.max(watermark, point.since);
      return false;
    });
    if (retained.length > MAX_ATTRIBUTION_SPANS) {
      const dropped = retained.splice(0, retained.length - (MAX_ATTRIBUTION_SPANS - 1), { accountId: "", since: 0 });
      watermark = Math.max(watermark, dropped[dropped.length - 1]!.since);
    }
    // True LRU: re-insert at the tail so long-lived active sessions are never evicted ahead of idle ones.
    this.conversationAccounts.delete(conversationId);
    this.conversationAccounts.set(conversationId, { spans: retained, watermark });
    while (this.conversationAccounts.size > MAX_ATTRIBUTION_CONVERSATIONS) {
      const oldest = this.conversationAccounts.keys().next().value;
      if (oldest) this.conversationAccounts.delete(oldest);
      else break;
    }
    // Note: account attribution is resolved dynamically on read, so the file scan cache needs no invalidation.
    this.scheduleSaveAttribution();
  }

  private scheduleSaveAttribution(): void {
    if (this.disposed || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.disposed) void this.saveAttribution();
    }, 2000);
    this.saveTimer.unref?.();
  }

  private async saveAttribution(): Promise<void> {
    if (this.disposed) return;
    const file = this.attributionFile();
    const temp = `${file}.${process.pid}.${Date.now()}.${++this.saveSeq}.tmp`;
    const serialized: Record<string, unknown> = Object.fromEntries(this.conversationAccounts);
    if (this.rememberedAccountLabels.size > 0) serialized.__labels = Object.fromEntries(this.rememberedAccountLabels);
    const body = JSON.stringify(serialized);
    this.writing = this.writing
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, body, { mode: 0o600 });
        await fs.rename(temp, file);
      })
      .catch(async (error: unknown) => {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        console.error("dsh-paseo/antigravity: could not save conversation attribution", error);
      });
    await this.writing;
  }

  private async conversationLineage(conversationId: string): Promise<{ isSubagent: boolean; parentId: string | null }> {
    const file = path.join(this.cliDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    const stat = await fs.stat(file).catch(() => null);
    if (!stat) {
      this.subagentFlags.delete(conversationId);
      return { isSubagent: false, parentId: null };
    }
    const cached = this.subagentFlags.get(conversationId);
    if (cached?.ino === stat.ino) {
      if (cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        return { isSubagent: cached.isSubagent, parentId: cached.parentId };
      }
      if (cached.complete && stat.size > cached.size) {
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        return { isSubagent: cached.isSubagent, parentId: cached.parentId };
      }
    }
    const { complete, isSubagent, sender } = await readTranscriptHead(file);
    this.subagentFlags.set(conversationId, {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      complete,
      isSubagent,
      parentId: sender,
    });
    return { isSubagent, parentId: sender };
  }

  private async swarmWorkersOf(conversationId: string): Promise<readonly string[]> {
    const file = path.join(this.cliDir, "brain", conversationId, ".system_generated", "swarm", "members.json");
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) {
      this.swarmMemberCache.delete(conversationId);
      return [];
    }
    const cached = this.swarmMemberCache.get(conversationId);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.members;
    }
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const members: string[] = [];
      const visit = (entry: unknown) => {
        if (!entry || typeof entry !== "object") return;
        const rec = entry as Record<string, unknown>;
        const cid =
          typeof rec.conversationId === "string"
            ? rec.conversationId
            : typeof rec.conversation_id === "string"
              ? rec.conversation_id
              : typeof rec.id === "string"
                ? rec.id
                : null;
        if (cid && UUID_RE.test(cid) && cid.toLowerCase() !== conversationId.toLowerCase()) {
          members.push(cid);
        }
      };
      if (Array.isArray(parsed)) {
        for (const item of parsed) visit(item);
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.members)) {
          for (const item of obj.members) visit(item);
        } else if (obj.members && typeof obj.members === "object") {
          for (const item of Object.values(obj.members as Record<string, unknown>)) visit(item);
        } else {
          for (const item of Object.values(obj)) visit(item);
        }
      }
      this.swarmMemberCache.set(conversationId, { mtimeMs: stat.mtimeMs, size: stat.size, members });
      return members;
    } catch {
      return [];
    }
  }

  private async readFile(
    file: string,
    conversationId: string,
    signature: string,
    stat: fsSync.Stats,
  ): Promise<FileCache | null> {
    const module = await loadSqlite();
    if (!module) return null;
    let previous = this.files.get(file);
    // A replaced or truncated DB invalidates the incremental state; re-read it from scratch.
    if (previous && (previous.ino !== stat.ino || stat.size < previous.size)) previous = undefined;
    const nextGenerations = previous ? [...previous.generations] : [];
    let nextLastGenIndex = previous ? previous.lastGenIndex : -1;
    let opened: { db: InstanceType<SqliteModule["DatabaseSync"]>; close: () => void } | null = null;
    try {
      opened = await openUsageDatabase(module, file);
      const db = opened.db;
      // One read transaction keeps `gen_metadata` and `steps` mutually consistent.
      db.exec("BEGIN");
      if (previous) {
        const max = db.prepare("SELECT MAX(idx) AS maxIdx FROM gen_metadata").get() as { maxIdx?: number | null } | undefined;
        if (Number(max?.maxIdx ?? -1) < previous.lastGenIndex) previous = undefined;
      }
      const rows = db
        .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
        .all(previous ? previous.lastGenIndex : -1) as Array<{ idx: number; data: Uint8Array | null }>;
      const appended: Generation[] = [];
      for (const row of rows) {
        nextLastGenIndex = Math.max(nextLastGenIndex, row.idx);
        if (!row.data) continue;
        const generation = parseGeneration(new Uint8Array(row.data));
        if (generation) appended.push(generation);
      }
      // Generation records are append-only, so only new rows are decoded.
      const prev = previous;
      const needsSteps =
        !prev ||
        rows.length > 0 ||
        prev.generations.some((generation) => generation.responseId !== null && !prev.steps.started.has(generation.responseId));
      const steps = needsSteps ? readStepTimestampsIncremental(db, prev?.steps).cache : prev.steps;
      for (const generation of appended) nextGenerations.push(generation);
      const next: FileCache = {
        ino: stat.ino,
        size: stat.size,
        conversationId,
        signature,
        lastGenIndex: nextLastGenIndex,
        generations: nextGenerations,
        steps,
        fallback: previous?.fallback ?? (stat.birthtimeMs || stat.mtimeMs),
      };
      this.files.delete(file);
      this.files.set(file, next);
      while (this.files.size > MAX_CACHED_FILES) {
        const oldest = this.files.keys().next().value;
        if (oldest) this.files.delete(oldest);
        else break;
      }
      return next;
    } catch (error) {
      if (!(error instanceof WalSnapshotBusyError)) {
        console.error(`dsh-paseo/antigravity: could not read usage from ${path.basename(file)}`, error);
      }
      return previous ?? null;
    } finally {
      try {
        opened?.close();
      } catch {
        // Already closed.
      }
    }
  }

  private async collect(): Promise<CollectedSnapshot> {
    this.loadAttribution();
    const dir = path.join(this.cliDir, SHARED_CLI_DIRS[0]);
    const brainRoot = path.join(this.cliDir, "brain");
    const [rawNames, rawBrainDirs] = await Promise.all([
      fs.readdir(dir).catch(() => [] as string[]),
      fs.readdir(brainRoot).catch(() => [] as string[]),
    ]);
    const names = rawNames.filter((name) => /^[0-9a-f-]{36}\.db$/i.test(name));
    if (names.length === 0) return { records: [], parentById: new Map() };
    const brainExists = new Set(rawBrainDirs);
    const conversationIds = names.map((name) => name.slice(0, -3));
    const metaByConv = await readConversationMeta(conversationIds, this.cliDir);

    const statEntries = await mapConcurrent(names, STAT_CONCURRENCY, async (name) => {
      const conversationId = name.slice(0, -3);
      const file = path.join(dir, name);
      const [stat, wal] = await Promise.all([
        fs.stat(file).catch(() => null),
        fs.stat(`${file}-wal`).catch(() => null),
      ]);
      if (!stat) return null;
      return {
        conversationId,
        file,
        stat,
        signature: `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`,
      };
    });

    const parentById = new Map<string, string>();
    const lineageById = new Map<string, { isSubagent: boolean; parentId: string | null }>();
    const caches: Array<{ conversationId: string; cache: FileCache }> = [];
    const seen = new Set<string>();
    let dbReads = 0;
    for (const entry of statEntries) {
      if (!entry) continue;
      const { conversationId, file, stat, signature } = entry;
      seen.add(file);
      let cache = this.files.get(file);
      if (!cache || cache.signature !== signature) {
        // Yield to the event loop between SQLite reads so a stats query never starves agent turns.
        if (dbReads > 0) await new Promise<void>((resolve) => setImmediate(resolve));
        dbReads += 1;
        cache = (await this.readFile(file, conversationId, signature, stat)) ?? undefined;
      }
      if (!cache) continue;
      caches.push({ conversationId, cache });
    }

    // Only stat transcript heads for conversations that actually have a brain directory (avoids thousands of ENOENTs).
    const lineages = await mapConcurrent(caches, STAT_CONCURRENCY, async ({ conversationId }) => {
      if (!brainExists.has(conversationId)) {
        this.subagentFlags.delete(conversationId);
        return { isSubagent: false, parentId: null };
      }
      return this.conversationLineage(conversationId);
    });
    for (let i = 0; i < caches.length; i += 1) {
      const { conversationId } = caches[i]!;
      const lineage = lineages[i]!;
      const meta = metaByConv.get(conversationId);
      const parentId = lineage.parentId ?? meta?.parentId ?? null;
      lineageById.set(conversationId, { isSubagent: lineage.isSubagent || Boolean(parentId), parentId });
      if (parentId) parentById.set(conversationId.toLowerCase(), parentId);
    }

    // Also link swarm workers discovered via parent conversations' `swarm/members.json`.
    for (const { conversationId } of caches) {
      if (!brainExists.has(conversationId)) continue;
      const workers = await this.swarmWorkersOf(conversationId);
      for (const workerId of workers) {
        const lower = workerId.toLowerCase();
        if (!parentById.has(lower)) parentById.set(lower, conversationId);
        const existing = lineageById.get(workerId);
        if (existing) {
          existing.isSubagent = true;
          existing.parentId ??= conversationId;
        }
      }
    }

    const records: CallRecord[] = [];
    for (const { conversationId, cache } of caches) {
      const lineage = lineageById.get(conversationId);
      const isSubagent = lineage?.isSubagent === true;
      const meta = metaByConv.get(conversationId);
      // Earliest step timestamp for a subagent/worker, used when an async child finishes after the parent's turn.
      let subagentSpawnAt: number | undefined;
      if (isSubagent && cache.steps.started.size > 0) {
        let earliest = Infinity;
        for (const ts of cache.steps.started.values()) {
          if (ts < earliest) earliest = ts;
        }
        if (Number.isFinite(earliest)) subagentSpawnAt = earliest;
      }
      // A call whose step is missing takes the time of the call before it.
      let last = cache.fallback;
      for (const generation of cache.generations) {
        const at = (generation.responseId && cache.steps.started.get(generation.responseId)) || last;
        last = at;
        records.push({
          ...generation,
          at,
          conversationId,
          isSubagent,
          subagentSpawnAt,
          title: meta?.title ?? null,
          workspaceName: meta?.workspaceName ?? null,
        });
      }
    }
    for (const file of this.files.keys()) {
      if (!seen.has(file)) {
        const removed = this.files.get(file);
        if (removed) {
          this.subagentFlags.delete(removed.conversationId);
          this.swarmMemberCache.delete(removed.conversationId);
        }
        this.files.delete(file);
      }
    }
    return { records, parentById };
  }

  private snapshot(): Promise<CollectedSnapshot> {
    if (this.cachedSnapshot && Date.now() - this.cachedSnapshot.at < COLLECT_CACHE_TTL_MS) {
      return Promise.resolve(this.cachedSnapshot.snapshot);
    }
    // Concurrent requests share one scan.
    if (!this.running) {
      const task = this.collect()
        .then((snapshot) => {
          this.cachedSnapshot = { at: Date.now(), snapshot };
          return snapshot;
        })
        .finally(() => {
          if (this.running === task) this.running = null;
        });
      this.running = task;
    }
    return this.running;
  }

  private resolveAccountLabel(accountId: string, labelOf: (id: string) => string): string {
    // Email identities are already human-readable: never replace them with a profile label.
    if (normalizeEmail(accountId) || accountId === UNATTRIBUTED_ACCOUNT_ID) return accountId;
    const live = labelOf(accountId);
    if (live && live !== accountId) {
      this.rememberedAccountLabels.set(accountId, live);
      return live;
    }
    return this.rememberedAccountLabels.get(accountId) ?? live;
  }

  /** Maps a selected account filter (email, profile id, or system) to the identity used by records. */
  private filterIdentity(id: string | undefined, now: number): string | undefined {
    if (!id) return undefined;
    return (
      normalizeEmail(id) ??
      this.history?.forSlot(id, now) ??
      (id === SYSTEM_ACCOUNT_ID ? UNATTRIBUTED_ACCOUNT_ID : id)
    );
  }

  /** Normalized per-call records across all local Antigravity conversation databases. */
  async allRecords(): Promise<AntigravityCallRecord[]> {
    await this.beforeRead?.().catch(() => undefined);
    this.history?.refresh();
    const { records, parentById } = await this.snapshot();
    return records.map((record) => {
      const { subagentSpawnAt, ...rest } = record;
      return {
        ...rest,
        accountId: this.accountForConversationCall(record.conversationId, record.at, parentById, subagentSpawnAt),
      };
    });
  }

  /** Map of accountId -> display label (including `"default"` -> System sign-in). */
  accountLabels(): Record<string, string> {
    this.loadAttribution();
    const labels: Record<string, string> = {
      [SYSTEM_ACCOUNT_ID]: "System sign-in",
      ...(this.getAccountLabels ? this.getAccountLabels() : {}),
      ...Object.fromEntries(this.rememberedAccountLabels),
    };
    for (const history of this.conversationAccounts.values()) {
      for (const span of history.spans) {
        if (span.accountId && !(span.accountId in labels)) {
          labels[span.accountId] = span.accountId;
        }
        // Email identities are their own display label; profile labels above stay untouched.
        const email = this.emailOf(span);
        if (email && !(email in labels)) labels[email] = email;
      }
    }
    return labels;
  }

  /** Map of pricingKey → display label for models observed in local conversation databases. */
  async seenPricingModels(): Promise<Map<string, string>> {
    const { records } = await this.snapshot();
    const seen = new Map<string, string>();
    for (const record of records) {
      if (!seen.has(record.pricingKey)) {
        seen.set(record.pricingKey, record.label.replace(/\s*\([^()]+\)\s*$/, "").trim() || record.label);
      }
    }
    return seen;
  }

  /**
   * Single-conversation exact per-request cost summary (shared by subagent views to match the stats page).
   * Unpriced requests no longer count as `0`; `cost` is `null` when nothing in the conversation could be
   * priced, and `pricedRequests`/`unpricedRequests` expose both sides of that split.
   */
  async conversationCost(
    conversationId: string,
    pricer?: AntigravityPricerCallback,
  ): Promise<{ cost: number | null; pricedRequests: number; unpricedRequests: number } | null> {
    const dir = path.join(this.cliDir, SHARED_CLI_DIRS[0]);
    const file = path.join(dir, `${conversationId}.db`);
    const [stat, wal] = await Promise.all([
      fs.stat(file).catch(() => null),
      fs.stat(`${file}-wal`).catch(() => null),
    ]);
    if (!stat?.isFile()) return null;
    const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
    let cache = this.files.get(file);
    if (!cache || cache.signature !== signature) {
      cache = (await this.readFile(file, conversationId, signature, stat)) ?? undefined;
    }
    if (!cache) return null;
    let cost = 0;
    let pricedRequests = 0;
    let unpricedRequests = 0;
    let last = cache.fallback;
    for (const generation of cache.generations) {
      const at = (generation.responseId && cache.steps.started.get(generation.responseId)) || last;
      last = at;
      const priced = pricer
        ? pricer(generation.pricingKey, generation.input, generation.cached, generation.output)
        : null;
      if (priced?.priced) {
        cost += priced.cost;
        pricedRequests += 1;
      } else {
        unpricedRequests += 1;
      }
    }
    return { cost: pricedRequests > 0 ? cost : null, pricedRequests, unpricedRequests };
  }

  /** Time-windowed Antigravity usage summary priced via an injected dual-currency pricer callback. */
  async querySummary(
    filter: AntigravitySummaryFilter,
    pricer?: AntigravityPricerCallback,
    labelOf?: (accountId: string) => string,
  ): Promise<AntigravityUsageSummary> {
    await this.beforeRead?.().catch(() => undefined);
    this.history?.refresh();
    const { range, scope = "all", model } = filter;
    const { binMs } = RANGES[range];
    const now = this.now();
    const accountId = this.filterIdentity(filter.accountId, now);
    const windows = buildCalendarBins(now, range);
    const firstStart = windows[0]!.start;
    const windowEnd = windows[windows.length - 1]!.end;
    const lastEnd = Math.max(windowEnd, now + 60_000);
    const bins: AntigravityUsageBin[] = windows.map((window) => ({
      start: window.start,
      end: window.end,
      dayKey: dayKey(window.start),
      ...emptyTotals(),
    }));
    const totals = emptyTotals();
    const breakdown = { main: emptyTotals(), subagent: emptyTotals() };
    const models = new Map<string, { totals: AntigravityUsageTotals; pricingKey: string }>();
    const accounts = new Map<string, { totals: AntigravityUsageTotals; conversations: Set<string> }>();
    const conversationSet = new Set<string>();
    const knownLabels = this.accountLabels();
    const resolveLabel = labelOf ?? ((id: string) => knownLabels[id] ?? id);
    const matchesModel = (record: CallRecord): boolean =>
      !model || record.label === model || record.pricingKey === model || record.modelId === model;

    const { records, parentById } = await this.snapshot();
    for (const record of records) {
      if (range === "today") {
        if (record.at < firstStart || record.at >= windowEnd) continue;
      } else if (record.at < firstStart || record.at > lastEnd) {
        continue;
      }

      const recordAccountId = this.accountForConversationCall(
        record.conversationId,
        record.at,
        parentById,
        record.subagentSpawnAt,
      );
      const priced = pricer
        ? pricer(record.pricingKey, record.input, record.cached, record.output)
        : null;

      // Track per-account totals respecting scope and selected model so account rows match the top tiles.
      if ((scope === "all" || (scope === "subagent") === record.isSubagent) && matchesModel(record)) {
        const bucketId = recordAccountId ?? UNATTRIBUTED_ACCOUNT_ID;
        let entry = accounts.get(bucketId);
        if (!entry) {
          entry = { totals: emptyTotals(), conversations: new Set() };
          accounts.set(bucketId, entry);
        }
        add(entry.totals, record, priced);
        entry.conversations.add(record.conversationId);
      }

      // The account rows above still bucket unattributed calls under their placeholder id.
      if (accountId && (recordAccountId ?? UNATTRIBUTED_ACCOUNT_ID) !== accountId) continue;

      // Track main vs subagent split within the selected range & account.
      add(record.isSubagent ? breakdown.subagent : breakdown.main, record, priced);

      if (scope === "main" && record.isSubagent) continue;
      if (scope === "subagent" && !record.isSubagent) continue;

      // Keep full per-model table within range/account/scope so clicking a model row can toggle filtering.
      let modelEntry = models.get(record.label);
      if (!modelEntry) {
        modelEntry = { totals: emptyTotals(), pricingKey: record.pricingKey };
        models.set(record.label, modelEntry);
      }
      add(modelEntry.totals, record, priced);

      if (!matchesModel(record)) continue;

      const index = findBinIndex(windows, record.at);
      if (index >= 0) add(bins[index]!, record, priced);
      else if (record.at >= windows[windows.length - 1]!.start) add(bins[bins.length - 1]!, record, priced);
      add(totals, record, priced);
      conversationSet.add(record.conversationId);
    }

    return {
      range,
      binMs,
      timeZone: DAEMON_TIME_ZONE,
      bins,
      totals,
      breakdown,
      models: [...models.entries()]
        .map(([label, entry]) => ({ label, pricingKey: entry.pricingKey, ...entry.totals }))
        .sort((left, right) => right.requests - left.requests),
      accounts: [...accounts.entries()]
        .map(([id, value]) => ({
          accountId: id,
          label: id === UNATTRIBUTED_ACCOUNT_ID ? UNATTRIBUTED_ACCOUNT_ID : this.resolveAccountLabel(id, resolveLabel),
          conversations: value.conversations.size,
          ...value.totals,
        }))
        .sort((left, right) => right.requests - left.requests),
      conversations: conversationSet.size,
      hasCustomPricing: filter.hasCustomPricing === true,
      generatedAt: new Date(now).toISOString(),
    };
  }

  /** Per-day totals over the last DAILY_HISTORY_DAYS local days, priced via an injected callback. */
  async queryDaily(
    filter: AntigravityDailyFilter = {},
    pricer?: AntigravityPricerCallback,
  ): Promise<AntigravityUsageDaily> {
    await this.beforeRead?.().catch(() => undefined);
    this.history?.refresh();
    const { scope = "all", model } = filter;
    const now = this.now();
    const accountId = this.filterIdentity(filter.accountId, now);
    const anchor = new Date(now);
    const firstStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - (DAILY_HISTORY_DAYS - 1),
    ).getTime();
    const tomorrowStart = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1).getTime();
    const lastEnd = Math.max(tomorrowStart, now + 60_000);
    const days = new Map<string, AntigravityUsageTotals>();
    const matchesModel = (record: CallRecord): boolean =>
      !model || record.label === model || record.pricingKey === model || record.modelId === model;

    const { records, parentById } = await this.snapshot();
    for (const record of records) {
      if (record.at < firstStart || record.at > lastEnd) continue;
      if (accountId) {
        const recordAccountId = this.accountForConversationCall(
          record.conversationId,
          record.at,
          parentById,
          record.subagentSpawnAt,
        );
        if ((recordAccountId ?? UNATTRIBUTED_ACCOUNT_ID) !== accountId) continue;
      }
      if (scope === "main" && record.isSubagent) continue;
      if (scope === "subagent" && !record.isSubagent) continue;
      if (!matchesModel(record)) continue;
      const priced = pricer
        ? pricer(record.pricingKey, record.input, record.cached, record.output)
        : null;
      const key = dayKey(Math.min(record.at, tomorrowStart - 1));
      let totals = days.get(key);
      if (!totals) {
        totals = emptyTotals();
        days.set(key, totals);
      }
      add(totals, record, priced);
    }

    return {
      today: dayKey(now),
      days: [...days.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([date, totals]) => ({ date, ...totals })),
      generatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * Google email of the signed-in system account at `now` (a live lookup wins over the timeline).
   * Without an injected `beforeRead` this stays synchronous for existing callers; with one it returns
   * a Promise so the read waits for the identity sync (whose own failures are swallowed below).
   */
  activeAccountEmail(now = this.now()): string | null | Promise<string | null> {
    const resolve = (): string | null => {
      this.history?.refresh();
      return this.getActiveEmail?.(now) ?? this.history?.emailAt(now) ?? null;
    };
    if (!this.beforeRead) return resolve();
    return this.beforeRead()
      .catch(() => undefined)
      .then(resolve);
  }

  /**
   * Weekly quota window for `accountId` (an email identity when one is known), from the persisted
   * quota snapshots. `model` is accepted for the unified usage adapter but does not narrow the
   * window: agy reports quota pools across every model and per-pool keys live in `weeklyQuota`.
   */
  async weeklyWindow(accountId?: string, model?: string, now = this.now()): Promise<WeeklyWindow> {
    void model;
    await this.beforeRead?.().catch(() => undefined);
    this.history?.refresh();
    // A selected profile slot resolves to the email that slot ran as; the system slot needs the
    // live quota identity because the signed-out default still owns the charts.
    const identity = accountId
      ? normalizeEmail(accountId) ??
        this.history?.forSlot(accountId, now) ??
        (accountId === SYSTEM_ACCOUNT_ID ? this.getAccountQuota?.(now)?.quotaEmail ?? null : accountId)
      : this.getAccountQuota?.(now)?.quotaEmail ?? this.getActiveEmail?.(now) ?? this.history?.emailAt(now) ?? null;
    return resolveWeeklyQuotaWindow(identity, identity ? this.history?.quotaFor(identity) ?? null : null, now);
  }

  /**
   * Estimate weekly quota pool capacity (USD & token limits and remaining budget) for `accountId`
   * (or the active/default Antigravity identity) by correlating persisted quota checkpoints with
   * locally priced calls across the last 29 days.
   */
  async weeklyEstimates(
    accountId?: string,
    pricer?: AntigravityPricerCallback,
    now = this.now(),
  ): Promise<WeeklyPoolEstimate[]> {
    await this.beforeRead?.().catch(() => undefined);
    this.history?.refresh();
    const identity = accountId
      ? normalizeEmail(accountId) ??
        this.history?.forSlot(accountId, now) ??
        (accountId === SYSTEM_ACCOUNT_ID ? this.getAccountQuota?.(now)?.quotaEmail ?? null : accountId)
      : this.getAccountQuota?.(now)?.quotaEmail ?? this.getActiveEmail?.(now) ?? this.history?.emailAt(now) ?? null;
    const email = normalizeEmail(identity);
    if (!email || !this.history) return [];

    const quota = this.history.quotaFor(email);
    const cycles = this.history.weeklyCyclesFor(email);
    if (!quota && cycles.length === 0) return [];

    const { records, parentById } = await this.snapshot();
    const cutoff = now - 29 * 86_400_000;
    const calls: EstimateCallInput[] = [];
    for (const record of records) {
      const billedAt = record.at + Math.max(0, record.generation) * 1000;
      if (billedAt < cutoff || record.at > now) continue;
      const recordAccountId = this.accountForConversationCall(
        record.conversationId,
        record.at,
        parentById,
        record.subagentSpawnAt,
      );
      if (recordAccountId !== email) continue;
      const priced = pricer
        ? pricer(record.pricingKey, record.input, record.cached, record.output)
        : null;
      const cost = priced && priced.priced ? priced.cost : null;
      calls.push({
        at: record.at,
        generationSeconds: record.generation,
        modelText: `${record.label} ${record.modelId ?? ""}`,
        input: record.input,
        cached: record.cached,
        output: record.output,
        cost,
        origin: "cli",
      });
    }
    return estimateWeeklyPools(email, quota, cycles, calls, now);
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }
}
