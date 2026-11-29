import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { SYSTEM_ACCOUNT_ID } from "../../shared/antigravity/contracts";
import { resolvePricingKey } from "../../shared/antigravity/pricing-defaults";
import { DAILY_HISTORY_DAYS } from "../../shared/usage";
import {
  CALENDAR_BIN_RANGES as RANGES,
  buildCalendarBins,
  findBinIndex,
  localDayKey as dayKey,
} from "../stats-bins";
import { REAL_CLI_DIR, SHARED_CLI_DIRS, dataDir } from "./paths";
import { decode, int, message, seconds, text } from "./protobuf";
import { readTranscriptHead } from "./transcriptHead";

export { buildCalendarBins };

/** Tolerance for clock skew between Paseo's turn.before timestamp and agy's step start timestamp. */
const TURN_START_SKEW_MS = 2_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  bins: AntigravityUsageBin[];
  totals: AntigravityUsageTotals;
  breakdown: {
    main: AntigravityUsageTotals;
    subagent: AntigravityUsageTotals;
  };
  models: AntigravityUsageModelRow[];
  accounts: AntigravityUsageAccountRow[];
  conversations: number;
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
  /** Injectable wall clock for tests (defaults to `Date.now`). */
  now?: () => number;
}

interface FileCache {
  conversationId: string;
  signature: string;
  lastGenIndex: number;
  generations: Generation[];
  started: Map<string, number>;
  fallback: number;
}

const SUBAGENT_MARKER = /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type SqliteModule = typeof import("node:sqlite");
let sqlite: Promise<SqliteModule | null> | null = null;

function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import("node:sqlite").catch(() => null);
  return sqlite;
}

function openSqliteReadOnly(module: SqliteModule, file: string) {
  try {
    return new module.DatabaseSync(file, { readOnly: true, timeout: 1000 });
  } catch {
    return new module.DatabaseSync(file, { timeout: 1000 });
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

  if (summariesCache && summariesCache.signature === signature) {
    if (!requested && summariesCache.fullLoaded) return summariesCache.entries;
    if (requested && requested.every((id) => summariesCache!.entries.has(id))) {
      return summariesCache.entries;
    }
  } else {
    summariesCache = { signature, fullLoaded: false, entries: new Map() };
  }

  if (Date.now() < summariesBackoffUntil) {
    return summariesCache.entries;
  }

  const module = await loadSqlite();
  if (!module) return summariesCache.entries;
  let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
  try {
    db = openSqliteReadOnly(module, file);
    const colRows = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
    const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
    if (!cols.has("conversation_id")) return summariesCache.entries;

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
      const missing = requested.filter((id) => !summariesCache!.entries.has(id));
      for (let i = 0; i < missing.length; i += 200) {
        const batch = missing.slice(i, i + 200);
        const placeholders = batch.map(() => "?").join(", ");
        const found = db
          .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...batch) as typeof rows;
        rows.push(...found);
        for (const id of batch) {
          if (!summariesCache.entries.has(id)) {
            summariesCache.entries.set(id, { title: null, workspaceName: null, parentId: null });
          }
        }
      }
    } else {
      const allRows = db.prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`).all() as typeof rows;
      rows.push(...allRows);
      summariesCache.fullLoaded = true;
    }

    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
      const workspaceName = typeof row.workspace_uris === "string" ? parseWorkspaceName(row.workspace_uris) : null;
      const parentId =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : null;
      summariesCache.entries.set(row.conversation_id, { title, workspaceName, parentId });
    }
    return summariesCache.entries;
  } catch {
    summariesBackoffUntil = Date.now() + 10_000;
    return summariesCache.entries;
  } finally {
    try {
      db?.close();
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
  record: AntigravityCallRecord,
  priced: { cost: number; priced: boolean } | null,
): void {
  totals.requests += 1;
  totals.input += record.input;
  totals.cached += record.cached;
  totals.output += record.output;
  totals.generationSeconds += record.generation;
  totals.firstTokenSeconds += record.firstToken;
  if (priced?.priced) {
    totals.cost += priced.cost;
    totals.pricedRequests += 1;
  }
}

interface AccountSpan {
  accountId: string;
  since: number;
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
  private readonly now: () => number;

  private readonly files = new Map<string, FileCache>();
  private readonly subagentFlags = new Map<string, LineageCacheEntry>();
  private readonly swarmMemberCache = new Map<string, { mtimeMs: number; size: number; members: string[] }>();
  /** Span-based per-conversation account attribution with reorder watermark. */
  private readonly conversationAccounts = new Map<string, { spans: AccountSpan[]; watermark: number }>();
  private running: Promise<AntigravityCallRecord[]> | null = null;
  private loadedAttribution = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private saveSeq = 0;
  private writing: Promise<void> = Promise.resolve();

  constructor(options?: UsageStatsReaderOptions) {
    this.cliDir = options?.cliDir ?? REAL_CLI_DIR;
    this.attributionPathOverride = options?.attributionPath ?? null;
    this.getAccountLabels = options?.getAccountLabels;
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
      for (const [conversationId, value] of Object.entries(raw)) {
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
    } catch {
      // No attribution file yet.
    }
  }

  /** Resolves the account active for `conversationId` at timestamp `at`. */
  private accountForCall(conversationId: string, at: number): string | null {
    const spans = this.conversationAccounts.get(conversationId)?.spans;
    if (!spans || spans.length === 0) return null;
    let chosen: string | null = null;
    for (const span of spans) {
      if (span.since <= at) chosen = span.accountId;
      else break;
    }
    if (chosen !== null) return chosen || null;
    const first = spans[0]!;
    if (first.accountId && first.since - TURN_START_SKEW_MS <= at) return first.accountId;
    return null;
  }

  /** Resolves the account for a call, walking up subagent / swarm parent chains when needed. */
  private accountForConversationCall(
    conversationId: string,
    at: number,
    parentById: ReadonlyMap<string, string>,
    fallbackAt?: number,
  ): string | null {
    const own = this.accountForCall(conversationId, at);
    if (own) return own;
    const visited = new Set<string>([conversationId.toLowerCase()]);
    let current = parentById.get(conversationId.toLowerCase());
    for (let depth = 0; depth < 5 && current; depth += 1) {
      const lower = current.toLowerCase();
      if (visited.has(lower)) break;
      visited.add(lower);
      const exact = this.accountForCall(current, at);
      if (exact) return exact;
      if (fallbackAt !== undefined) {
        const atSpawn = this.accountForCall(current, fallbackAt);
        if (atSpawn) return atSpawn;
      }
      current = parentById.get(lower);
    }
    return null;
  }

  /** Records the account running a conversation from `at` onward without rewriting earlier turns. */
  recordConversationAccount(conversationId: string, accountId: string, at = this.now()): void {
    if (!conversationId || !accountId || !Number.isFinite(at) || at < 0) return;
    this.loadAttribution();
    const history = this.conversationAccounts.get(conversationId);
    let watermark = history?.watermark ?? -1;
    if (at <= watermark) return;
    const observations = history?.spans ? [...history.spans] : [];
    if (observations[0]?.accountId === "" && observations[1] && at < observations[1].since) return;
    const next = observations.findIndex((point) => point.since >= at);
    const index = next < 0 ? observations.length : next;
    const replace = observations[index]?.since === at;
    if (replace && observations[index]?.accountId === accountId) return;
    observations.splice(index, replace ? 1 : 0, { accountId, since: at });
    const cutoff = Math.min(at, this.now()) - 10 * 60_000;
    const retained = observations.filter((point, i) => {
      if (point.since >= cutoff || observations[i - 1]?.accountId !== point.accountId) return true;
      watermark = Math.max(watermark, point.since);
      return false;
    });
    if (retained.length > 200) {
      const dropped = retained.splice(0, retained.length - 199, { accountId: "", since: 0 });
      watermark = Math.max(watermark, dropped[dropped.length - 1]!.since);
    }
    this.conversationAccounts.set(conversationId, { spans: retained, watermark });
    if (this.conversationAccounts.size > 2000) {
      const oldest = this.conversationAccounts.keys().next().value;
      if (oldest) this.conversationAccounts.delete(oldest);
    }
    this.scheduleSaveAttribution();
  }

  private scheduleSaveAttribution(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const body = JSON.stringify(Object.fromEntries(this.conversationAccounts));
      const file = this.attributionFile();
      const temp = `${file}.${process.pid}.${Date.now()}.${++this.saveSeq}.tmp`;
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
    }, 2000);
    this.saveTimer.unref?.();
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
    birth: number,
  ): Promise<FileCache | null> {
    const module = await loadSqlite();
    if (!module) return null;
    const previous = this.files.get(file);
    const nextGenerations = previous ? [...previous.generations] : [];
    let nextLastGenIndex = previous ? previous.lastGenIndex : -1;
    let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
    try {
      db = new module.DatabaseSync(file, { timeout: 1000 });
      db.exec("PRAGMA query_only = ON");
      const rows = db
        .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
        .all(nextLastGenIndex) as Array<{ idx: number; data: Uint8Array | null }>;
      for (const row of rows) {
        nextLastGenIndex = Math.max(nextLastGenIndex, row.idx);
        if (!row.data) continue;
        const generation = parseGeneration(new Uint8Array(row.data));
        if (generation) nextGenerations.push(generation);
      }
      const steps = db.prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL").all() as Array<{
        metadata: Uint8Array | null;
      }>;
      const started = new Map<string, number>();
      for (const step of steps) {
        const meta = decode(step.metadata ? new Uint8Array(step.metadata) : null);
        const responseId = text(message(meta, [9]), 7);
        if (!responseId) continue;
        const at = seconds(message(meta, [1]));
        if (at > 0) started.set(responseId, at * 1000);
      }
      const next: FileCache = {
        conversationId,
        signature,
        lastGenIndex: nextLastGenIndex,
        generations: nextGenerations,
        started,
        fallback: previous?.fallback ?? birth,
      };
      this.files.set(file, next);
      return next;
    } catch (error) {
      console.error(`dsh-paseo/antigravity: could not read usage from ${path.basename(file)}`, error);
      return previous ?? null;
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
  }

  private async collect(): Promise<AntigravityCallRecord[]> {
    this.loadAttribution();
    const dir = path.join(this.cliDir, SHARED_CLI_DIRS[0]);
    let names: string[] = [];
    try {
      names = (await fs.readdir(dir)).filter((name) => /^[0-9a-f-]{36}\.db$/i.test(name));
    } catch {
      return [];
    }
    const conversationIds = names.map((name) => name.slice(0, -3));
    const metaByConv = await readConversationMeta(conversationIds, this.cliDir);
    const parentById = new Map<string, string>();
    const lineageById = new Map<string, { isSubagent: boolean; parentId: string | null }>();
    const caches: Array<{ conversationId: string; cache: FileCache }> = [];
    const seen = new Set<string>();

    for (const name of names) {
      const conversationId = name.slice(0, -3);
      const file = path.join(dir, name);
      seen.add(file);
      const stat = await fs.stat(file).catch(() => null);
      if (!stat) continue;
      const wal = await fs.stat(`${file}-wal`).catch(() => null);
      const signature = `${stat.mtimeMs}:${stat.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
      let cache = this.files.get(file);
      if (!cache || cache.signature !== signature) {
        cache = (await this.readFile(file, conversationId, signature, stat.birthtimeMs || stat.mtimeMs)) ?? undefined;
      }
      if (!cache) continue;
      caches.push({ conversationId, cache });

      const lineage = await this.conversationLineage(conversationId);
      const meta = metaByConv.get(conversationId);
      const parentId = lineage.parentId ?? meta?.parentId ?? null;
      lineageById.set(conversationId, { isSubagent: lineage.isSubagent || Boolean(parentId), parentId });
      if (parentId) parentById.set(conversationId.toLowerCase(), parentId);
    }

    // Also link swarm workers discovered via parent conversations' `swarm/members.json`.
    for (const { conversationId } of caches) {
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

    const records: AntigravityCallRecord[] = [];
    for (const { conversationId, cache } of caches) {
      const lineage = lineageById.get(conversationId);
      const isSubagent = lineage?.isSubagent === true;
      const meta = metaByConv.get(conversationId);
      let last = cache.fallback;
      for (const generation of cache.generations) {
        const at = (generation.responseId && cache.started.get(generation.responseId)) || last;
        last = at;
        const accountId = this.accountForConversationCall(conversationId, at, parentById, cache.fallback);
        records.push({
          at,
          conversationId,
          isSubagent,
          accountId,
          title: meta?.title ?? null,
          workspaceName: meta?.workspaceName ?? null,
          modelId: generation.modelId,
          label: generation.label,
          pricingKey: generation.pricingKey,
          input: generation.input,
          cached: generation.cached,
          output: generation.output,
          firstToken: generation.firstToken,
          generation: generation.generation,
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
    return records;
  }

  /** Normalized per-call records across all local Antigravity conversation databases. */
  allRecords(): Promise<AntigravityCallRecord[]> {
    this.running ??= this.collect().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Map of accountId -> display label (including `"default"` -> System sign-in). */
  accountLabels(): Record<string, string> {
    this.loadAttribution();
    const labels: Record<string, string> = {
      [SYSTEM_ACCOUNT_ID]: "System sign-in",
      ...(this.getAccountLabels ? this.getAccountLabels() : {}),
    };
    for (const history of this.conversationAccounts.values()) {
      for (const span of history.spans) {
        if (span.accountId && !(span.accountId in labels)) {
          labels[span.accountId] = span.accountId;
        }
      }
    }
    return labels;
  }

  /** Map of pricingKey → display label for models observed in local conversation databases. */
  async seenPricingModels(): Promise<Map<string, string>> {
    const records = await this.allRecords();
    const seen = new Map<string, string>();
    for (const record of records) {
      if (!seen.has(record.pricingKey)) {
        seen.set(record.pricingKey, record.label.replace(/\s*\([^()]+\)\s*$/, "").trim() || record.label);
      }
    }
    return seen;
  }

  /** Time-windowed Antigravity usage summary priced via an injected dual-currency pricer callback. */
  async querySummary(
    filter: AntigravitySummaryFilter,
    pricer?: AntigravityPricerCallback,
    labelOf?: (accountId: string) => string,
  ): Promise<AntigravityUsageSummary> {
    const { range, scope = "all", accountId, model } = filter;
    const { binMs } = RANGES[range];
    const now = this.now();
    const windows = buildCalendarBins(now, range);
    const firstStart = windows[0]!.start;
    const windowEnd = windows[windows.length - 1]!.end;
    const lastEnd = Math.max(windowEnd, now + 60_000);
    const bins: AntigravityUsageBin[] = windows.map((window) => ({
      start: window.start,
      end: window.end,
      ...emptyTotals(),
    }));
    const totals = emptyTotals();
    const breakdown = { main: emptyTotals(), subagent: emptyTotals() };
    const models = new Map<string, { totals: AntigravityUsageTotals; pricingKey: string }>();
    const accounts = new Map<string, { totals: AntigravityUsageTotals; conversations: Set<string> }>();
    const conversationSet = new Set<string>();
    const knownLabels = this.accountLabels();
    const resolveLabel = labelOf ?? ((id: string) => knownLabels[id] ?? id);

    const records = await this.allRecords();
    for (const record of records) {
      if (range === "today") {
        if (record.at < firstStart || record.at >= windowEnd) continue;
      } else if (record.at < firstStart || record.at > lastEnd) {
        continue;
      }

      const priced = pricer
        ? pricer(record.pricingKey, record.input, record.cached, record.output)
        : null;

      // Track per-account totals across the time range (before account/model filters so selectors stay complete).
      if (record.accountId && (scope === "all" || (scope === "subagent") === record.isSubagent)) {
        let entry = accounts.get(record.accountId);
        if (!entry) {
          entry = { totals: emptyTotals(), conversations: new Set() };
          accounts.set(record.accountId, entry);
        }
        add(entry.totals, record, priced);
        entry.conversations.add(record.conversationId);
      }

      if (accountId && record.accountId !== accountId) continue;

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

      if (model && record.label !== model && record.pricingKey !== model && record.modelId !== model) continue;

      const index = findBinIndex(windows, record.at);
      if (index >= 0) add(bins[index]!, record, priced);
      else if (record.at >= windows[windows.length - 1]!.start) add(bins[bins.length - 1]!, record, priced);
      add(totals, record, priced);
      conversationSet.add(record.conversationId);
    }

    return {
      range,
      binMs,
      bins,
      totals,
      breakdown,
      models: [...models.entries()]
        .map(([label, entry]) => ({ label, pricingKey: entry.pricingKey, ...entry.totals }))
        .sort((left, right) => right.requests - left.requests),
      accounts: [...accounts.entries()]
        .map(([id, value]) => ({
          accountId: id,
          label: resolveLabel(id),
          conversations: value.conversations.size,
          ...value.totals,
        }))
        .sort((left, right) => right.requests - left.requests),
      conversations: conversationSet.size,
      generatedAt: new Date(now).toISOString(),
    };
  }

  /** Per-day totals over the last DAILY_HISTORY_DAYS local days, priced via an injected callback. */
  async queryDaily(
    filter: AntigravityDailyFilter = {},
    pricer?: AntigravityPricerCallback,
  ): Promise<AntigravityUsageDaily> {
    const { scope = "all", accountId, model } = filter;
    const now = this.now();
    const anchor = new Date(now);
    const firstStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - (DAILY_HISTORY_DAYS - 1),
    ).getTime();
    const tomorrowStart = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1).getTime();
    const lastEnd = Math.max(tomorrowStart, now + 60_000);
    const days = new Map<string, AntigravityUsageTotals>();

    for (const record of await this.allRecords()) {
      if (record.at < firstStart || record.at > lastEnd) continue;
      if (accountId && record.accountId !== accountId) continue;
      if (scope === "main" && record.isSubagent) continue;
      if (scope === "subagent" && !record.isSubagent) continue;
      if (model && record.label !== model && record.pricingKey !== model && record.modelId !== model) continue;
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

  dispose(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }
}
