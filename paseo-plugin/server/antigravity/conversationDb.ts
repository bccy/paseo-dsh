import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { resolvePricingKey } from "../../shared/antigravity/pricing-defaults";
import { decode, int, message, seconds, text, type Fields } from "./protobuf";

const STEP_TYPE_CHECKPOINT = 23;
const STEP_TYPE_GENERIC = 132;
const CHECKPOINT_DONE_WITH_COMPACTION_STATUS = 5;

const DEFAULT_MAX_CACHED_FILES = 5_000;
const WAL_SNAPSHOT_RETRY_DELAYS_MS = [5, 15, 30, 60] as const;

export type SqliteModule = typeof import("node:sqlite");

let sqlitePromise: Promise<SqliteModule | null> | null = null;

export function loadSqlite(): Promise<SqliteModule | null> {
  sqlitePromise ??= import("node:sqlite").catch(() => null);
  return sqlitePromise;
}

export class WalSnapshotBusyError extends Error {
  constructor(message = "Conversation changed during WAL snapshot") {
    super(message);
    this.name = "WalSnapshotBusyError";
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
  /** True when `input + cached + output > 0`; billing/usage aggregates include only these records. */
  hasUsage: boolean;
  /** True when protobuf field `1.11` carried valid first-token timing evidence (allows valid 0s when paired with positive generation). */
  hasFirstToken: boolean;
  /** True when protobuf field `1.12` carried valid generation timing evidence (allows valid 0s when paired with positive TTFT). */
  hasGeneration: boolean;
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

export interface ParsedConversationFile {
  conversationId: string;
  signature: string;
  dev: number;
  ino: number;
  size: number;
  birthtimeMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  /** Exact earliest call timestamp across generations and usage-bearing checkpoints, or null when empty. */
  minCallAtMs: number | null;
  /** Exact latest call timestamp across generations and usage-bearing checkpoints, or null when empty. */
  maxCallAtMs: number | null;
  /** True when `steps.checkpoints` has at least one usage-bearing checkpoint needing compaction attribution. */
  hasUsageCheckpoints: boolean;
  /** True when cold read skipped one or more corrupt rows; never eligible as a rollback fallback. */
  partial?: boolean;
  /** Verified disk signature of a deterministic corrupt append already diagnosed against this trusted baseline. */
  corruptSignature?: string;
  /** Resolved per-generation timestamps parallel to `generations` (single source of truth). */
  generationTimes: readonly number[];
  generations: ParsedGenerationRecord[];
  steps: ParsedStepRecords;
}

interface OpenedUsageDatabase {
  db: InstanceType<SqliteModule["DatabaseSync"]>;
  close: () => void;
  /** Verified main file stat corresponding to the opened snapshot. */
  stat: fsSync.Stats;
  /** Verified `-wal` stat corresponding to the opened snapshot, or null when absent/empty. */
  walStat: fsSync.Stats | null;
  /** True when opened directly with `immutable=1` (no non-empty WAL at open time). */
  immutable: boolean;
}

function isEnoent(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT",
  );
}

function sameFileStat(a: fsSync.Stats, b: fsSync.Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export function conversationFileSignature(
  stat: Pick<fsSync.Stats, "dev" | "ino" | "mtimeMs" | "ctimeMs" | "size">,
  wal: Pick<fsSync.Stats, "dev" | "ino" | "mtimeMs" | "ctimeMs" | "size"> | null | undefined,
): string {
  const activeWal = wal && wal.size > 0 ? wal : null;
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${activeWal?.dev ?? 0}:${activeWal?.ino ?? 0}:${activeWal?.mtimeMs ?? 0}:${activeWal?.ctimeMs ?? 0}:${activeWal?.size ?? 0}`;
}

/** An immutable main file never creates sidecars. Replay an outstanding WAL only in a private copy. */
export async function openUsageDatabase(module: SqliteModule, file: string): Promise<OpenedUsageDatabase> {
  const wal = file + "-wal";
  for (let attempt = 0; attempt <= WAL_SNAPSHOT_RETRY_DELAYS_MS.length; attempt += 1) {
    const walStat = fsSync.statSync(wal, { throwIfNoEntry: false });
    if (!walStat || walStat.size === 0) {
      const mainStat = fsSync.statSync(file);
      const recheckWal = fsSync.statSync(wal, { throwIfNoEntry: false });
      if (!recheckWal || recheckWal.size === 0) {
        const uri = pathToFileURL(file);
        uri.search = "mode=ro&immutable=1";
        const db = new module.DatabaseSync(uri.href, { readOnly: true });
        return {
          db,
          close: () => db.close(),
          stat: mainStat,
          walStat: null,
          immutable: true,
        };
      }
      // A WAL appeared between the two stats; retry so the private copy path captures it safely.
    } else {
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
              stat: after,
              walStat: afterWal,
              immutable: false,
            };
          }
        }
      } finally {
        if (!keepDir) fsSync.rmSync(dir, { recursive: true, force: true });
      }
    }
    const delayMs = WAL_SNAPSHOT_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
  throw new WalSnapshotBusyError();
}

function decodeGenerationFields(idx: number, root: Fields): ParsedGenerationRecord | null {
  const request = message(root, [1]);
  const errorText = text(root, 5)?.trim() ?? "";
  const error = errorText.length > 0;
  if (!request && !error) return null;
  const usage = message(request, [4]);
  if (!usage && !error) return null;
  const input = Math.max(0, int(usage, 2));
  const output = Math.max(0, int(usage, 3));
  const cached = Math.max(0, int(usage, 5));
  const hasUsage = input + output + cached > 0;
  if (!hasUsage && !error) return null;
  const thinking = Math.max(0, int(usage, 9));
  const responseId = text(usage, 7)?.trim() || null;
  const modelId = text(request, 19)?.trim() || text(message(root, [3]), 28)?.trim() || null;
  const rawLabel =
    text(request, 21) ?? text(message(root, [3]), 28) ?? text(request, 19) ?? "Unknown model";
  const label = rawLabel.trim() || "Unknown model";
  const firstTokenMsg = message(request, [11]);
  const generationMsg = message(request, [12]);
  const firstTokenSeconds = Math.max(0, seconds(firstTokenMsg));
  const generationSeconds = Math.max(0, seconds(generationMsg));
  const hasBothTimingFields = firstTokenMsg !== null && generationMsg !== null;
  const hasPositiveTotalTime = firstTokenSeconds + generationSeconds > 0;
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
    firstTokenSeconds,
    generationSeconds,
    retries: Math.max(0, Math.trunc(int(request, 14))),
    error,
    hasUsage,
    hasFirstToken: firstTokenMsg !== null && (firstTokenSeconds > 0 || (hasBothTimingFields && hasPositiveTotalTime)),
    hasGeneration: generationMsg !== null && (generationSeconds > 0 || (hasBothTimingFields && hasPositiveTotalTime)),
  };
}

/**
 * Decodes one `gen_metadata.data` protobuf row.
 * Keeps both usage-bearing records and zero/missing-usage error records, preserving
 * `hasUsage` and timing-evidence flags so billing and health/TTFT queries share one decoder.
 */
export function parseGenerationRecord(idx: number, data: Uint8Array): ParsedGenerationRecord | null {
  const root = decode(data);
  return root ? decodeGenerationFields(idx, root) : null;
}

/** Callback invoked on a corrupt row; returns true to stop scanning early when rolling back to a trusted baseline. */
type CorruptRowHandler = (error: Error) => boolean;

function readGenerationRecords(db: DatabaseSync, onCorrupt: CorruptRowHandler): ParsedGenerationRecord[] {
  const colRows = db.prepare("PRAGMA table_info(gen_metadata)").all() as Array<{ name?: unknown }>;
  const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
  if (!cols.has("data")) return [];

  const hasIdx = cols.has("idx");
  const sql = hasIdx
    ? "SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx"
    : "SELECT rowid AS idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY rowid";
  const statement = db.prepare(sql);
  const rows = (
    typeof statement.iterate === "function" ? statement.iterate() : statement.all()
  ) as Iterable<{ idx?: unknown; data?: unknown }>;

  const generations: ParsedGenerationRecord[] = [];
  let fallbackIdx = 0;
  for (const row of rows) {
    const idx = typeof row.idx === "number" ? row.idx : fallbackIdx;
    fallbackIdx += 1;
    const root = row.data instanceof Uint8Array ? decode(row.data) : null;
    if (!root) {
      if (onCorrupt(new Error(`Invalid generation data at idx ${idx}`))) break;
      continue;
    }
    const parsed = decodeGenerationFields(idx, root);
    if (parsed) generations.push(parsed);
  }
  return generations;
}

/**
 * Decodes `steps` in a single streaming pass without materializing non-checkpoint `step_payload`
 * BLOBs into JS memory or retaining any raw payload bytes.
 */
export function readStepRecords(
  db: DatabaseSync,
  options?: { onCorruptMetadata?: CorruptRowHandler },
): ParsedStepRecords {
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
  const payloadExpr =
    hasStepType && hasPayload
      ? hasStatus
        ? `CASE WHEN step_type = ${STEP_TYPE_CHECKPOINT} AND (status IS NULL OR status != ${CHECKPOINT_DONE_WITH_COMPACTION_STATUS}) THEN step_payload ELSE NULL END AS step_payload`
        : `CASE WHEN step_type = ${STEP_TYPE_CHECKPOINT} THEN step_payload ELSE NULL END AS step_payload`
      : null;

  const selectCols = [
    hasIdx ? "idx" : "rowid AS idx",
    "metadata",
    ...(hasStepType ? ["step_type"] : []),
    ...(hasStatus ? ["status"] : []),
    ...(payloadExpr ? [payloadExpr] : []),
  ];
  const statement = db.prepare(`SELECT ${selectCols.join(", ")} FROM steps ORDER BY idx`);
  const rows = (
    typeof statement.iterate === "function" ? statement.iterate() : statement.all()
  ) as Iterable<{
    idx?: unknown;
    step_type?: unknown;
    status?: unknown;
    metadata?: unknown;
    step_payload?: unknown;
  }>;

  for (const row of rows) {
    const idx = typeof row.idx === "number" ? row.idx : -1;
    if (idx < 0) continue;
    let meta = null;
    if (row.metadata !== null && row.metadata !== undefined) {
      meta = row.metadata instanceof Uint8Array ? decode(row.metadata) : null;
      if (!meta) {
        const error = new Error(`Invalid step metadata at idx ${idx}`);
        if (!options?.onCorruptMetadata) throw error;
        if (options.onCorruptMetadata(error)) break;
      }
    }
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
      let isCompaction = status === CHECKPOINT_DONE_WITH_COMPACTION_STATUS;
      if (!isCompaction && row.step_payload instanceof Uint8Array) {
        const payload = decode(row.step_payload);
        const summary = text(message(payload, [30]), 5)?.trim() ?? "";
        isCompaction = summary.length > 0;
      }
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
 * Single source of truth for per-generation timestamps across billing, model health,
 * bounds pruning, and conversation detail:
 * - Own step timestamp always wins (preserving a failure's own timestamp).
 * - Only usage-bearing records (`hasUsage === true`) advance `lastUsageAt`.
 * - A usage-bearing record missing a step inherits `lastUsageAt`, or `createdAtMs` when first.
 * - A zero/missing-usage failure missing a step inherits `lastUsageAt`, or `updatedAtMs` when none precedes.
 */
export function resolveGenerationTimes(
  generations: readonly Pick<ParsedGenerationRecord, "responseId" | "hasUsage">[],
  started: ReadonlyMap<string, number>,
  createdAtMs: number,
  updatedAtMs: number,
): number[] {
  const times = new Array<number>(generations.length);
  let lastUsageAt: number | null = null;
  for (let i = 0; i < generations.length; i += 1) {
    const gen = generations[i]!;
    const ownAt = gen.responseId ? started.get(gen.responseId) : undefined;
    if (gen.hasUsage) {
      const at: number = ownAt && ownAt > 0 ? ownAt : (lastUsageAt ?? createdAtMs);
      lastUsageAt = at;
      times[i] = at;
    } else {
      times[i] = ownAt && ownAt > 0 ? ownAt : (lastUsageAt ?? updatedAtMs);
    }
  }
  return times;
}

function computeCallBounds(
  generationTimes: readonly number[],
  steps: Pick<ParsedStepRecords, "checkpoints">,
  checkpointFallbackAt: number,
): { minCallAtMs: number | null; maxCallAtMs: number | null; hasUsageCheckpoints: boolean } {
  let minAt = Infinity;
  let maxAt = -Infinity;
  for (const at of generationTimes) {
    if (at < minAt) minAt = at;
    if (at > maxAt) maxAt = at;
  }
  let hasUsageCheckpoints = false;
  for (const ckpt of steps.checkpoints) {
    if (!ckpt.hasUsage) continue;
    hasUsageCheckpoints = true;
    const at = ckpt.createdAtMs ?? checkpointFallbackAt;
    if (at < minAt) minAt = at;
    if (at > maxAt) maxAt = at;
  }
  return Number.isFinite(minAt)
    ? { minCallAtMs: minAt, maxCallAtMs: maxAt, hasUsageCheckpoints }
    : { minCallAtMs: null, maxCallAtMs: null, hasUsageCheckpoints };
}

export type ConversationDbErrorReporter = (file: string, error: unknown) => void;

export interface ConversationDbCacheOptions {
  maxFiles?: number;
  /** Diagnostic hook invoked once per corrupt file version (defaults to `console.error`). */
  onError?: ConversationDbErrorReporter;
}

interface ReadConversationOptions {
  /** Pre-fetched stat/wal pair from a directory scan to avoid redundant stat calls. */
  preStat?: { stat: fsSync.Stats; wal: fsSync.Stats | null };
}

function defaultReportError(file: string, error: unknown): void {
  console.error(`dsh-paseo/antigravity: could not read usage from ${path.basename(file)}`, error);
}

function canFallbackToPrevious(
  previous: ParsedConversationFile | undefined,
  observedStat: fsSync.Stats,
): previous is ParsedConversationFile {
  if (!previous || previous.partial) return false;
  if (previous.dev !== observedStat.dev || previous.ino !== observedStat.ino) return false;
  if (
    previous.birthtimeMs > 0 &&
    observedStat.birthtimeMs > 0 &&
    previous.birthtimeMs !== observedStat.birthtimeMs
  ) {
    return false;
  }
  return previous.size <= observedStat.size;
}

/**
 * Shared signature-keyed LRU cache for decoded Antigravity conversation SQLite databases.
 * Uses a single bounded `entries` map; entries carrying `partial: true` (cold-read corrupt-row
 * recovery) are never used as rollback baselines, replaced/truncated files never reuse stale cache,
 * and deterministic corrupt appends/updates after a trusted snapshot deduplicate reads/diagnostics
 * by signature while preserving the trusted snapshot's original `signature`.
 */
export class ConversationDbCache {
  private readonly maxFiles: number;
  private readonly reportError: ConversationDbErrorReporter;
  private readonly entries = new Map<string, ParsedConversationFile>();
  private readonly inFlight = new Map<string, Promise<ParsedConversationFile | null>>();

  constructor(options: number | ConversationDbCacheOptions = DEFAULT_MAX_CACHED_FILES) {
    if (typeof options === "number") {
      this.maxFiles = Math.max(1, options);
      this.reportError = defaultReportError;
    } else {
      this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_CACHED_FILES);
      this.reportError = options.onError ?? defaultReportError;
    }
  }

  private remember(key: string, entry: ParsedConversationFile): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxFiles) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
      else break;
    }
  }

  hasSignature(file: string, signature: string): boolean {
    const cached = this.entries.get(path.resolve(file));
    if (!cached) return false;
    return cached.signature === signature || (!cached.partial && cached.corruptSignature === signature);
  }

  /** Removes cached entries inside `dir` that are no longer present in `seenFiles`. */
  pruneDirectory(dir: string, seenFiles: ReadonlySet<string>): ParsedConversationFile[] {
    const prefix = path.resolve(dir) + path.sep;
    const removed: ParsedConversationFile[] = [];
    for (const [key, value] of this.entries) {
      if (key.startsWith(prefix) && !seenFiles.has(key)) {
        this.entries.delete(key);
        removed.push(value);
      }
    }
    return removed;
  }

  async read(
    file: string,
    conversationId: string,
    options?: ReadConversationOptions,
  ): Promise<ParsedConversationFile | null> {
    const key = path.resolve(file);
    let stat: fsSync.Stats | null;
    let wal: fsSync.Stats | null;
    if (options?.preStat) {
      stat = options.preStat.stat;
      wal = options.preStat.wal;
    } else {
      [stat, wal] = await Promise.all([
        fs.stat(key).catch(() => null),
        fs.stat(`${key}-wal`).catch(() => null),
      ]);
    }
    if (!stat?.isFile()) {
      this.entries.delete(key);
      return null;
    }

    const expectedSignature = conversationFileSignature(stat, wal);
    const cached = this.entries.get(key);
    if (
      cached &&
      (cached.signature === expectedSignature || (!cached.partial && cached.corruptSignature === expectedSignature))
    ) {
      // Refresh LRU recency on hit (includes unchanged partial snapshots and already-diagnosed corrupt versions).
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }

    const flightKey = `${key}\0${expectedSignature}`;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) return existingFlight;

    const task = this.loadFromDisk(key, conversationId, stat, cached).finally(() => {
      if (this.inFlight.get(flightKey) === task) this.inFlight.delete(flightKey);
    });
    this.inFlight.set(flightKey, task);
    return task;
  }

  private evictIfStale(key: string, previous: ParsedConversationFile | undefined, fallback: ParsedConversationFile | null): void {
    if (!fallback && previous && this.entries.get(key) === previous) {
      this.entries.delete(key);
    }
  }

  private async loadFromDisk(
    key: string,
    conversationId: string,
    observedStat: fsSync.Stats,
    previous: ParsedConversationFile | undefined,
  ): Promise<ParsedConversationFile | null> {
    const fallbackPrevious = canFallbackToPrevious(previous, observedStat) ? previous : null;
    const sqlite = await loadSqlite();
    if (!sqlite) {
      this.evictIfStale(key, previous, fallbackPrevious);
      return fallbackPrevious;
    }

    for (let attempt = 0; attempt <= WAL_SNAPSHOT_RETRY_DELAYS_MS.length; attempt += 1) {
      let opened: OpenedUsageDatabase | null = null;
      let immutableChanged = false;
      let openedFallback: ParsedConversationFile | null = fallbackPrevious;
      try {
        opened = await openUsageDatabase(sqlite, key);
        openedFallback = canFallbackToPrevious(previous, opened.stat) ? previous : null;
        const db = opened.db;

        let firstCorrupt: Error | null = null;
        const onCorrupt: CorruptRowHandler = (error) => {
          firstCorrupt ??= error;
          return openedFallback !== null;
        };

        // One read transaction keeps `gen_metadata` and `steps` mutually consistent.
        db.exec("BEGIN");
        let generations: ParsedGenerationRecord[];
        let steps: ParsedStepRecords;
        try {
          generations = readGenerationRecords(db, onCorrupt);
          steps =
            firstCorrupt && openedFallback
              ? { started: new Map(), checkpoints: [], toolSteps: [] }
              : readStepRecords(db, { onCorruptMetadata: onCorrupt });
        } finally {
          try {
            db.exec("COMMIT");
          } catch {
            // Connection may already be outside a transaction after an error.
          }
        }

        // Single immutable stability check shared by complete snapshots, partial cold reads, and corrupt rollbacks.
        if (opened.immutable) {
          const after = fsSync.statSync(key, { throwIfNoEntry: false });
          const afterWal = fsSync.statSync(`${key}-wal`, { throwIfNoEntry: false });
          if (!after || !sameFileStat(opened.stat, after) || (afterWal && afterWal.size > 0)) {
            immutableChanged = true;
            throw new WalSnapshotBusyError("Conversation changed during immutable snapshot");
          }
        }

        const verifiedSignature = conversationFileSignature(opened.stat, opened.walStat);
        if (firstCorrupt && openedFallback) {
          if (openedFallback.corruptSignature !== verifiedSignature) {
            openedFallback.corruptSignature = verifiedSignature;
            this.reportError(key, firstCorrupt);
          }
          this.remember(key, openedFallback);
          return openedFallback;
        }

        const createdAtMs = opened.stat.birthtimeMs || opened.stat.mtimeMs;
        const updatedAtMs = Math.max(opened.stat.mtimeMs, opened.walStat?.mtimeMs ?? 0);
        const generationTimes = resolveGenerationTimes(generations, steps.started, createdAtMs, updatedAtMs);
        const bounds = computeCallBounds(generationTimes, steps, updatedAtMs);
        const next: ParsedConversationFile = {
          conversationId,
          signature: verifiedSignature,
          dev: opened.stat.dev,
          ino: opened.stat.ino,
          size: opened.stat.size,
          birthtimeMs: opened.stat.birthtimeMs,
          createdAtMs,
          updatedAtMs,
          minCallAtMs: bounds.minCallAtMs,
          maxCallAtMs: bounds.maxCallAtMs,
          hasUsageCheckpoints: bounds.hasUsageCheckpoints,
          ...(firstCorrupt ? { partial: true } : {}),
          generationTimes,
          generations,
          steps,
        };
        if (firstCorrupt && previous?.signature !== verifiedSignature) {
          this.reportError(key, firstCorrupt);
        }
        this.remember(key, next);
        return next;
      } catch (error) {
        if (error instanceof WalSnapshotBusyError) {
          const delayMs = immutableChanged ? WAL_SNAPSHOT_RETRY_DELAYS_MS[attempt] : undefined;
          if (delayMs !== undefined) {
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
            continue;
          }
          if (fallbackPrevious) delete fallbackPrevious.corruptSignature;
          this.evictIfStale(key, previous, fallbackPrevious);
          return fallbackPrevious;
        }
        // Transient I/O, sqlite busy, or unexpected runtime errors must never lock out future retries.
        if (openedFallback) delete openedFallback.corruptSignature;
        this.reportError(key, error);
        this.evictIfStale(key, previous, openedFallback);
        return openedFallback;
      } finally {
        try {
          opened?.close();
        } catch {
          // Already closed.
        }
      }
    }
    if (fallbackPrevious) delete fallbackPrevious.corruptSignature;
    this.evictIfStale(key, previous, fallbackPrevious);
    return fallbackPrevious;
  }
}
