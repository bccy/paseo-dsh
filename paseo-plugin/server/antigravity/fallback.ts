import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  ACCOUNT_METADATA_KEY,
  FALLBACK_TIMELINE_KIND,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  groupForPool,
  isOrchestratorModel,
  isProbeTimedOut,
  pendingSwitchFromMetadata,
  runtimeAccountFromMetadata,
  isAntigravityProvider,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackEvent,
  type FallbackStrategy,
  type ModelQuotaPool,
  type QuotaGroup,
  type QuotaPool,
  type RoutingCandidate,
  type RoutingDecision,
  type RoutingExclusionReason,
} from "../../shared/antigravity/contracts";
import { normalizeAccountEmail, type AccountService } from "./accounts";
import type { PluginNotificationsDispatcher } from "../notifications";
import { switchAgentAccount, type PendingSwitches } from "./hooks";
import { orderedAccountIds } from "./store";
import type { PaseoApi } from "./types";

export type FailureKind = FallbackEvent["reason"];

async function awaitWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ms, undefined); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The prompt that resumes an agent after a retry or an account switch; the conversation carries the task. */
const RESUME_PROMPT = "Continue.";

const MODEL_EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i;

/**
 * Retry delays (ms) for `redirectForOpen` metadata commits when a newly created agent has not yet
 * finished ACP initialization and registered with the daemon at the first 1.5s check.
 */
const REDIRECT_RETRY_DELAYS_MS = [1500, 1500, 2000, 2000, 3000, 4000, 5000, 8000, 10_000, 15_000] as const;

/**
 * Matches two Antigravity model ids for redirect verification, treating a CLI-supplied effort-suffixed
 * id (e.g. `gemini-4-neon-high`) as the same model after Paseo splits it into base `runtimeInfo.model`
 * (`gemini-4-neon`) + `thinkingOptionId`.
 */
function sameRedirectModel(expected: string, actual: string | null): boolean {
  if (actual === expected) return true;
  if (!actual) return false;
  const strip = (id: string) =>
    id.trim().toLowerCase().replace(/^antigravity\//, "").replace(MODEL_EFFORT_SUFFIX, "");
  const baseExpected = strip(expected);
  const baseActual = strip(actual);
  return baseExpected.length > 0 && baseExpected === baseActual;
}

const CAPACITY = /\bno capacity\b|\bcapacity\b|overloaded|model.?overloaded|resource.?temporarily.?unavailable|service.?unavailable/i;
const QUOTA = /resource.?exhausted|\b429\b|quota|usage limit|rate.?limit|limit (reached|exceeded)|too many requests/i;
const AUTH = /unauthenticat|unauthori[sz]ed|\b401\b|authentication (?:required|failed)|invalid.?grant|not signed in|please sign in|sign.?in required|login required|token.*(?:expired|revoked|invalid)/i;
const TRANSIENT =
  /\b5\d\d\b|unavailable|deadline|timed? ?out|timeout|econn|etimedout|socket|network|overloaded|capacity|internal|temporar|did not initialize|exited/i;

export function classify(message: string, code?: string): FailureKind {
  const text = `${code ?? ""} ${message}`;
  // Explicit capacity/overload signals take precedence over generic 429/RESOURCE_EXHAUSTED codes.
  if (CAPACITY.test(text)) return "transient";
  if (QUOTA.test(text)) return "quota";
  if (AUTH.test(text)) return "auth";
  if (TRANSIENT.test(text)) return "transient";
  return "error";
}

function isAccountScoped(reason: FailureKind): boolean {
  return reason === "quota" || reason === "auth";
}

/**
 * Remaining fraction at or below which a quota bucket is treated as unusable.
 * Matches `reconcileStatus()`'s `> 0.01` recovery threshold so an account at e.g. 0.6%
 * (which immediately rejects real prompts with HTTP 429) is not routed new work or stuck
 * between exhausted and recovered.
 */
export const EXHAUSTED_THRESHOLD = 0.01;

/**
 * `agy acp` reports quota/auth rejections (e.g. HTTP 429) as a warning line inside a normal
 * `assistant_message` and resolves `session/prompt` with `stopReason: "end_turn"`.
 * Match only a standalone `⚠` warning line from `agy` so normal prose discussing quotas never trips it.
 */
const AGY_SOFT_FAILURE_LINE =
  /^\s*⚠\uFE0F?\s*(?:(?:individual\s+|model\s+)?quota\s+(?:reached|exceeded|exhausted)|you\s+(?:have\s+)?reached\s+(?:your|the)\s+(?:usage|quota|rate)\s+limit|rate\s+limit\s+(?:reached|exceeded)|resource[_\s]+exhausted|too\s+many\s+requests|you\s+are\s+not\s+logged\s+into\s+antigravity|authentication\s+(?:failed|required)|please\s+sign\s+in\s+to\s+antigravity)\b/i;

const RESET_IN_RE = /\bresets?\s+in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i;

/** Parses `Resets in 1h1m24s` / `Resets in 11m21s` into milliseconds, or null if absent. */
export function parseResetDelayMs(message: string): number | null {
  const match = RESET_IN_RE.exec(message);
  if (!match) return null;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = match[3] ? Number(match[3]) : 0;
  const seconds = match[4] ? Number(match[4]) : 0;
  const totalSec = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return totalSec > 0 ? totalSec * 1000 : null;
}

/**
 * Extracts a trailing `agy` soft-failure warning line (e.g. `⚠ Individual quota reached...`)
 * from an assistant/notification message, ignoring lines inside fenced code blocks.
 */
export function extractAgySoftFailureLine(text: string): string | null {
  let inFence = false;
  let lastNonEmpty: { line: string; inFence: boolean } | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      lastNonEmpty = { line: trimmed, inFence: true };
      continue;
    }
    if (trimmed.length > 0) {
      lastNonEmpty = { line: rawLine, inFence };
    }
  }
  if (!lastNonEmpty || lastNonEmpty.inFence) return null;
  return AGY_SOFT_FAILURE_LINE.test(lastNonEmpty.line) ? lastNonEmpty.line.trim() : null;
}

export interface TimelineEntryLike {
  turnId?: string;
  item?: {
    type?: string;
    kind?: string;
    text?: unknown;
    message?: unknown;
  };
}

/**
 * Inspects the tail timeline entries of a `"completed"` Antigravity turn to detect soft
 * quota/auth rejections emitted by `agy acp` as normal messages instead of JSON-RPC errors.
 */
export function extractSoftTurnFailure(
  entries: readonly TimelineEntryLike[] | null | undefined,
  turnId?: string | null,
): { message: string } | null {
  if (!entries?.length) return null;
  let scope = entries;
  if (turnId && entries.some((entry) => entry.turnId === turnId)) {
    scope = entries.filter((entry) => entry.turnId === turnId);
  } else {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.item?.type === "user_message") {
        scope = entries.slice(i + 1);
        break;
      }
    }
  }
  if (!scope.length) return null;
  // Already recorded a fallback event in this turn: never re-trigger.
  if (scope.some((entry) => entry.item?.type === "plugin" && entry.item.kind === FALLBACK_TIMELINE_KIND)) {
    return null;
  }
  for (let i = scope.length - 1; i >= 0; i -= 1) {
    const item = scope[i]?.item;
    if (!item || !item.type) continue;
    if (item.type === "plugin" || item.type === "todo" || item.type === "compaction" || item.type === "reasoning") {
      continue;
    }
    if (item.type === "error") {
      const msg = typeof item.message === "string" ? item.message.trim() : typeof item.text === "string" ? item.text.trim() : "";
      if (!msg) return null;
      const kind = classify(msg);
      return kind === "quota" || kind === "auth" ? { message: msg } : null;
    }
    if (item.type === "assistant_message" || item.type === "notification") {
      const body = typeof item.text === "string" ? item.text : typeof item.message === "string" ? item.message : "";
      const warning = extractAgySoftFailureLine(body);
      return warning ? { message: warning } : null;
    }
    // Any other terminal item (e.g. a completed tool call without trailing warning) is not a soft failure.
    return null;
  }
  return null;
}

interface TentativeCooldown {
  accountId: string;
  pool: QuotaPool;
  entry: CooldownEntry;
  /** Earlier non-account cooldown replaced by this tentative entry, restored if released while still active. */
  previous?: CooldownEntry;
}

type ResumeState = "idle" | "sending" | "sent" | "running";

interface Chain {
  /** Retries spent on the current account. */
  attempts: number;
  /** Accounts this failure chain already ran on. */
  tried: Set<string>;
  /** True once this chain switched to a backup account to probe a non-account error. */
  probedFallback?: boolean;
  /** Unconfirmed cooldown created on the first account; cleared/restored if the fallback probe fails. */
  tentative?: TentativeCooldown;
  /** Generation of the active failure handler currently owning this chain. */
  ownerGen?: number;
  /** Distinguishes automated resume() turns from manual user messages. */
  resumeState: ResumeState;
}

interface CooldownEntry {
  until: number;
  reason: FailureKind;
  setAt: number;
  /** Remaining quota fraction observed when cooldown was set, or -1 if unknown/non-quota. */
  baselineScore: number;
  /** Per-bucket quota snapshot for `unknown` pool recovery detection. */
  baseline?: Map<string, { fraction: number | null; reset: number }>;
}

function quotaSnapshot(groups: readonly QuotaGroup[] | null) {
  const buckets = new Map<string, { fraction: number | null; reset: number }>();
  for (const group of groups ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled) continue;
      const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
      buckets.set(`${group.name}\0${bucket.id}`, {
        fraction: bucket.remainingFraction,
        reset: Number.isFinite(at) ? at : Infinity,
      });
    }
  }
  return buckets;
}
type AccountCooldownState = Partial<Record<QuotaPool, CooldownEntry>>;

export interface ModelSupport {
  supportsModel(accountId: string, model: string | null | undefined): boolean | null;
  ensureModelSupport?(accountId: string, model: string | null | undefined): Promise<boolean | null>;
  isCatalogFresh?(accountId: string): boolean;
  effectiveModelsForAccount?(accountId: string): Promise<{ planner: string | null; executor: string | null }>;
  cachedEffectiveModelsForAccount?(accountId: string): { planner: string | null; executor: string | null };
}

/**
 * `PendingSwitches` helper set used by the local `hooks.ts` and upstream v0.4.0. The local DSH
 * build ships a different subset (it lacks `deferFailure`/`isRequestInvalid`/`clearFailedRedirects`
 * and keeps `hasPendingOrActive`/`isManual`), so every call site probes the capability first.
 */
type PendingSwitchesCompat = PendingSwitches &
  Partial<{
    effectiveAccountId(
      agentId: string,
      metadata: Readonly<Record<string, unknown>>,
      paseo?: PaseoApi,
    ): string;
    deferFailure(agentId: string, callback: (accountId: string, historical: boolean) => void): boolean;
    isRequestInvalid(agentId: string, requestId: string): boolean;
    clearFailedRedirects(accountId?: string): boolean;
    hasPendingOrActive(agentId: string): boolean;
    isManual(agentId: string): boolean;
    wasDeferredForTurn(agentId: string, turnId?: string | null): boolean;
  }>;

/**
 * Account-service helpers added by upstream v0.4.0. They are optional here so this module still
 * type-checks and runs against the local service snapshot while `accounts.ts` is being ported.
 */
type AccountServiceCompat = AccountService &
  Partial<{
    knownStatus(accountId: string): AccountSummary["status"];
    cachedAccountsSnapshot(): readonly AccountSummary[];
    currentRevision(): number;
    hasSignInFile(accountId: string): Promise<boolean>;
    workspaceDefaultFor(workspaceId: string | null | undefined): string | null;
    isUnsafe(accountId: string): boolean;
    isRemoving(accountId: string): boolean;
    lastProbeTimedOut(accountId: string): boolean;
    assertAccountOpenable(accountId: string): void;
  }>;

interface ResolvedPoolSpec {
  /** Union of all candidate pools (used conservatively during failure verification). */
  pools: ModelQuotaPool[];
  /** Pools explicitly configured by the model or Orchestrator planner/executor settings. */
  explicitPools: ModelQuotaPool[];
  isOrchestrator: boolean;
  unknownOrchestratorRole: boolean;
}

export { groupForPool };

/** Earliest reset among exhausted buckets in the target pool, else null. When `now` is given, ignores already-elapsed timestamps. */
export function resetOfExhausted(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool,
  now?: number,
): number | null {
  const group = groupForPool(groups, pool);
  let earliest: number | null = null;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > EXHAUSTED_THRESHOLD) continue;
    const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    if (!Number.isFinite(at)) continue;
    if (now !== undefined && at <= now) continue;
    if (earliest === null || at < earliest) earliest = at;
  }
  return earliest;
}

/** True when a known quota says the account cannot serve the next request for `pool`. When `now` is given, ignores expired reset windows. */
export function exhausted(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool,
  now?: number,
): boolean {
  const group = groupForPool(groups, pool);
  return (group?.buckets ?? []).some((bucket) => {
    if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > EXHAUSTED_THRESHOLD) {
      return false;
    }
    if (now !== undefined) {
      const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
      if (Number.isFinite(at) && at <= now) return false;
    }
    return true;
  });
}

/** True when any active quota bucket carries a reset timestamp that has already passed (cached quota is stale). */
export function hasExpiredReset(groups: readonly QuotaGroup[] | null, now = Date.now()): boolean {
  for (const group of groups ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !bucket.resetTime) continue;
      const at = Date.parse(bucket.resetTime);
      if (Number.isFinite(at) && at <= now) return true;
    }
  }
  return false;
}

/** Minimum remaining fraction (0..1) across active buckets of `pool` (or all pools when null), or -1 when unknown. */
function poolRemainingScore(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  const targetGroups = pool ? (groupForPool(groups, pool) ? [groupForPool(groups, pool)!] : []) : (groups ?? []);
  const fractions: number[] = [];
  for (const group of targetGroups) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || bucket.remainingFraction === null) continue;
      const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
      if (Number.isFinite(at) && at <= now && bucket.remainingFraction <= EXHAUSTED_THRESHOLD) continue;
      fractions.push(bucket.remainingFraction);
    }
  }
  if (!fractions.length) return -1;
  return Math.min(...fractions);
}

/** Earliest future reset timestamp among active buckets of `pool` (or all pools when null), or Infinity when unknown. */
function poolSoonestReset(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  const targetGroups = pool ? (groupForPool(groups, pool) ? [groupForPool(groups, pool)!] : []) : (groups ?? []);
  let soonest = Infinity;
  for (const group of targetGroups) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !bucket.resetTime) continue;
      const at = Date.parse(bucket.resetTime);
      if (Number.isFinite(at) && at > now && at < soonest) soonest = at;
    }
  }
  return soonest;
}

export class FallbackController {
  private readonly chains = new Map<string, Chain>();
  /** Account id → active cooldowns (whole account or per quota pool). */
  private readonly cooldowns = new Map<string, AccountCooldownState>();
  /** Per-agent pending retry timer, canceled when a new turn starts or completes. */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  /** Agents that entered `agent.turn.before` and have not yet settled in `agent.turn.after`. */
  private readonly activeTurns = new Set<string>();
  private readonly latestTurn = new Map<string, string>();
  private readonly turnGen = new Map<string, number>();
  /** Serialized background failure-processing queues per agent so turn.after returns immediately. */
  private readonly backgroundWork = new Map<string, Promise<void>>();
  /** Deferred timeline records for opens redirected by the preemptive low-quota switch. */
  private readonly redirects = new Map<
    string,
    { timer?: NodeJS.Timeout; waitingForAgent?: boolean; triggerNow?: () => void }
  >();
  private sequence = 0;
  private fallbackEpoch = 0;
  private disposed = false;
  private noteSeq = 0;
  private readonly pending: PendingSwitchesCompat;

  constructor(
    private readonly service: AccountServiceCompat,
    pending: PendingSwitches,
    private readonly models?: ModelSupport,
    private readonly notifications?: PluginNotificationsDispatcher,
  ) {
    this.pending = pending as PendingSwitchesCompat;
    // Fake/partial account services (unit tests, early bootstrap) may not implement these yet.
    this.service.setCooldownProvider?.((accountId) => this.cooldownsOf(accountId));
    this.service.setDefaultResolver?.((accounts, strategy) => this.pickBestSync(accounts, null, strategy));
  }

  /** Runs async per-agent post-turn work in the same FIFO queue as failure handling so turn.after returns immediately. */
  enqueueAgentWork(agentId: string, task: () => Promise<void>, onError?: (error: unknown) => void): void {
    this.enqueueBackground(
      agentId,
      task,
      onError ?? ((error) => console.error(`dsh-paseo/antigravity: background work for ${agentId} failed`, error)),
    );
  }

  private enqueueBackground(agentId: string, task: () => Promise<void>, onError: (error: unknown) => void): void {
    const previous = this.backgroundWork.get(agentId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => {
        if (this.disposed) return;
        return task();
      })
      .catch(onError);
    this.backgroundWork.set(agentId, next);
    void next.finally(() => {
      if (this.backgroundWork.get(agentId) === next) this.backgroundWork.delete(agentId);
    });
  }

  /** Active (non-expired) cooldown entries for an account. */
  cooldownsOf(accountId: string): AccountCooldown[] {
    const entry = this.cooldowns.get(accountId);
    if (!entry) return [];
    const now = Date.now();
    const active: AccountCooldown[] = [];
    for (const pool of ["all", "unknown", "gemini", "argon", "third-party"] as const) {
      const item = entry[pool];
      if (!item) continue;
      if (item.until <= now) {
        delete entry[pool];
        continue;
      }
      active.push({ pool, reason: item.reason, until: new Date(item.until).toISOString() });
    }
    if (!active.length) this.cooldowns.delete(accountId);
    return active;
  }

  private activeCooldown(accountId: string, pool: QuotaPool | null): CooldownEntry | null {
    pool ??= "unknown";
    const entry = this.cooldowns.get(accountId);
    if (!entry) return null;
    const now = Date.now();
    if (entry.all) {
      if (entry.all.until > now) return entry.all;
      delete entry.all;
    }
    const pooled = entry[pool];
    if (pooled) {
      if (pooled.until > now) return pooled;
      delete entry[pool];
    }
    if (!Object.keys(entry).length) this.cooldowns.delete(accountId);
    return null;
  }

  private setCooldown(
    accountId: string,
    pool: QuotaPool,
    until: number,
    reason: FailureKind,
    baselineScore = -1,
  ): CooldownEntry {
    const entry = this.cooldowns.get(accountId) ?? {};
    const item: CooldownEntry = {
      until,
      reason,
      setAt: Date.now(),
      baselineScore,
      baseline: pool === "unknown" && reason === "quota"
        ? quotaSnapshot(this.service.knownQuota(accountId))
        : undefined,
    };
    entry[pool] = item;
    this.cooldowns.set(accountId, entry);
    this.service.notifyChange();
    return item;
  }

  /**
   * Sets a tentative non-account cooldown unless a stronger or account-scoped cooldown already covers
   * this account/pool. Returns undefined when an existing stronger cooldown was left intact.
   */
  private setTentativeCooldown(
    accountId: string,
    pool: QuotaPool,
    until: number,
    reason: FailureKind,
  ): TentativeCooldown | undefined {
    const now = Date.now();
    const existingState = this.cooldowns.get(accountId);
    const existingAll = existingState?.all;
    if (existingAll && existingAll.until > now && (isAccountScoped(existingAll.reason) || existingAll.until >= until)) {
      return undefined;
    }
    const existingPool = existingState?.[pool];
    if (existingPool && existingPool.until > now && (isAccountScoped(existingPool.reason) || existingPool.until >= until)) {
      return undefined;
    }
    const previous = existingPool && existingPool.until > now ? existingPool : undefined;
    const item = this.setCooldown(accountId, pool, until, reason, -1);
    return { accountId, pool, entry: item, previous };
  }

  private clearTentativeCooldown(tentative: TentativeCooldown | undefined): void {
    if (!tentative) return;
    const entry = this.cooldowns.get(tentative.accountId);
    if (!entry || entry[tentative.pool] !== tentative.entry) return;
    if (tentative.previous && tentative.previous.until > Date.now()) {
      entry[tentative.pool] = tentative.previous;
    } else {
      delete entry[tentative.pool];
      if (!Object.keys(entry).length) this.cooldowns.delete(tentative.accountId);
    }
    this.service.notifyChange();
  }

  private dropChain(agentId: string, keepTentative = false): void {
    const chain = this.chains.get(agentId);
    if (chain) this.releaseChain(agentId, chain, undefined, keepTentative);
  }

  /** Releases a specific failure chain without dropping a newer replacement chain. */
  private releaseChain(agentId: string, chain: Chain, ownerGen?: number, keepTentative = false): void {
    if (ownerGen !== undefined && chain.ownerGen !== ownerGen) return;
    if (!keepTentative) this.clearTentativeCooldown(chain.tentative);
    if (this.chains.get(agentId) === chain) this.chains.delete(agentId);
  }

  /** Clears active cooldowns for one account (or all accounts when omitted). */
  clearCooldown(accountId?: string, clearRedirects = true): boolean {
    const clearedRedirect = clearRedirects ? this.clearFailedRedirects(accountId) : false;
    if (!accountId) {
      if (!this.cooldowns.size && !clearedRedirect) return false;
      this.cooldowns.clear();
      this.service.notifyChange();
      return true;
    }
    const removed = this.cooldowns.delete(accountId) || clearedRedirect;
    if (removed) this.service.notifyChange();
    return removed;
  }

  /** Automatically clears cooldowns that fresh account status proves have resolved. */
  reconcileStatus(accountId: string, status: AccountSummary["status"], quota: QuotaGroup[] | null, identityChanged = false): void {
    if (identityChanged || status === "signed-out") this.clearFailedRedirects(accountId);
    const entry = this.cooldowns.get(accountId);
    if (!entry) return;
    let changed = false;
    if (entry.unknown) {
      const baseline = entry.unknown.baseline;
      const reset = status === "signed-in" && baseline && [...quotaSnapshot(quota)].some(([key, now]) => {
        const old = baseline.get(key);
        return old && ((Date.now() >= old.reset && now.reset > old.reset + 60_000) ||
          (old.fraction !== null && now.fraction !== null && now.fraction >= old.fraction + 0.05 - Number.EPSILON));
      });
      if (status === "signed-out" || identityChanged || reset) {
        delete entry.unknown;
        changed = true;
      }
    }
    if (status === "signed-in" && entry.all?.reason === "auth") {
      delete entry.all;
      changed = true;
    }
    for (const pool of ["gemini", "argon", "third-party"] as const) {
      const item = entry[pool];
      if (status !== "signed-in" || item?.reason !== "quota") continue;
      if (exhausted(quota, pool)) continue;
      const freshScore = poolRemainingScore(quota, pool);
      if (freshScore <= EXHAUSTED_THRESHOLD) continue;
      // When a soft limit fired at a non-zero remaining fraction (e.g. 0.05), require real
      // quota recovery before clearing the cooldown instead of clearing on the same stale 0.05.
      const recovered =
        item.baselineScore >= 0
          ? freshScore > item.baselineScore + 0.05 || freshScore >= 0.5
          : true;
      if (recovered) {
        delete entry[pool];
        changed = true;
      }
    }
    if (!Object.keys(entry).length) this.cooldowns.delete(accountId);
    if (changed) this.service.notifyChange();
  }

  private cancelRetry(agentId: string): void {
    const timer = this.retryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(agentId);
    }
  }

  invalidatePreemptive(agentId: string): void {
    this.turnGen.set(agentId, ++this.sequence);
    this.cancelRetry(agentId);
  }

  /** Cancels any pending automatic retry and resets the failure chain for an agent (e.g. manual switch). */
  cancelAgent(agentId: string): void {
    this.cancelRedirect(agentId);
    this.invalidatePreemptive(agentId);
    this.dropChain(agentId);
  }

  private forgetAgent(agentId: string): void {
    this.cancelAgent(agentId);
    this.activeTurns.delete(agentId);
    this.turnGen.delete(agentId);
    this.latestTurn.delete(agentId);
  }

  /** Cancels all pending automatic retries, active failure chains, and in-flight handlers (e.g. fallback turned off). */
  cancelAllRetries(): void {
    this.fallbackEpoch += 1;
    for (const agentId of this.redirects.keys()) this.cancelRedirect(agentId);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const chain of this.chains.values()) this.clearTentativeCooldown(chain.tentative);
    this.chains.clear();
  }

  private cancellation(agentId: string) {
    // Reserve an identity even for an agent first observed at turn.after.
    if (!this.turnGen.has(agentId)) this.turnGen.set(agentId, ++this.sequence);
    const gen = this.turnGen.get(agentId);
    const epoch = this.fallbackEpoch;
    return () =>
      this.disposed ||
      this.turnGen.get(agentId) !== gen ||
      this.fallbackEpoch !== epoch ||
      !this.service.fallbackSettings().enabled;
  }

  private clearFailedRedirects(accountId?: string): boolean {
    return this.pending.clearFailedRedirects?.(accountId) === true;
  }

  private isRequestInvalid(agentId: string, requestId: string): boolean {
    return this.pending.isRequestInvalid?.(agentId, requestId) === true;
  }

  private pendingEffectiveAccountId(
    agentId: string,
    metadata: Readonly<Record<string, unknown>>,
    paseo: PaseoApi,
  ): string {
    return this.pending.effectiveAccountId?.(agentId, metadata, paseo) ?? accountIdFromMetadata(metadata);
  }

  /**
   * Upstream hooks lets a queued manual switch claim the failure callback; the local hooks build has
   * no such callback, so it yields while a manual or pending switch owns the agent instead.
   */
  private deferFailure(agentId: string, callback: (accountId: string, historical: boolean) => void): boolean {
    if (typeof this.pending.deferFailure === "function") {
      return this.pending.deferFailure(agentId, callback) === true;
    }
    return this.pending.hasPendingOrActive?.(agentId) === true || this.pending.isManual?.(agentId) === true;
  }

  /**
   * Upstream v0.4.0 hooks run failure handling on the shared per-agent background queue so the
   * notification hook returns immediately; the local hooks build has no deferred-failure callback,
   * so it keeps the original inline processing (same behavior the local build always had).
   */
  private get deferredFailureCallbacks(): boolean {
    return typeof this.pending.deferFailure === "function";
  }

  /**
   * The local hooks build handles failures inline (the hook itself awaits), while upstream v0.4.0
   * runs the same work on a background queue. Inline mode must never await slow/hung CLI probes:
   * failover has to stay immediate and bounded, exactly like the pre-v0.4.0 local build.
   */
  private get inlineFailureHandling(): boolean {
    return typeof this.pending.deferFailure !== "function";
  }

  /** True when a manual/pending switch owns this agent and failure handling must yield to it. */
  private shouldYieldToPendingSwitch(agentId: string, turnId?: string | null): boolean {
    return (
      this.pending.hasPendingOrActive?.(agentId) === true ||
      this.pending.isManual?.(agentId) === true ||
      this.pending.wasDeferredForTurn?.(agentId, turnId) === true
    );
  }

  private knownStatusOf(accountId: string): AccountSummary["status"] | null {
    if (typeof this.service.knownStatus === "function") return this.service.knownStatus(accountId);
    return this.cachedAccounts().find((entry) => entry.id === accountId)?.status ?? null;
  }

  private async hasSignInFileOf(accountId: string): Promise<boolean> {
    if (typeof this.service.hasSignInFile !== "function") return true;
    return this.service.hasSignInFile(accountId).catch(() => false);
  }

  private cachedAccounts(): readonly AccountSummary[] {
    return this.service.cachedAccountsSnapshot?.() ?? [];
  }

  private currentRevisionValue(): number {
    return this.service.currentRevision?.() ?? 0;
  }

  private isRemovingAccount(accountId: string): boolean {
    return this.service.isRemoving?.(accountId) === true;
  }

  private workspaceDefaultFor(workspaceId?: string | null): string | null {
    return this.service.workspaceDefaultFor?.(workspaceId) ?? null;
  }

  private labelOf(accountId: string): string {
    const labelOf = this.service.labelOf as ((id: string) => string) | undefined;
    return typeof labelOf === "function" ? labelOf.call(this.service, accountId) : accountId;
  }

  register(
    server: PluginServerContext,
    options?: { onContext?: (ctx: PluginHandlerContext) => void },
  ): () => void {
    const removers: Array<() => void> = [
      this.service.onStatusUpdated(({ accountId, status, quota, identityChanged }) => {
        this.reconcileStatus(accountId, status, quota, identityChanged);
      }),
      server.addHook("agent.turn.before", async ({ agent, turnId }, ctx) => {
        options?.onContext?.(ctx);
        if (!isAntigravityProvider(agent.provider)) return this.forgetAgent(agent.id);
        this.invalidatePreemptive(agent.id);
        this.redirects.get(agent.id)?.triggerNow?.();
        this.activeTurns.add(agent.id);
        if (turnId) this.latestTurn.set(agent.id, turnId);
        else this.latestTurn.delete(agent.id);
        const chain = this.chains.get(agent.id);
        if (chain) {
          if (chain.resumeState === "sending" || chain.resumeState === "sent") {
            chain.resumeState = "running";
          } else {
            // A fresh user-initiated turn cancels any previous failure chain and tentative cooldown.
            this.dropChain(agent.id);
          }
        }
      }),
      server.addHook("agent.archive.after", async ({ agent }, ctx) => {
        options?.onContext?.(ctx);
        this.forgetAgent(agent.id);
      }),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, ctx) => {
        options?.onContext?.(ctx);
        const { paseo } = ctx;
        const provider = agent.provider;
        if (!isAntigravityProvider(provider)) return this.forgetAgent(agent.id);
        const turnModel = "model" in agent && (typeof agent.model === "string" || agent.model === null)
          ? agent.model : undefined;
        const latestTurn = this.latestTurn.get(agent.id);
        if (turnId && latestTurn && turnId !== latestTurn) return;
        const resumeInFlight = this.chains.get(agent.id)?.resumeState;
        const hadActiveTurn =
          this.activeTurns.delete(agent.id) || resumeInFlight === "sending" || resumeInFlight === "sent";
        // Out-of-turn failures (no turnId and no active turn) must never invalidate an in-flight
        // failure handler, cancel an armed retry timer, or send `Continue.` to resume an old task.
        if (outcome.kind === "failed" && !turnId && !hadActiveTurn) {
          const errorText = `${outcome.error.code ?? ""} ${outcome.error.message}`;
          const outOfTurnReason = classify(outcome.error.message, outcome.error.code);
          if (!isAccountScoped(outOfTurnReason) && !(outOfTurnReason === "transient" && (QUOTA.test(errorText) || CAPACITY.test(errorText)))) {
            return;
          }
          const epochAtFailure = this.fallbackEpoch;
          const recordOutOfTurnCooldown = async (forcedAccountId?: string) => {
            await this.service.init();
            if (!this.service.fallbackSettings().enabled || this.disposed || this.fallbackEpoch !== epochAtFailure) return;
            const accountId = forcedAccountId ?? this.pendingEffectiveAccountId(agent.id, agent.metadata, paseo);
            const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            const model = snapshot?.agent.model ?? ("model" in agent && typeof agent.model === "string" ? agent.model : null);
            await this.service.refreshOne(accountId, { skipPlan: true, timeoutMs: 10_000 }).catch(() => undefined);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            const verified = await this.verifyFailureReason(accountId, model, outOfTurnReason, errorText);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            if (!isAccountScoped(verified.reason)) return;
            this.applyAccountCooldown(accountId, model, verified, parseResetDelayMs(outcome.error.message));
          };
          const report = (error: unknown) => {
            console.error(`dsh-paseo/antigravity: out-of-turn cooldown for ${agent.id} failed`, error);
          };
          if (this.deferredFailureCallbacks) {
            if (this.deferFailure(agent.id, (id) => { this.enqueueBackground(agent.id, () => recordOutOfTurnCooldown(id), report); })) return;
            this.enqueueBackground(agent.id, () => recordOutOfTurnCooldown(), report);
          } else {
            if (this.shouldYieldToPendingSwitch(agent.id)) return;
            await recordOutOfTurnCooldown().catch(report);
          }
          return;
        }
        this.invalidatePreemptive(agent.id);
        if (outcome.kind !== "failed") {
          if (outcome.kind === "canceled") {
            // A canceled turn ends the chain and clears any tentative cooldown.
            this.dropChain(agent.id);
            return;
          }
          // `agy acp` reports quota/auth rejections (e.g. HTTP 429) as a warning line inside a normal
          // `assistant_message` and resolves `session/prompt` with `stopReason: "end_turn"`, so a
          // `completed` outcome still needs the same failure handling as a JSON-RPC error.
          if (turnId) this.latestTurn.set(agent.id, turnId);
          const softTurnId = turnId ?? null;
          const failedTurnStale = this.cancellation(agent.id);
          const ownerGen = this.turnGen.get(agent.id)!;
          const report = (error: unknown) => {
            console.error(`dsh-paseo/antigravity: soft-failure check for ${agent.id} failed`, error);
          };
          const inspectFinishedTurn = async () => {
            if (this.disposed || !this.service.fallbackSettings().enabled) {
              this.dropChain(agent.id, true);
              return;
            }
            if (this.shouldYieldToPendingSwitch(agent.id, turnId)) {
              // A manual after-turn account switch is pending, running, or already claimed this turn:
              // yield to it instead of cooling the newly switched account or racing it.
              this.dropChain(agent.id, true);
              return;
            }
            const page = await paseo.agents
              .ref(agent.id)
              .timeline.refetch({ direction: "tail", limit: 6 })
              .catch(() => null);
            if (failedTurnStale()) return;
            const soft = extractSoftTurnFailure(page?.entries, softTurnId);
            if (!soft) {
              // A completed turn confirms any tentative cooldown.
              this.dropChain(agent.id, true);
              return;
            }
            const settings = this.service.fallbackSettings();
            if (!settings.enabled || failedTurnStale()) return;
            const model = turnModel === undefined ? page?.agent?.model ?? null : turnModel;
            const accountId = this.pendingEffectiveAccountId(agent.id, agent.metadata, paseo);
            await this.handleFailure(
              paseo,
              agent.id,
              accountId,
              model,
              soft,
              settings.retries,
              settings.strategy,
              null,
              provider,
              failedTurnStale, softTurnId, false, false, ownerGen,
            );
          };
          // Dispatch asynchronously on the shared per-agent queue (upstream hooks) so this notification
          // hook returns immediately and never hits Paseo's 30s hook timeout; the local hooks build
          // preserves its original inline soft-failure handling.
          if (this.deferredFailureCallbacks) this.enqueueBackground(agent.id, inspectFinishedTurn, report);
          else await inspectFinishedTurn().catch(report);
          return;
        }
        if (turnId) this.latestTurn.set(agent.id, turnId);
        const failedTurnStale = this.cancellation(agent.id);
        const ownerGen = this.turnGen.get(agent.id)!;
        const failedTurnId = turnId ?? this.latestTurn.get(agent.id) ?? null;
        const processFailure = async (forcedAccountId: string | undefined, deferred: boolean, historical = false) => {
          await this.service.init();
          const settings = this.service.fallbackSettings();
          if (!settings.enabled || this.disposed || (!deferred && failedTurnStale())) return;
          const accountId = forcedAccountId ?? this.pendingEffectiveAccountId(agent.id, agent.metadata, paseo);
          const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
          if (this.disposed || !this.service.fallbackSettings().enabled || (!deferred && failedTurnStale())) return;
          const model = turnModel === undefined ? snapshot?.agent.model ?? null : turnModel;
          const metadata = snapshot?.agent.metadata ?? agent.metadata;
          const queued = pendingSwitchFromMetadata(metadata);
          await this.handleFailure(
            paseo,
            agent.id,
            accountId,
            model,
            outcome.error,
            settings.retries,
            settings.strategy,
            queued?.requestId === runtimeAccountFromMetadata(metadata)?.consumedRequestId ? null : queued,
            provider,
            failedTurnStale, failedTurnId, deferred, historical, ownerGen,
          );
        };
        const report = (error: unknown) => {
          console.error(`dsh-paseo/antigravity: fallback for ${agent.id} failed`, error);
        };
        // Dispatch asynchronously on the shared per-agent queue (after hooks' recordTurn) so this
        // notification hook returns immediately and never hits Paseo's 30s hook timeout.
        if (this.deferredFailureCallbacks) {
          if (this.deferFailure(agent.id, (id, historical) => { this.enqueueBackground(agent.id, () => processFailure(id, true, historical), report); })) return;
          this.enqueueBackground(agent.id, () => processFailure(undefined, false), report);
          return;
        }
        // Local hooks build: keep the original inline processing (a deferred manual switch yields first).
        if (this.shouldYieldToPendingSwitch(agent.id, turnId)) {
          this.dropChain(agent.id);
          return;
        }
        await processFailure(undefined, false).catch(report);
      }),
    ];
    return () => {
      for (const remove of removers) remove();
    };
  }

  /**
   * Resolves the quota pools drawn by `model`. `agy acp` ignores settings.json orchestrator roles
   * and always uses the Orchestrator model's built-in roles, so Orchestrator models always use the
   * built-in unknown-roles pool specification.
   */
  private poolSpec(model: string | null | undefined): ResolvedPoolSpec {
    if (!model?.trim()) {
      return { pools: [], explicitPools: [], isOrchestrator: false, unknownOrchestratorRole: false };
    }
    if (!isOrchestratorModel(model)) {
      const pool = quotaPoolForModel(model);
      return { pools: [pool], explicitPools: [pool], isOrchestrator: false, unknownOrchestratorRole: false };
    }
    return {
      pools: ["gemini", "third-party"],
      explicitPools: [],
      isOrchestrator: true,
      unknownOrchestratorRole: true,
    };
  }

  private emailOfAccount(
    id: string,
    snapshotById?: ReadonlyMap<string, AccountSummary>,
    options?: { includeSignedOut?: boolean },
  ): string | null {
    const summary = snapshotById?.get(id);
    if (summary && (options?.includeSignedOut || summary.status !== "signed-out")) {
      const fromSummary = normalizeAccountEmail(summary.email);
      if (fromSummary) return fromSummary;
    }
    return this.service.normalizedEmailOf?.(id, options) ?? null;
  }

  /**
   * Collects last-known normalized emails for the failing/current/already-tried side of fallback
   * routing (ignoring signed-out status so an auth-failed account still excludes duplicate slots).
   */
  private collectExcludedEmails(
    currentId: string | undefined,
    tried: ReadonlySet<string>,
    snapshotById?: ReadonlyMap<string, AccountSummary>,
  ): Set<string> {
    const excluded = new Set<string>();
    const add = (id: string) => {
      const email = this.emailOfAccount(id, snapshotById, { includeSignedOut: true });
      if (email) excluded.add(email);
    };
    if (currentId) add(currentId);
    for (const id of tried) add(id);
    return excluded;
  }

  private matchesExcludedEmail(account: AccountSummary, excludedEmails: ReadonlySet<string>): boolean {
    if (excludedEmails.size === 0 || account.status === "signed-out") return false;
    const email = normalizeAccountEmail(account.email) ?? this.service.normalizedEmailOf?.(account.id) ?? null;
    return email !== null && excludedEmails.has(email);
  }

  /**
   * Combined quota + cooldown gating for launching/switching onto `accountId` under `spec`.
   * - Explicit role pools block if ANY explicit pool is cooling down or exhausted.
   * - Unknown agy default roles inspect every candidate pool (preferring pools present in the account's
   *   quota groups or currently cooling down) and combine exhaustion + cooldown per pool: the account is
   *   blocked iff NO candidate pool remains both non-exhausted and non-cooling.
   */
  private gatingProblem(
    accountId: string,
    quota: readonly QuotaGroup[] | null,
    spec: ResolvedPoolSpec,
  ): { kind: "cooldown" | "exhausted"; reason: FailureKind } | null {
    if (!spec.pools.length) {
      const cooling = this.activeCooldown(accountId, null);
      return cooling ? { kind: "cooldown", reason: cooling.reason } : null;
    }
    if (!spec.isOrchestrator) {
      const pool = spec.pools[0]!;
      const cooling = this.activeCooldown(accountId, pool);
      if (cooling) return { kind: "cooldown", reason: cooling.reason };
      if (exhausted(quota, pool)) return { kind: "exhausted", reason: "quota" };
      return null;
    }
    const unknownCooling = this.activeCooldown(accountId, "unknown");
    if (unknownCooling) return { kind: "cooldown", reason: unknownCooling.reason };
    for (const pool of spec.explicitPools) {
      const cooling = this.activeCooldown(accountId, pool);
      if (cooling) return { kind: "cooldown", reason: cooling.reason };
      if (exhausted(quota, pool)) return { kind: "exhausted", reason: "quota" };
    }
    if (spec.unknownOrchestratorRole) {
      const observedPools = quota
        ? spec.pools.filter((pool) => groupForPool(quota, pool) !== null || this.activeCooldown(accountId, pool) !== null)
        : spec.pools;
      const checkPools = observedPools.length > 0 ? observedPools : spec.pools;
      let firstCooldown: CooldownEntry | null = null;
      let anyExhausted = false;
      let anyAvailable = false;
      for (const pool of checkPools) {
        const cooling = this.activeCooldown(accountId, pool);
        const drained = exhausted(quota, pool);
        if (cooling) firstCooldown ??= cooling;
        if (drained) anyExhausted = true;
        if (!cooling && !drained) anyAvailable = true;
      }
      if (!anyAvailable) {
        if (anyExhausted) return { kind: "exhausted", reason: "quota" };
        if (firstCooldown) return { kind: "cooldown", reason: firstCooldown.reason };
      }
    }
    return null;
  }

  /** Effective remaining fraction (0..1, or -1 if unknown) for scoring and proactive switches. */
  private scoreForSpec(accountId: string, quota: readonly QuotaGroup[] | null, spec: ResolvedPoolSpec): number {
    if (!spec.pools.length) return poolRemainingScore(quota, null);
    if (!spec.isOrchestrator) return poolRemainingScore(quota, spec.pools[0]!);
    if (spec.explicitPools.length > 0) {
      const scores = spec.explicitPools.map((pool) => poolRemainingScore(quota, pool));
      if (scores.every((s) => s < 0)) return -1;
      const known = scores.filter((s) => s >= 0);
      return Math.min(...known);
    }
    // Both roles use agy's unknown default: score only by currently non-cooling candidate pools
    // so a cooling pool with high remaining quota cannot inflate an account's rank.
    const usablePools = spec.pools.filter((pool) => this.activeCooldown(accountId, pool) === null);
    const targetPools = usablePools.length > 0 ? usablePools : spec.pools;
    return Math.max(...targetPools.map((pool) => poolRemainingScore(quota, pool)));
  }

  private soonestResetForSpec(accountId: string, quota: readonly QuotaGroup[] | null, spec: ResolvedPoolSpec): number {
    if (!spec.pools.length) return poolSoonestReset(quota, null);
    if (!spec.isOrchestrator) return poolSoonestReset(quota, spec.pools[0]!);
    const targetPools =
      spec.explicitPools.length > 0
        ? spec.explicitPools
        : (() => {
            const usable = spec.pools.filter((pool) => this.activeCooldown(accountId, pool) === null);
            return usable.length > 0 ? usable : spec.pools;
          })();
    return Math.min(...targetPools.map((pool) => poolSoonestReset(quota, pool)));
  }

  private displayPoolForSpec(spec: ResolvedPoolSpec): QuotaPool {
    if (!spec.pools.length) return "gemini";
    if (!spec.isOrchestrator) return spec.pools[0]!;
    if (spec.explicitPools.length === 1 && !spec.unknownOrchestratorRole) return spec.explicitPools[0]!;
    return "unknown";
  }

  /** Cross-checks text classification against authoritative fresh account status and quota. */
  private async verifyFailureReason(
    accountId: string,
    model: string | null | undefined,
    initial: FailureKind,
    errorText = "",
  ): Promise<{ reason: FailureKind; exhaustedPools: ModelQuotaPool[]; isOrchestrator: boolean }> {
    const status = this.knownStatusOf(accountId);
    const quota = this.service.knownQuota(accountId);
    const { pools, explicitPools, isOrchestrator, unknownOrchestratorRole } = this.poolSpec(model);

    const checkQuota =
      initial === "quota" || (initial === "transient" && (QUOTA.test(errorText) || CAPACITY.test(errorText)));
    if (checkQuota && status === "signed-in" && quota && pools.length > 0) {
      const exhaustedPools = pools.filter((pool) => exhausted(quota, pool));
      if (initial === "transient") {
        // Only upgrade an explicit capacity/transient 429 to quota when it can be attributed to a known
        // active role pool, or when ALL candidate pools for an unknown-role Orchestrator are exhausted.
        if (!unknownOrchestratorRole) {
          if (exhaustedPools.length > 0) return { reason: "quota", exhaustedPools, isOrchestrator };
        } else {
          const explicitExhausted = explicitPools.filter((pool) => exhausted(quota, pool));
          if (explicitExhausted.length > 0) {
            return { reason: "quota", exhaustedPools: explicitExhausted, isOrchestrator };
          }
          const presentPools = pools.filter((pool) => groupForPool(quota, pool) !== null);
          const checkPools = presentPools.length > 0 ? presentPools : pools;
          if (checkPools.every((pool) => exhausted(quota, pool))) {
            return { reason: "quota", exhaustedPools, isOrchestrator };
          }
        }
      } else {
        if (exhaustedPools.length > 0) {
          return { reason: "quota", exhaustedPools, isOrchestrator };
        }
        // Never downgrade Orchestrator 429s to transient when an underlying default role pool is unknown.
        if (isOrchestrator && unknownOrchestratorRole) {
          return { reason: "quota", exhaustedPools: [], isOrchestrator };
        }
        const allHealthy = pools.every((pool) => !exhausted(quota, pool) && poolRemainingScore(quota, pool) > 0.05);
        if (allHealthy) {
          return { reason: "transient", exhaustedPools: [], isOrchestrator };
        }
      }
    }

    if (initial === "auth") {
      if (status === "signed-out") {
        return { reason: "auth", exhaustedPools: [], isOrchestrator };
      }
      const hasToken = accountId === SYSTEM_ACCOUNT_ID || (await this.hasSignInFileOf(accountId));
      if (!hasToken) {
        return { reason: "auth", exhaustedPools: [], isOrchestrator };
      }
      if (status === "signed-in") {
        return { reason: "error", exhaustedPools: [], isOrchestrator };
      }
      // Probe returned an error/timeout while a token still exists: avoid locking the whole account for 6h.
      return { reason: "transient", exhaustedPools: [], isOrchestrator };
    }

    return { reason: initial, exhaustedPools: [], isOrchestrator };
  }

  private applyAccountCooldown(
    accountId: string,
    model: string | null,
    verified: { reason: FailureKind; exhaustedPools: ModelQuotaPool[]; isOrchestrator: boolean },
    resetDelayMs: number | null = null,
  ): void {
    const now = Date.now();
    if (verified.reason === "auth") {
      this.setCooldown(accountId, "all", now + 6 * 3_600_000, "auth");
      return;
    }
    const knownQuota = this.service.knownQuota(accountId);
    // `agy` soft warnings carry `Resets in 11m21s`; honour it before falling back to the default window.
    const fallbackUntil = () =>
      resetDelayMs !== null ? now + resetDelayMs : now + (knownQuota ? 30 * 60_000 : 10 * 60_000);
    const baselineScore = verified.reason === "quota" && model?.trim() && !verified.isOrchestrator
      ? poolRemainingScore(knownQuota, quotaPoolForModel(model))
      : -1;
    if (verified.reason === "quota" && verified.exhaustedPools.length > 0) {
      for (const pool of verified.exhaustedPools) {
        const until = resetOfExhausted(knownQuota, pool) ?? fallbackUntil();
        this.setCooldown(accountId, pool, until, "quota", baselineScore);
      }
      return;
    }
    const pool: QuotaPool =
      verified.isOrchestrator || !model?.trim() ? "unknown" : quotaPoolForModel(model);
    const until =
      verified.reason === "quota"
        ? ((pool !== "unknown" ? resetOfExhausted(knownQuota, pool) : null) ?? fallbackUntil())
        : now + 10 * 60_000;
    this.setCooldown(accountId, pool, until, verified.reason, baselineScore);
  }

  /** Chooses a higher-quota account while creating or opening a session. */
  async lowQuotaTarget(accountId: string, model?: string | null, excluded: ReadonlySet<string> = new Set()): Promise<string | null> {
    if (!model?.trim()) return null;
    const deadline = Date.now() + 1500;
    const order = () => {
      try {
        return JSON.stringify(orderedAccountIds(this.service.store.readonlyData()));
      } catch {
        // Partial/duck-typed account services (unit tests) have no store; the order then never changes.
        return "";
      }
    };
    const remaining = (id: string) => this.remainingQuota(id, model);
    for (let attempt = 0; attempt < 2; attempt++) {
      const settings = this.service.fallbackSettings();
      const score = remaining(accountId);
      if (!settings.enabled || settings.preemptiveThreshold <= 0 || score < 0 || score > settings.preemptiveThreshold) return null;
      const orderBefore = order();
      const next = await this.pickHealthyNext(accountId, new Set([accountId, ...excluded]), model, settings.strategy, {
        minScore: score + 0.05, requireKnownQuota: true, budgetMs: deadline - Date.now(), allowStaleCatalog: true,
      });
      const latest = this.service.fallbackSettings();
      if (latest.strategy !== settings.strategy || order() !== orderBefore) continue;
      const current = remaining(accountId);
      if (!next || !latest.enabled || latest.preemptiveThreshold <= 0 || current < 0 ||
          current > latest.preemptiveThreshold || remaining(next) <= current + 0.05 || !this.isEligible(next, model)) return null;
      return next;
    }
    return null;
  }

  remainingQuota(accountId: string, model?: string | null) {
    const spec = this.poolSpec(model);
    return this.scoreForSpec(accountId, this.service.knownQuota(accountId), spec);
  }

  supportsModel(accountId: string, model?: string | null): boolean {
    return !model?.trim() || this.models?.supportsModel(accountId, model) !== false;
  }

  isEligible(accountId: string, model?: string | null): boolean {
    if (this.isRemovingAccount(accountId) || this.service.lastProbeTimedOut?.(accountId)) return false;
    const hasModel = Boolean(model && model.trim());
    const spec = this.poolSpec(model);
    const quota = this.service.knownQuota(accountId);
    const store = this.service.store as unknown as
      | {
          get?: (id: string) => { unsafeDetail?: string | null; fallbackEnabled?: boolean } | null | undefined;
          readonlyData?: () => { systemFallbackEnabled?: boolean };
        }
      | undefined;
    const liveChecks = () =>
      this.knownStatusOf(accountId) !== "signed-out" &&
      this.gatingProblem(accountId, hasModel ? quota : null, spec) === null &&
      (!hasModel || this.models?.supportsModel(accountId, model) !== false);
    if (typeof store?.get !== "function") {
      // Partial/duck-typed account services (unit tests, early bootstrap) have no account store;
      // fall through to the live status/quota checks instead of blocking every account.
      return liveChecks();
    }
    const account = store.get(accountId) ?? null;
    // Partial stores used by older callers may omit these fields; absence keeps the account enabled
    // (the default in the persisted schema) instead of silently disabling every profile account.
    const enabled =
      accountId === SYSTEM_ACCOUNT_ID
        ? typeof store.readonlyData === "function"
          ? store.readonlyData().systemFallbackEnabled === true
          : this.service.fallbackSettings().enabled === true
        : account
          ? (account.unsafeDetail === null || account.unsafeDetail === undefined) &&
            (account.fallbackEnabled === undefined || account.fallbackEnabled === true) &&
            this.service.isUnsafe?.(accountId) !== true
          : false;
    return enabled === true && liveChecks();
  }

  private async handleFailure(
    paseo: PaseoApi,
    agentId: string,
    current: string,
    model: string | null,
    error: { message: string; code?: string },
    retries: number,
    strategy: FallbackStrategy,
    userPending: ReturnType<typeof pendingSwitchFromMetadata>,
    provider: string,
    failedTurnStale: () => boolean,
    failedTurnId: string | null,
    deferred: boolean,
    historical: boolean,
    ownerGen: number,
  ): Promise<void> {
    const stale = () =>
      historical ||
      failedTurnStale() ||
      !this.service.fallbackSettings().enabled ||
      (failedTurnId !== null && this.latestTurn.get(agentId) !== failedTurnId);
    const errorText = `${error.code ?? ""} ${error.message}`;
    const initialReason = classify(error.message, error.code);
    const pool = quotaPoolForModel(model);
    const fromLabel = this.labelOf(current);
    const message = error.message.slice(0, 400);
    // The failure may have changed the quota; refresh first and verify classification against live state.
    // In inline (local hooks) mode this refresh happens in the background so a slow `agy /usage` can
    // never stall the failover switch or hit Paseo's hook timeout; upstream runs it on the async queue.
    const refreshFailedAccount = () =>
      Promise.resolve(
        this.service.refreshOne(
          current,
          this.inlineFailureHandling ? { skipPlan: true } : { skipPlan: true, timeoutMs: 10_000 },
        ),
      ).catch(() => undefined);
    if (this.inlineFailureHandling) void refreshFailedAccount();
    else await refreshFailedAccount();
    const verified = await this.verifyFailureReason(current, model, initialReason, errorText);
    const reason = verified.reason;
    const accountScoped = isAccountScoped(reason);
    if (this.disposed || !this.service.fallbackSettings().enabled || (stale() && (!deferred || !accountScoped))) return;
    const existing = this.chains.get(agentId);
    let chain: Chain;
    if (!stale() && existing) {
      if (existing.resumeState !== "idle") {
        chain = existing;
        chain.resumeState = "idle";
        chain.ownerGen = ownerGen;
      } else {
        this.clearTentativeCooldown(existing.tentative);
        chain = { attempts: 0, tried: new Set<string>(), ownerGen, resumeState: "idle" };
      }
      this.chains.set(agentId, chain);
      chain.tried.add(current);
    } else if (!stale()) {
      chain = { attempts: 0, tried: new Set<string>([current]), ownerGen, resumeState: "idle" };
      this.chains.set(agentId, chain);
    } else {
      chain = { attempts: 0, tried: new Set<string>(), ownerGen, resumeState: "idle" };
    }

    const maxRetries = !accountScoped && chain.probedFallback ? 0 : retries;
    if (!stale() && !accountScoped && chain.attempts < maxRetries) {
      chain.attempts += 1;
      const attempt = chain.attempts;
      await this.note(paseo, agentId, { event: "retry", reason, from: fromLabel, to: null, attempt, retries, message });
      if (stale()) {
        this.releaseChain(agentId, chain, ownerGen);
        return;
      }
      this.scheduleRetry(agentId, attempt * 5000, () =>
        this.resume(paseo, agentId, stale, chain, ownerGen, { provider, model, accountId: current }));
      return;
    }

    // If a fallback probe account also fails with a non-account error, treat it as a session failure:
    // release any tentative cooldown on the first account and stop instead of burning more accounts.
    if (!accountScoped && chain.probedFallback) {
      this.releaseChain(agentId, chain, ownerGen);
      if (!stale()) {
        await this.note(paseo, agentId, {
          event: "exhausted",
          reason,
          from: fromLabel,
          to: null,
          attempt: chain.attempts,
          retries,
          message,
          sessionFailure: true,
        });
      }
      return;
    }

    const abortTentative = () => {
      if (chain.tentative || chain.probedFallback) this.releaseChain(agentId, chain, ownerGen);
    };
    const resetDelayMs = reason === "quota" ? parseResetDelayMs(error.message) : null;
    if (accountScoped) {
      this.applyAccountCooldown(current, model, verified, resetDelayMs);
    } else {
      const cooldownPool: QuotaPool = verified.isOrchestrator || !model?.trim() ? "unknown" : pool;
      const until =
        reason === "transient" && initialReason === "quota"
          ? Date.now() + 3 * 60_000
          : Date.now() + 10 * 60_000;
      chain.probedFallback = true;
      chain.tentative = this.setTentativeCooldown(current, cooldownPool, until, reason);
    }
    if (stale()) {
      abortTentative();
      return;
    }

    // Keep trying candidates when one fails to open (e.g. an account that lacks the agent's model).
    let preferred: string | null = null;
    if (userPending?.source === "user" && userPending.accountId !== current &&
        !this.isRequestInvalid(agentId, userPending.requestId)) {
      const id = userPending.accountId;
      if (!await this.healthOf(id, model) && (!model?.trim() || this.models?.supportsModel(id, model) !== false)) preferred = id;
      else {
        chain.tried.add(id);
        console.warn(`dsh-paseo/antigravity: queued account ${id} is unavailable for ${agentId}; trying fallback candidates`);
      }
    }
    let lastDecision: RoutingDecision | undefined;
    for (;;) {
      let next: string | null = preferred;
      let probeTimedOut = false;
      if (!next) {
        const picked = await this.pickHealthyNextDetailed(
          current,
          chain.tried,
          model,
          strategy,
          // Inline (local hooks) mode must switch immediately from already-known state; the async
          // upstream queue can afford bounded probes, the synchronous hook path cannot.
          this.inlineFailureHandling ? { skipProbe: true } : {},
        );
        next = picked.id;
        probeTimedOut = picked.timedOut;
        lastDecision = picked.decision;
      }
      preferred = null;
      if (stale()) {
        abortTentative();
        return;
      }
      if (!next) {
        this.releaseChain(agentId, chain, ownerGen);
        await this.note(paseo, agentId, {
          event: "exhausted",
          reason,
          from: fromLabel,
          to: null,
          attempt: chain.attempts,
          retries,
          message,
          ...(probeTimedOut ? { probeTimedOut: true } : {}),
          ...(lastDecision ? { decision: lastDecision } : {}),
        });
        return;
      }
      chain.tried.add(next);
      const continueOn = async (obsolete: () => boolean) => {
        if (obsolete()) {
          abortTentative();
          return;
        }
        chain.attempts = 0;
        await this.note(paseo, agentId, {
          event: "switch", reason, from: fromLabel, to: this.labelOf(next),
          attempt: 0, retries, message,
          ...(lastDecision ? { decision: lastDecision } : {}),
        });
        if (!obsolete()) await this.resume(paseo, agentId, obsolete, chain, ownerGen, { provider, model, accountId: next });
        else abortTentative();
      };
      try {
        const outcome = await switchAgentAccount(
          paseo,
          this.service,
          this.pending,
          {
            agentId,
            accountId: next,
            when: "now",
            manual: true,
            expectedCurrentAccountId: current,
            expectedModel: model,
            shouldAbort: stale,
            requireNotRunning: true,
          },
        );
        if (stale() || (outcome.result !== "switched" && outcome.result !== "scheduled")) {
          abortTentative();
          return;
        }
      } catch (switchError) {
        if (stale()) {
          abortTentative();
          return;
        }
        console.warn(
          `dsh-paseo/antigravity: fallback candidate ${next} could not take ${agentId}:`,
          switchError instanceof Error ? switchError.message : String(switchError),
        );
        continue;
      }
      await continueOn(stale);
      return;
    }
  }

  /**
   * Synchronous best-account pick from already-loaded account state (used for UI default preview).
   */
  pickBestSync(
    accounts: readonly AccountSummary[],
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
  ): string | null {
    const hasModel = Boolean(model && model.trim());
    const candidates: Array<{
      id: string;
      orderIndex: number;
      signedIn: boolean;
      isProfile: boolean;
      score: number;
      soonestReset: number;
    }> = [];
    for (let index = 0; index < accounts.length; index += 1) {
      const account = accounts[index]!;
      if (
        !account.usable ||
        !account.fallbackEnabled ||
        account.status === "signed-out" ||
        account.status === "error" ||
        this.isRemovingAccount(account.id) ||
        this.service.lastProbeTimedOut?.(account.id) ||
        isProbeTimedOut(account)
      ) {
        continue;
      }
      const spec = this.poolSpec(model);
      if (this.gatingProblem(account.id, hasModel ? account.quota : null, spec) !== null) continue;
      if (hasModel && this.models?.supportsModel(account.id, model) === false) continue;
      candidates.push({
        id: account.id,
        orderIndex: index,
        signedIn: account.status === "signed-in",
        isProfile: account.kind === "profile",
        score: this.scoreForSpec(account.id, account.quota, spec),
        soonestReset: this.soonestResetForSpec(account.id, account.quota, spec),
      });
    }
    if (!candidates.length) return null;
    // Prefer verified signed-in accounts over unprobed "unknown" accounts so an unverified system
    // entry never shadows healthy profile accounts. On cold start (all unknown), prefer profiles.
    const signedInCandidates = candidates.filter((entry) => entry.signedIn);
    const ranked =
      signedInCandidates.length > 0
        ? signedInCandidates
        : candidates.some((entry) => entry.isProfile)
          ? candidates.filter((entry) => entry.isProfile)
          : candidates;
    if (strategy === "quota") {
      ranked.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
    } else if (strategy === "reset") {
      ranked.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
    }
    return ranked[0]!.id;
  }

  /** Explains why each account was selected or excluded for a model using current snapshots. */
  async previewRouting(
    model?: string | null,
    workspaceId?: string | null,
  ): Promise<RoutingDecision> {
    await this.service.init();
    const state = await this.service.state();
    const strategy = state.fallback.strategy;
    const hasModel = Boolean(model && model.trim());
    const wsDefault = this.workspaceDefaultFor(workspaceId);
    const effectiveDefault = wsDefault ?? state.defaultAccountId;
    const ordered = state.accounts;
    const orderedById = new Map(ordered.map((account) => [account.id, account]));
    const spec = this.poolSpec(model);
    const candidates: RoutingCandidate[] = [];
    const eligible: Array<{ id: string; orderIndex: number; score: number; soonestReset: number }> = [];

    for (let index = 0; index < ordered.length; index += 1) {
      const account = ordered[index]!;
      const known = this.service.knownQuota(account.id);
      const rawScore = this.scoreForSpec(account.id, known, spec);
      const score = rawScore >= 0 ? rawScore : null;
      const gate = this.gatingProblem(account.id, hasModel ? known : null, spec);
      let reason: RoutingExclusionReason = "eligible";
      if (!account.usable || this.isRemovingAccount(account.id)) reason = "unusable";
      else if (account.status === "signed-out") reason = "signed-out";
      else if (this.service.lastProbeTimedOut?.(account.id) || isProbeTimedOut(account)) reason = "probe-timeout";
      else if (!account.fallbackEnabled && effectiveDefault === "auto") reason = "fallback-disabled";
      else if (gate?.kind === "cooldown") reason = "cooldown";
      else if (hasModel && this.models?.supportsModel(account.id, model) === false) reason = "unsupported-model";
      else if (gate?.kind === "exhausted") reason = "exhausted";

      candidates.push({
        accountId: account.id,
        label: account.label,
        score,
        checkedAt: account.checkedAt,
        reason,
      });
      if (reason === "eligible") {
        eligible.push({
          id: account.id,
          orderIndex: index,
          score: rawScore,
          soonestReset: this.soonestResetForSpec(account.id, known, spec),
        });
      }
    }

    let chosenId: string | null = null;
    if (effectiveDefault !== "auto") {
      const direct = candidates.find((c) => c.accountId === effectiveDefault);
      if (direct?.reason === "eligible") {
        chosenId = direct.accountId;
      } else {
        // Designated default is unavailable: reuse the same-email exclusion rule used by fallback routing.
        const excludedEmails = this.collectExcludedEmails(effectiveDefault, new Set(), orderedById);
        if (excludedEmails.size > 0) {
          const sameEmailIds = new Set<string>();
          for (const candidate of candidates) {
            if (candidate.accountId === effectiveDefault || candidate.reason !== "eligible") continue;
            const acc = orderedById.get(candidate.accountId);
            if (acc && this.matchesExcludedEmail(acc, excludedEmails)) {
              candidate.reason = "same-email";
              sameEmailIds.add(candidate.accountId);
            }
          }
          if (sameEmailIds.size > 0) {
            for (let i = eligible.length - 1; i >= 0; i -= 1) {
              if (sameEmailIds.has(eligible[i]!.id)) eligible.splice(i, 1);
            }
          }
        }
      }
    }
    if (!chosenId && eligible.length > 0) {
      if (strategy === "quota") {
        eligible.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
      } else if (strategy === "reset") {
        eligible.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
      }
      chosenId = eligible[0]!.id;
    }
    const chosenLabel = chosenId ? this.labelOf(chosenId) : null;
    return {
      model: hasModel ? model!.trim() : null,
      pool: hasModel ? this.displayPoolForSpec(spec) : "gemini",
      strategy,
      chosenId,
      chosenLabel,
      timedOut: false,
      candidates,
    };
  }

  /**
   * Picks the best eligible account from an ordered list using shared eligibility rules,
   * short bounded probes for unknown profiles (never risking hook timeouts), and optional score bounds.
   * When the probe budget expires, falls back to the in-memory account snapshot so already-known
   * healthy candidates are still evaluated instead of being discarded en masse.
   */
  private async selectFromOrderedDetailed(
    ordered: readonly AccountSummary[],
    tried: ReadonlySet<string>,
    model: string | null | undefined,
    strategy: FallbackStrategy,
    options?: {
      minScore?: number;
      requireKnownQuota?: boolean;
      budgetMs?: number;
      currentId?: string;
      allAccounts?: readonly AccountSummary[];
      preferSignedIn?: boolean;
      /** Synchronous callers (local hooks inline path) must not launch CLI probes. */
      skipProbe?: boolean;
      /**
       * Stale-while-revalidate for interactive session creation: if at least one cached healthy
       * candidate is already available, pick immediately and refresh stale/unknown accounts in the
       * background instead of blocking on CLI probes. Falls back to bounded sync probing on cold start.
       */
      preferCached?: boolean;
      /** Do not block selection on `agy models`; use cached support (optimistic on cold miss) and refresh async. */
      allowStaleCatalog?: boolean;
    },
    initialRevision?: number,
  ): Promise<{ id: string | null; timedOut: boolean; decision: RoutingDecision }> {
    const hasModel = Boolean(model && model.trim());
    const minScore = options?.minScore;
    const requireKnownQuota = options?.requireKnownQuota === true;
    const totalBudget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + totalBudget;
    // Reserve a small tail window so already-known candidates still get verified when probes run slow.
    const probeDeadline = Date.now() + Math.max(0, totalBudget - Math.min(1200, Math.floor(totalBudget * 0.2)));
    let timedOut = false;
    let lastAccounts = ordered;
    let lastRevision = initialRevision;
    const reasons = new Map<string, RoutingExclusionReason>();
    const spec = this.poolSpec(model);
    const initialById = new Map((options?.allAccounts ?? ordered).map((account) => [account.id, account]));
    const excludedEmails = this.collectExcludedEmails(options?.currentId, tried, initialById);
    const hasExcludedEmail = (account: AccountSummary): boolean => this.matchesExcludedEmail(account, excludedEmails);

    const freshAccounts = async (): Promise<readonly AccountSummary[]> => {
      const remaining = deadline - Date.now();
      if (remaining > 150) {
        const fresh = await awaitWithin(this.service.state(), remaining);
        if (fresh) {
          lastAccounts = fresh.accounts;
          lastRevision = fresh.revision;
          return lastAccounts;
        }
      }
      // At or near the deadline, read the latest synchronous in-memory snapshot instead of discarding all candidates.
      const live = this.cachedAccounts();
      if (live.length > 0) {
        lastAccounts = live;
        lastRevision = this.currentRevisionValue();
        return lastAccounts;
      }
      if (lastRevision !== undefined && this.currentRevisionValue() === lastRevision) return lastAccounts;
      return lastAccounts;
    };
    const probe = async (accountId: string, remaining: number): Promise<boolean> => {
      const timeoutMs = Math.min(4500, remaining);
      const request = this.service.refreshOne(accountId, { skipPlan: true, timeoutMs });
      const res = await awaitWithin(request.then(() => true), timeoutMs).catch(() => undefined);
      // Treat both outer awaitWithin expiry and inner CLI timeout (which resolves refreshOne with error status) as probe timeout.
      if (res === undefined || this.service.lastProbeTimedOut?.(accountId)) {
        timedOut = true;
        return false;
      }
      return true;
    };

    const isFreshUnsupported = (accountId: string): boolean => {
      if (!hasModel || !this.models) return false;
      if (this.models.supportsModel(accountId, model) !== false) return false;
      // Only pre-filter negative catalog results while the catalog is still within TTL so upgraded accounts can re-probe.
      return this.models.isCatalogFresh ? this.models.isCatalogFresh(accountId) : true;
    };

    const eligibleBeforeProbe: AccountSummary[] = [];
    for (const account of ordered) {
      if (options?.currentId && account.id === options.currentId) {
        reasons.set(account.id, "current");
        continue;
      }
      if (tried.has(account.id)) {
        reasons.set(account.id, "tried");
        continue;
      }
      if (!account.usable || this.isRemovingAccount(account.id)) {
        reasons.set(account.id, "unusable");
        continue;
      }
      if (account.status === "signed-out") {
        reasons.set(account.id, "signed-out");
        continue;
      }
      if (!account.fallbackEnabled) {
        reasons.set(account.id, "fallback-disabled");
        continue;
      }
      if (this.gatingProblem(account.id, null, spec)?.kind === "cooldown") {
        reasons.set(account.id, "cooldown");
        continue;
      }
      if (isFreshUnsupported(account.id)) {
        reasons.set(account.id, "unsupported-model");
        continue;
      }
      if (hasExcludedEmail(account)) {
        reasons.set(account.id, "same-email");
        continue;
      }
      eligibleBeforeProbe.push(account);
    }

    const buildDecision = (chosenId: string | null, snapshotAccounts: readonly AccountSummary[]): RoutingDecision => {
      const byId = new Map(snapshotAccounts.map((a) => [a.id, a]));
      const candidates: RoutingCandidate[] = ordered.map((orig) => {
        const fresh = byId.get(orig.id) ?? orig;
        const known = this.service.knownQuota(fresh.id);
        const rawScore = this.scoreForSpec(fresh.id, known, spec);
        return {
          accountId: fresh.id,
          label: fresh.label,
          score: rawScore >= 0 ? rawScore : null,
          checkedAt: fresh.checkedAt,
          reason: reasons.get(fresh.id) ?? "eligible",
        };
      });
      return {
        model: hasModel ? model!.trim() : null,
        pool: hasModel ? this.displayPoolForSpec(spec) : "gemini",
        strategy,
        chosenId,
        chosenLabel: chosenId ? this.labelOf(chosenId) : null,
        timedOut,
        candidates,
      };
    };

    if (!eligibleBeforeProbe.length) {
      return { id: null, timedOut: false, decision: buildDecision(null, ordered) };
    }

    const evaluate = (account: AccountSummary, orderIndex: number) => {
      if (!account.usable || this.isRemovingAccount(account.id)) {
        reasons.set(account.id, "unusable");
        return null;
      }
      if (account.status === "signed-out") {
        reasons.set(account.id, "signed-out");
        return null;
      }
      if (!account.fallbackEnabled) {
        reasons.set(account.id, "fallback-disabled");
        return null;
      }
      const known = this.service.knownQuota(account.id);
      const gate = this.gatingProblem(account.id, hasModel ? known : null, spec);
      if (gate?.kind === "cooldown") {
        reasons.set(account.id, "cooldown");
        return null;
      }
      if (isFreshUnsupported(account.id)) {
        reasons.set(account.id, "unsupported-model");
        return null;
      }
      if (hasExcludedEmail(account)) {
        reasons.set(account.id, "same-email");
        return null;
      }
      if (gate?.kind === "exhausted") {
        reasons.set(account.id, "exhausted");
        return null;
      }
      if (this.service.lastProbeTimedOut?.(account.id)) {
        timedOut = true;
        reasons.set(account.id, "probe-timeout");
        return null;
      }
      const score = this.scoreForSpec(account.id, known, spec);
      if (requireKnownQuota && score < 0) {
        reasons.set(account.id, "unknown-quota");
        return null;
      }
      if (minScore !== undefined && (score < 0 || score <= minScore)) {
        reasons.set(account.id, score < 0 ? "unknown-quota" : "low-score");
        return null;
      }
      reasons.set(account.id, "eligible");
      return {
        id: account.id,
        orderIndex,
        score,
        soonestReset: this.soonestResetForSpec(account.id, known, spec),
      };
    };

    const verifyCandidate = async (id: string): Promise<boolean> => {
      if (id !== SYSTEM_ACCOUNT_ID) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          reasons.set(id, "probe-timeout");
          return false;
        }
        const hasToken = await awaitWithin(this.hasSignInFileOf(id), remaining);
        if (hasToken === undefined) {
          timedOut = true;
          reasons.set(id, "probe-timeout");
          return false;
        }
        if (!hasToken) {
          reasons.set(id, "signed-out");
          return false;
        }
      }
      if (!hasModel || !this.models) return true;
      const fresh = this.models.isCatalogFresh ? this.models.isCatalogFresh(id) : true;
      const known = this.models.supportsModel(id, model);
      if (known !== null && fresh) {
        if (!known) reasons.set(id, "unsupported-model");
        return known;
      }
      if (options?.allowStaleCatalog) {
        if (this.models.ensureModelSupport) {
          void Promise.resolve(this.models.ensureModelSupport(id, model)).catch(() => null);
        }
        if (known === false) {
          reasons.set(id, "unsupported-model");
          return false;
        }
        return true;
      }
      const remaining = deadline - Date.now();
      if (!this.models.ensureModelSupport || remaining <= 0) {
        return known !== false;
      }
      const supported = await awaitWithin(
        this.models.ensureModelSupport(id, model).catch(() => null),
        Math.min(4000, remaining),
      );
      if (supported === false) {
        reasons.set(id, "unsupported-model");
        return false;
      }
      return true;
    };

    // Priority order can short-circuit as soon as the first eligible candidate checks out, but only
    // when the caller wants the raw priority order (Auto routing prefers verified signed-in accounts).
    if (strategy === "order" && options?.preferSignedIn !== true) {
      for (let index = 0; index < eligibleBeforeProbe.length; index += 1) {
        const account = eligibleBeforeProbe[index]!;
        const needsProbe =
          options?.skipProbe !== true &&
          ((account.status === "unknown" && (account.id !== SYSTEM_ACCOUNT_ID || requireKnownQuota)) ||
            Boolean(this.service.lastProbeTimedOut?.(account.id)) ||
            hasExpiredReset(this.service.knownQuota(account.id)));
        let candidateTimedOut = false;
        if (needsProbe) {
          const remaining = probeDeadline - Date.now();
          if (remaining > 50) {
            candidateTimedOut = !(await probe(account.id, remaining));
          } else {
            timedOut = true;
            candidateTimedOut = true;
          }
        }
        const accounts = await freshAccounts();
        const fresh = accounts.find((entry) => entry.id === account.id);
        if (!fresh) continue;
        if ((candidateTimedOut && fresh.status === "unknown") || this.service.lastProbeTimedOut?.(account.id)) {
          // Skip any candidate with a live or cached CLI timeout so known-healthy accounts always win until a probe succeeds.
          timedOut = true;
          reasons.set(account.id, "probe-timeout");
          continue;
        }
        const picked = evaluate(fresh, index);
        if (picked && (await verifyCandidate(picked.id))) {
          return { id: picked.id, timedOut, decision: buildDecision(picked.id, accounts) };
        }
      }
      return { id: null, timedOut, decision: buildDecision(null, lastAccounts) };
    }

    // For quota/reset strategies, probe unknown, previously timed-out, or expired-window profiles with bounded concurrency.
    const toProbe =
      options?.skipProbe === true
        ? []
        : eligibleBeforeProbe.filter(
            (account) =>
              (account.status === "unknown" && (account.id !== SYSTEM_ACCOUNT_ID || requireKnownQuota)) ||
              Boolean(this.service.lastProbeTimedOut?.(account.id)) ||
              hasExpiredReset(this.service.knownQuota(account.id)),
          );
    const hasCachedHealthyCandidate =
      options?.preferCached === true &&
      eligibleBeforeProbe.some((account) => {
        if (options?.preferSignedIn ? account.status !== "signed-in" : account.status === "unknown") return false;
        if (this.service.lastProbeTimedOut?.(account.id)) return false;
        const known = this.service.knownQuota(account.id);
        const gate = this.gatingProblem(account.id, hasModel ? known : null, spec);
        if (gate) return false;
        if (hasModel && this.models?.supportsModel(account.id, model) === false) return false;
        const score = this.scoreForSpec(account.id, known, spec);
        if (requireKnownQuota && score < 0) return false;
        if (minScore !== undefined && (score < 0 || score <= minScore)) return false;
        return true;
      });
    const timedOutProbes = new Set<string>();
    if (toProbe.length > 0 && hasCachedHealthyCandidate) {
      for (const account of toProbe) {
        void Promise.resolve(this.service.refreshOne(account.id, { skipPlan: true, timeoutMs: 4500 })).catch(() => undefined);
      }
    } else if (toProbe.length > 0) {
      let cursor = 0;
      const worker = async () => {
        while (cursor < toProbe.length) {
          const remaining = probeDeadline - Date.now();
          if (remaining <= 50) {
            timedOut = true;
            while (cursor < toProbe.length) {
              timedOutProbes.add(toProbe[cursor++]!.id);
            }
            break;
          }
          const next = toProbe[cursor++]!;
          const ok = await probe(next.id, remaining);
          if (!ok) timedOutProbes.add(next.id);
        }
      };
      const concurrency = Math.min(3, toProbe.length);
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    const accounts = await freshAccounts();
    const freshById = new Map(accounts.map((entry) => [entry.id, entry]));
    const candidates: Array<{ id: string; orderIndex: number; score: number; soonestReset: number }> = [];
    for (let index = 0; index < eligibleBeforeProbe.length; index += 1) {
      const fresh = freshById.get(eligibleBeforeProbe[index]!.id);
      if (!fresh) continue;
      if (timedOutProbes.has(fresh.id) && (fresh.status === "unknown" || this.service.lastProbeTimedOut?.(fresh.id))) {
        reasons.set(fresh.id, "probe-timeout");
        continue;
      }
      const evaluated = evaluate(fresh, index);
      if (evaluated) candidates.push(evaluated);
    }

    if (!candidates.length) return { id: null, timedOut, decision: buildDecision(null, accounts) };
    // Prefer verified signed-in accounts over unprobed "unknown" accounts so an unverified system
    // entry never shadows healthy profile accounts; on cold start (all unknown) prefer profiles.
    let rankedCandidates = candidates;
    if (options?.preferSignedIn) {
      const byId = new Map(accounts.map((entry) => [entry.id, entry]));
      const signedIn = candidates.filter((candidate) => byId.get(candidate.id)?.status === "signed-in");
      const profiles = candidates.filter((candidate) => byId.get(candidate.id)?.kind === "profile");
      rankedCandidates = signedIn.length > 0 ? signedIn : profiles.length > 0 ? profiles : candidates;
    }
    if (strategy === "quota") {
      rankedCandidates.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
    } else if (strategy === "reset") {
      rankedCandidates.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
    }
    for (const candidate of rankedCandidates) {
      if (await verifyCandidate(candidate.id)) {
        return { id: candidate.id, timedOut, decision: buildDecision(candidate.id, accounts) };
      }
    }
    return { id: null, timedOut, decision: buildDecision(null, accounts) };
  }

  /**
   * Picks the best eligible account across all accounts for a new agent (Auto routing mode).
   */
  async pickBest(
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: {
      budgetMs?: number;
      tried?: ReadonlySet<string>;
      preferCached?: boolean;
      allowStaleCatalog?: boolean;
    },
  ): Promise<string | null> {
    const budget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + budget;
    const state = await awaitWithin(this.service.state(), budget);
    const accounts = state?.accounts ?? this.cachedAccounts();
    if (!accounts.length) return null;
    const picked = await this.selectFromOrderedDetailed(
      accounts,
      options?.tried ?? new Set(),
      model,
      strategy,
      {
        budgetMs: Math.max(0, deadline - Date.now()),
        preferSignedIn: true,
        preferCached: options?.preferCached ?? true,
        allowStaleCatalog: options?.allowStaleCatalog ?? true,
      },
      state?.revision ?? this.currentRevisionValue(),
    );
    return picked.id;
  }

  /**
   * The next account after `current` that can take work for `model`, respecting `fallbackEnabled`,
   * cooldowns for the model's quota pool, model support, and the configured selection strategy.
   */
  async pickNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number; skipProbe?: boolean; allowStaleCatalog?: boolean },
  ): Promise<string | null> {
    const detailed = await this.pickNextDetailed(current, tried, model, strategy, options);
    return detailed.id;
  }

  private async pickNextDetailed(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number; skipProbe?: boolean; allowStaleCatalog?: boolean },
  ): Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }> {
    const budget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + budget;
    const state = await awaitWithin(this.service.state(), budget);
    const accounts = state?.accounts ?? this.cachedAccounts();
    if (!accounts.length) return { id: null, timedOut: true };
    const index = accounts.findIndex((account) => account.id === current);
    const ordered = index < 0 ? accounts : [...accounts.slice(index + 1), ...accounts.slice(0, index)];
    return this.selectFromOrderedDetailed(
      ordered,
      tried,
      model,
      strategy,
      { ...options, currentId: current, allAccounts: accounts, budgetMs: Math.max(0, deadline - Date.now()) },
      state?.revision ?? this.currentRevisionValue(),
    );
  }

  private async pickHealthyDetailed(
    model: string | null | undefined,
    tried: ReadonlySet<string>,
    budgetMs: number,
    pick: (rejected: ReadonlySet<string>, remaining: number) => Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }>,
  ): Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }> {
    const deadline = Date.now() + budgetMs;
    const rejected = new Set(tried);
    let anyTimedOut = false;
    let lastDecision: RoutingDecision | undefined;
    while (Date.now() < deadline + 50) {
      const remaining = Math.max(0, deadline - Date.now());
      const res = await pick(rejected, remaining);
      if (res.timedOut) anyTimedOut = true;
      if (res.decision) lastDecision = res.decision;
      const id = res.id;
      if (!id || rejected.has(id)) break;
      rejected.add(id);
      try {
        this.service.assertAccountOpenable?.(id);
      } catch {
        continue;
      }
      // Respect strict caller budgets (e.g. short 200ms checks) while keeping a brief grace window for normal 8s budgets.
      const left = deadline - Date.now();
      const verifyMs = budgetMs >= 1000 ? Math.max(800, left) : left;
      const reason = verifyMs > 0 ? await awaitWithin(this.healthOf(id, model), verifyMs) : undefined;
      if (reason === undefined) {
        anyTimedOut = true;
        if (lastDecision) {
          lastDecision = {
            ...lastDecision,
            chosenId: null,
            chosenLabel: null,
            timedOut: true,
            candidates: lastDecision.candidates.map((c) =>
              c.accountId === id ? { ...c, reason: "probe-timeout" } : c,
            ),
          };
        }
        continue;
      }
      if (reason === null && this.isEligible(id, model)) {
        return {
          id,
          timedOut: anyTimedOut,
          decision: lastDecision ? { ...lastDecision, timedOut: anyTimedOut } : undefined,
        };
      }
      if (lastDecision && lastDecision.chosenId === id) {
        const mappedReason: RoutingExclusionReason =
          reason === "quota"
            ? "exhausted"
            : reason === "auth"
              ? "signed-out"
              : "unusable";
        lastDecision = {
          ...lastDecision,
          chosenId: null,
          chosenLabel: null,
          timedOut: anyTimedOut,
          candidates: lastDecision.candidates.map((c) =>
            c.accountId === id ? { ...c, reason: mappedReason } : c,
          ),
        };
      }
    }
    return {
      id: null,
      timedOut: anyTimedOut,
      decision: lastDecision
        ? { ...lastDecision, chosenId: null, chosenLabel: null, timedOut: anyTimedOut }
        : undefined,
    };
  }

  async pickHealthyBest(model?: string | null, tried: ReadonlySet<string> = new Set(), options?: { budgetMs?: number }) {
    const res = await this.pickHealthyDetailed(model, tried, options?.budgetMs ?? 8000, async (rejected, budgetMs) => {
      const deadline = Date.now() + budgetMs;
      const state = await awaitWithin(this.service.state(), budgetMs);
      const accounts = state?.accounts ?? this.cachedAccounts();
      if (!accounts.length) return { id: null, timedOut: true };
      return this.selectFromOrderedDetailed(
        accounts,
        rejected,
        model,
        this.service.fallbackSettings().strategy,
        { budgetMs: Math.max(0, deadline - Date.now()) },
        state?.revision ?? this.currentRevisionValue(),
      );
    });
    return res.id;
  }

  async pickHealthyNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy?: FallbackStrategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number; skipProbe?: boolean; allowStaleCatalog?: boolean },
  ) {
    const res = await this.pickHealthyNextDetailed(current, tried, model, strategy, options);
    return res.id;
  }

  private pickHealthyNextDetailed(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy?: FallbackStrategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number; skipProbe?: boolean; allowStaleCatalog?: boolean },
  ) {
    return this.pickHealthyDetailed(model, tried, options?.budgetMs ?? 8000, (rejected, budgetMs) =>
      this.pickNextDetailed(current, rejected, model, strategy, { ...options, budgetMs }),
    );
  }

  /**
   * Why an account cannot take a session right now, or null. Uses only what is already known:
   * a missing sign-in file, a signed-out or unsafe account, an exhausted quota, or a cooldown.
   */
  async healthOf(accountId: string, model?: string | null): Promise<FailureKind | null> {
    if (this.isRemovingAccount(accountId)) return "auth";
    const spec = this.poolSpec(model);
    const hasModel = Boolean(model && model.trim());
    const state = await this.service.state();
    const account = state.accounts.find((entry) => entry.id === accountId);
    if (!account || !account.usable || account.status === "signed-out") return "auth";
    const knownQuota = this.service.knownQuota(accountId);
    const gate = this.gatingProblem(accountId, hasModel ? knownQuota : null, spec);
    if (gate) return gate.reason;
    if (account.kind === "profile" && !(await this.hasSignInFileOf(accountId))) return "auth";
    if (hasModel && this.models?.supportsModel(accountId, model) === false) return "error";
    return null;
  }

  noteOpen(paseo: PaseoApi, agentId: string, from: string, to: string, reason: FailureKind) {
    return this.note(paseo, agentId, {
      event: "switch", reason, from: this.labelOf(from), to: this.labelOf(to),
      attempt: 0, retries: this.service.fallbackSettings().retries, message: "",
    });
  }

  /**
   * Called while an agent's session opens on an account that cannot take it (or is below preemptive threshold).
   * Returns the account to open on instead and, once the open is over, records the change on the agent and in its timeline.
   * Kept for the local `hooks.ts` open-before integration; upstream v0.4.0 records the same switch via `noteOpen`.
   */
  async redirectForOpen(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    reason: FailureKind,
    record: boolean,
    model?: string | null,
    explicitTarget?: string | null,
  ): Promise<string | null> {
    const pick = () => this.pickNext(accountId, new Set([accountId]), model);
    if (!record) return explicitTarget ?? pick();
    this.cancelRedirect(agentId);
    const redirect: { timer?: NodeJS.Timeout; waitingForAgent?: boolean; triggerNow?: () => void } = {};
    this.redirects.set(agentId, redirect);
    const obsolete = () => this.redirects.get(agentId) !== redirect || this.disposed ||
      !this.service.fallbackSettings().enabled || this.shouldYieldToPendingSwitch(agentId);
    const finish = () => {
      if (this.redirects.get(agentId) === redirect) {
        clearTimeout(redirect.timer);
        redirect.timer = undefined;
        redirect.triggerNow = undefined;
        this.redirects.delete(agentId);
      }
    };
    try {
      const next = explicitTarget ?? (await pick());
      if (!next || obsolete()) return next;
      let attemptIndex = 0;
      let inFlight = false;
      let flushPending = false;
      const runAttempt = () => {
        redirect.timer = undefined;
        if (obsolete()) {
          finish();
          return;
        }
        inFlight = true;
        void this.pending.withAgentLock(agentId, async () => {
          if (obsolete()) return "abort" as const;
          const handle = paseo.agents.ref(agentId);
          const snapshot = await handle.refresh().catch(() => null);
          const agent = snapshot?.agent;
          if (obsolete()) return "abort" as const;
          if (!agent) return "retry" as const;
          if (
            agent.archivedAt ||
            (agent.provider !== undefined && !isAntigravityProvider(agent.provider)) ||
            (model != null && agent.model !== undefined && !sameRedirectModel(model, agent.model)) ||
            pendingSwitchFromMetadata(agent.metadata) ||
            accountIdFromMetadata(agent.metadata) !== accountId
          ) {
            return "abort" as const;
          }
          await handle.setMetadata({ [ACCOUNT_METADATA_KEY]: next });
          return "written" as const;
        }).then(async (outcome) => {
          inFlight = false;
          if (outcome === "retry") {
            if (obsolete()) {
              finish();
              return;
            }
            attemptIndex += 1;
            if (attemptIndex < REDIRECT_RETRY_DELAYS_MS.length) {
              redirect.waitingForAgent = true;
              const immediate = flushPending;
              flushPending = false;
              schedule(immediate ? 0 : REDIRECT_RETRY_DELAYS_MS[attemptIndex]!);
              return;
            }
            finish();
            return;
          }
          if (outcome === "written" && !obsolete()) {
            await this.noteOpen(paseo, agentId, accountId, next, reason);
            if (typeof this.service.quotaFor === "function") {
              void Promise.resolve(this.service.quotaFor(next, 2 * 60_000, { skipPlan: true })).catch(() => undefined);
            }
          }
          finish();
        }).catch((error: unknown) => {
          inFlight = false;
          console.error("dsh-paseo/antigravity: redirect record failed", error);
          finish();
        });
      };
      const schedule = (delayMs: number) => {
        clearTimeout(redirect.timer);
        redirect.timer = setTimeout(runAttempt, delayMs);
      };
      redirect.triggerNow = () => {
        if (!redirect.waitingForAgent || obsolete()) return;
        if (inFlight) {
          flushPending = true;
          return;
        }
        clearTimeout(redirect.timer);
        redirect.timer = undefined;
        runAttempt();
      };
      // The open waits for this hook; touching the agent before it returns could deadlock.
      // Newly created agents can take several seconds to finish ACP init before registering,
      // so a missing snapshot retries with backoff (and flushes immediately once a turn starts).
      schedule(REDIRECT_RETRY_DELAYS_MS[0]);
      return next;
    } finally {
      if (!redirect.timer) finish();
    }
  }

  /** Sends the resume prompt unless the agent is already busy, archived, or fallback was turned off. */
  private async resume(
    paseo: PaseoApi,
    agentId: string,
    stale: () => boolean,
    chain: Chain,
    ownerGen: number,
    expected: { provider: string; model: string | null; accountId: string },
  ): Promise<void> {
    const release = () => this.releaseChain(agentId, chain, ownerGen);
    const obsolete = () => stale() || this.chains.get(agentId) !== chain || chain.ownerGen !== ownerGen ||
      this.shouldYieldToPendingSwitch(agentId, this.latestTurn.get(agentId));
    await this.pending.withAgentLock(agentId, async () => {
      if (obsolete()) return release();
      const handle = paseo.agents.ref(agentId);
      const snapshot = await handle.refresh().catch(() => null);
      const agent = snapshot?.agent;
      if (
        obsolete() || !agent || agent.archivedAt || agent.activeTurn || agent.nextTurnPending ||
        agent.status === "running" || agent.status === "initializing" ||
        agent.provider !== expected.provider || (agent.model ?? null) !== expected.model ||
        this.pendingEffectiveAccountId(agentId, agent.metadata ?? {}, paseo) !== expected.accountId ||
        pendingSwitchFromMetadata(agent.metadata)
      ) return release();
      chain.resumeState = "sending";
      try {
        await handle.send(RESUME_PROMPT);
        if (chain.resumeState === "sending") chain.resumeState = "sent";
      } catch (error) {
        if (chain.resumeState === "sending") {
          chain.resumeState = "idle";
          release();
        }
        throw error;
      }
    });
  }

  private async note(paseo: PaseoApi, agentId: string, event: FallbackEvent): Promise<void> {
    await paseo.agents
      .ref(agentId)
      .timeline.append({
        type: "plugin",
        id: `fallback-${Date.now()}-${++this.noteSeq}`,
        kind: FALLBACK_TIMELINE_KIND,
        version: 1,
        data: event,
      })
      .catch((error: unknown) => console.error("dsh-paseo/antigravity: could not add the fallback note", error));
    // Local integration: Antigravity fallback notifications (Paseo 0.18+ notification dispatcher).
    if (event.event === "switch" && event.to) {
      void this.notifications?.notifyFallbackSwitch({
        agentId,
        from: event.from,
        to: event.to,
        reason: event.reason,
      });
    } else if (event.event === "exhausted") {
      void this.notifications?.notifyFallbackExhausted({
        agentId,
        from: event.from,
        reason: event.reason,
      });
    }
  }

  private scheduleRetry(agentId: string, ms: number, task: () => Promise<void>): void {
    this.cancelRetry(agentId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(agentId);
      void task().catch((error: unknown) => console.error("dsh-paseo/antigravity: retry failed", error));
    }, ms);
    this.retryTimers.set(agentId, timer);
  }

  private cancelRedirect(agentId: string): void {
    clearTimeout(this.redirects.get(agentId)?.timer);
    this.redirects.delete(agentId);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.activeTurns.clear();
    this.turnGen.clear();
    this.latestTurn.clear();
    for (const agentId of this.redirects.keys()) this.cancelRedirect(agentId);
    this.chains.clear();
  }
}
