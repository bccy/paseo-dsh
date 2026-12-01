import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  ACCOUNT_METADATA_KEY,
  FALLBACK_TIMELINE_KIND,
  PENDING_ACCOUNT_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  isAntigravityProvider,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackEvent,
  type FallbackStrategy,
  type QuotaGroup,
  type QuotaPool,
} from "../../shared/antigravity/contracts";
import type { AccountService } from "./accounts";
import { switchAgentAccount, type PendingSwitches } from "./hooks";
import type { PluginNotificationsDispatcher } from "../notifications";
import type { PaseoApi } from "./types";

export type FailureKind = FallbackEvent["reason"];

/** The prompt that resumes an agent after a retry or an account switch; the conversation carries the task. */
const RESUME_PROMPT = "Continue.";

const QUOTA = /resource.?exhausted|\b429\b|quota|usage limit|rate.?limit|limit (reached|exceeded)|exhausted|too many requests/i;
const AUTH = /authenticat|sign.?in|log.?in|unauthori[sz]ed|\b401\b|\b403\b|permission.?denied|invalid.?grant|credentials/i;
const TRANSIENT =
  /\b5\d\d\b|unavailable|deadline|timed? ?out|timeout|econn|etimedout|socket|network|overloaded|capacity|internal|temporar|did not initialize|exited/i;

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

export function classify(message: string, code?: string): FailureKind {
  const text = `${code ?? ""} ${message}`;
  if (QUOTA.test(text)) return "quota";
  if (AUTH.test(text)) return "auth";
  if (TRANSIENT.test(text)) return "transient";
  return "error";
}

function isAccountScoped(reason: FailureKind): boolean {
  return reason === "quota" || reason === "auth";
}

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

interface AccountCooldownState {
  all?: CooldownEntry;
  gemini?: CooldownEntry;
  "third-party"?: CooldownEntry;
  unknown?: CooldownEntry;
}

export interface ModelSupport {
  supportsModel(accountId: string, model: string | null | undefined): boolean | null;
  ensureModelSupport?(accountId: string, model: string | null | undefined): Promise<boolean | null>;
}

/** Picks the QuotaGroup matching a model pool (`gemini` vs `third-party`). */
export function groupForPool(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
): QuotaGroup | null {
  if (!groups?.length) return null;
  if (pool === "third-party") {
    return (
      groups.find((group) => /claude|gpt|3p|third/i.test(group.name)) ??
      groups.find((group) => !/gemini/i.test(group.name)) ??
      null
    );
  }
  return groups.find((group) => /gemini/i.test(group.name) && !/argon/i.test(group.name)) ?? groups[0] ?? null;
}

/** Earliest reset among exhausted buckets in the target pool, else null. When `now` is given, ignores already-elapsed timestamps. */
export function resetOfExhausted(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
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
  pool: "gemini" | "third-party",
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
  pool: "gemini" | "third-party" | null,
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
  pool: "gemini" | "third-party" | null,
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
  /** Monotonic generation per agent so stale failure handlers never drop a newer chain. */
  private readonly turnGen = new Map<string, number>();
  private readonly redirectTimers = new Map<string, NodeJS.Timeout>();
  private readonly redirectInflight = new Set<string>();
  private readonly handling = new Set<string>();
  private disposed = false;
  private noteSeq = 0;

  constructor(
    private readonly service: AccountService,
    private readonly pending: PendingSwitches,
    private readonly models?: ModelSupport,
    private readonly notifications?: PluginNotificationsDispatcher,
  ) {
    this.service.setCooldownProvider((accountId) => this.cooldownsOf(accountId));
  }

  /** Active (non-expired) cooldown entries for an account. */
  cooldownsOf(accountId: string): AccountCooldown[] {
    const entry = this.cooldowns.get(accountId);
    if (!entry) return [];
    const now = Date.now();
    const active: AccountCooldown[] = [];
    for (const pool of ["all", "gemini", "third-party"] as const) {
      const item = entry[pool];
      if (!item) continue;
      if (item.until <= now) {
        delete entry[pool];
        continue;
      }
      active.push({ pool, reason: item.reason, until: new Date(item.until).toISOString() });
    }
    if (!entry.all && !entry.gemini && !entry["third-party"]) this.cooldowns.delete(accountId);
    return active;
  }

  private activeCooldown(accountId: string, pool: "gemini" | "third-party"): CooldownEntry | null {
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
    if (!entry.all && !entry.gemini && !entry["third-party"]) this.cooldowns.delete(accountId);
    return null;
  }

  private nextGen(agentId: string): number {
    const next = (this.turnGen.get(agentId) ?? 0) + 1;
    this.turnGen.set(agentId, next);
    return next;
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

  /** Cancels any pending automatic retry and resets the failure chain for an agent (e.g. manual switch). */
  cancelAgent(agentId: string): void {
    this.cancelRetry(agentId);
    this.nextGen(agentId);
    this.dropChain(agentId);
  }

  /** Cancels all pending automatic retries and clears active failure chains (e.g. fallback turned off). */
  cancelAllRetries(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const [agentId, chain] of this.chains.entries()) {
      this.nextGen(agentId);
      this.clearTentativeCooldown(chain.tentative);
    }
    this.chains.clear();
  }

  /** Clears active cooldowns for one account (or all accounts when omitted). */
  clearCooldown(accountId?: string): boolean {
    if (!accountId) {
      if (this.cooldowns.size === 0) return false;
      this.cooldowns.clear();
      this.service.notifyChange();
      return true;
    }
    const removed = this.cooldowns.delete(accountId);
    if (removed) this.service.notifyChange();
    return removed;
  }

  /** Automatically clears cooldowns that fresh account status proves have resolved. */
  reconcileStatus(accountId: string, status: AccountSummary["status"], quota: QuotaGroup[] | null): void {
    const entry = this.cooldowns.get(accountId);
    if (!entry || status !== "signed-in") return;
    let changed = false;
    if (entry.all?.reason === "auth") {
      delete entry.all;
      changed = true;
    }
    for (const pool of ["gemini", "third-party"] as const) {
      const item = entry[pool];
      if (item?.reason !== "quota") continue;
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
    if (!entry.all && !entry.gemini && !entry["third-party"]) this.cooldowns.delete(accountId);
    if (changed) this.service.notifyChange();
  }

  private cancelRetry(agentId: string): void {
    const timer = this.retryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(agentId);
    }
  }

  register(
    server: PluginServerContext,
    options?: { onContext?: (ctx: PluginHandlerContext) => void },
  ): () => void {
    const removers = [
      this.service.onStatusUpdated(({ accountId, status, quota }) => {
        this.reconcileStatus(accountId, status, quota);
      }),
      server.addHook("agent.turn.before", async ({ agent }, ctx) => {
        options?.onContext?.(ctx);
        if (!isAntigravityProvider(agent.provider)) return;
        this.cancelRetry(agent.id);
        this.pending.clearDeferredTurn(agent.id);
        this.activeTurns.add(agent.id);
        const chain = this.chains.get(agent.id);
        if (chain) {
          if (chain.resumeState === "sending" || chain.resumeState === "sent") {
            chain.resumeState = "running";
          } else {
            // A fresh user-initiated turn cancels any previous failure chain and tentative cooldown.
            this.nextGen(agent.id);
            this.dropChain(agent.id);
          }
        }
      }),
      server.addHook("agent.archive.after", async ({ agent }, ctx) => {
        options?.onContext?.(ctx);
        this.cancelRetry(agent.id);
        this.activeTurns.delete(agent.id);
        this.pending.clearDeferredTurn(agent.id);
        this.nextGen(agent.id);
        this.dropChain(agent.id);
      }),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, ctx) => {
        options?.onContext?.(ctx);
        const { paseo } = ctx;
        if (!isAntigravityProvider(agent.provider)) return;
        const resumeInFlight = this.chains.get(agent.id)?.resumeState;
        const hadActiveTurn =
          this.activeTurns.delete(agent.id) || resumeInFlight === "sending" || resumeInFlight === "sent";
        // Out-of-turn failures (no turnId and no active turn, e.g. idle ACP process exit) must never
        // invalidate an in-flight failure handler, cancel an armed retry timer, or send `Continue.`.
        if (outcome.kind === "failed" && !turnId && !hadActiveTurn) {
          const outOfTurnReason = classify(outcome.error.message, outcome.error.code);
          if (!isAccountScoped(outOfTurnReason)) return;
          if (this.pending.hasPendingOrActive(agent.id) || this.pending.isManual(agent.id)) return;
          await this.service.init();
          if (!this.service.fallbackSettings().enabled || this.disposed) return;
          const snapshot = await paseo.agents
            .ref(agent.id)
            .refresh()
            .catch(() => null);
          if (this.disposed) return;
          const currentAccount = accountIdFromMetadata(snapshot?.agent.metadata ?? agent.metadata);
          const model =
            snapshot?.agent.model ?? ("model" in agent && typeof agent.model === "string" ? agent.model : null);
          const pool = quotaPoolForModel(model);
          const cooldownPool: QuotaPool = outOfTurnReason === "auth" ? "all" : model?.trim() ? pool : "unknown";
          const now = Date.now();
          const knownBefore = this.service.knownQuota(currentAccount);
          const baselineScore = outOfTurnReason === "quota" ? poolRemainingScore(knownBefore, pool) : -1;
          const resetDelayMs = outOfTurnReason === "quota" ? parseResetDelayMs(outcome.error.message) : null;
          const until =
            outOfTurnReason === "quota"
              ? ((model?.trim() ? resetOfExhausted(knownBefore, pool, now) : null) ??
                (resetDelayMs !== null ? now + resetDelayMs : now + 30 * 60_000))
              : now + 6 * 3_600_000;
          this.setCooldown(currentAccount, cooldownPool, until, outOfTurnReason, baselineScore);
          if (outOfTurnReason === "quota") {
            void Promise.resolve(this.service.refreshOne(currentAccount))
              .then(() => {
                if (this.disposed || !model?.trim()) return;
                const freshUntil = resetOfExhausted(this.service.knownQuota(currentAccount), pool, Date.now());
                const active = this.activeCooldown(currentAccount, pool);
                if (freshUntil !== null && active?.reason === "quota") {
                  this.setCooldown(currentAccount, cooldownPool, freshUntil, outOfTurnReason, active.baselineScore);
                }
              })
              .catch(() => undefined);
          }
          return;
        }
        this.cancelRetry(agent.id);
        if (this.pending.hasPendingOrActive(agent.id) || this.pending.wasDeferredForTurn(agent.id, turnId)) {
          // A manual after-turn account switch is pending, running, or already claimed this turn:
          // yield to it instead of cooling the newly switched account or racing it.
          this.nextGen(agent.id);
          this.dropChain(agent.id);
          return;
        }
        if (outcome.kind === "canceled") {
          // A canceled turn ends the chain and clears any tentative cooldown.
          this.nextGen(agent.id);
          this.dropChain(agent.id);
          return;
        }
        await this.service.init();
        const settings = this.service.fallbackSettings();
        if (!settings.enabled) {
          if (outcome.kind !== "failed") this.dropChain(agent.id);
          return;
        }
        if (this.handling.has(agent.id)) return;
        this.handling.add(agent.id);
        try {
          let failureError: { message: string; code?: string } | null = null;
          let model: string | null = null;
          let currentAccount = accountIdFromMetadata(agent.metadata);
          if (outcome.kind === "failed") {
            failureError = outcome.error;
          } else {
            // `agy acp` emits quota/auth warnings as normal assistant messages and resolves
            // `session/prompt` cleanly (`outcome.kind === "completed"`). Inspect the latest turn tail.
            const page = await paseo.agents
              .ref(agent.id)
              .timeline.refetch({ direction: "tail", limit: 6 })
              .catch(() => null);
            model = page?.agent?.model ?? null;
            if (page?.agent?.metadata) currentAccount = accountIdFromMetadata(page.agent.metadata);
            failureError = extractSoftTurnFailure(page?.entries, turnId ?? null);
            if (!failureError) {
              // A completed turn confirms any tentative cooldown from a prior fallback probe.
              this.dropChain(agent.id, true);
              return;
            }
          }
          if (model === null) {
            const snapshot = await paseo.agents
              .ref(agent.id)
              .refresh()
              .catch(() => null);
            model = snapshot?.agent.model ?? null;
            if (snapshot?.agent.metadata) currentAccount = accountIdFromMetadata(snapshot.agent.metadata);
          }
          const ownerGen = this.nextGen(agent.id);
          await this.handleFailure(
            paseo,
            agent.id,
            currentAccount,
            model,
            failureError,
            settings.retries,
            settings.strategy,
            ownerGen,
          );
        } catch (error) {
          console.error(`dsh-paseo/antigravity: fallback for ${agent.id} failed`, error);
        } finally {
          this.handling.delete(agent.id);
        }
      }),
    ];
    return () => {
      for (const remove of removers) remove();
    };
  }

  private async handleFailure(
    paseo: PaseoApi,
    agentId: string,
    current: string,
    model: string | null,
    error: { message: string; code?: string },
    retries: number,
    strategy: FallbackStrategy,
    ownerGen: number,
  ): Promise<void> {
    const stale = () =>
      this.disposed ||
      this.turnGen.get(agentId) !== ownerGen ||
      this.pending.hasPendingOrActive(agentId) ||
      this.pending.isManual(agentId);
    const reason = classify(error.message, error.code);
    const accountScoped = isAccountScoped(reason);
    const pool = quotaPoolForModel(model);
    if (stale()) return;

    const existing = this.chains.get(agentId);
    let chain: Chain;
    if (existing) {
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
    } else {
      chain = { attempts: 0, tried: new Set<string>([current]), ownerGen, resumeState: "idle" };
      this.chains.set(agentId, chain);
    }

    const fromLabel = this.service.labelOf(current);
    const message = error.message.slice(0, 400);
    const now = Date.now();
    const cooldownPool: QuotaPool = reason === "auth" ? "all" : pool;
    const resetDelayMs = reason === "quota" ? parseResetDelayMs(error.message) : null;

    const maxRetries = !accountScoped && chain.probedFallback ? 0 : retries;
    if (!accountScoped && chain.attempts < maxRetries) {
      chain.attempts += 1;
      const attempt = chain.attempts;
      await this.note(paseo, agentId, { event: "retry", reason, from: fromLabel, to: null, attempt, retries, message });
      if (stale()) {
        this.releaseChain(agentId, chain, ownerGen);
        return;
      }
      this.scheduleRetry(agentId, attempt * 5000, () => this.resume(paseo, agentId, stale, chain, ownerGen));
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

    const knownBefore = this.service.knownQuota(current);
    const baselineScore = reason === "quota" ? poolRemainingScore(knownBefore, pool) : -1;
    const until =
      reason === "quota"
        ? (resetOfExhausted(knownBefore, pool, now) ??
          (resetDelayMs !== null ? now + resetDelayMs : now + 30 * 60_000))
        : reason === "auth"
          ? now + 6 * 3_600_000
          : now + 10 * 60_000;
    if (accountScoped) {
      this.setCooldown(current, cooldownPool, until, reason, baselineScore);
    } else {
      chain.probedFallback = true;
      chain.tentative = this.setTentativeCooldown(current, cooldownPool, until, reason);
    }
    if (stale()) {
      abortTentative();
      return;
    }

    if (reason === "quota") {
      // Refresh the failed account's quota in the background *after* setting cooldown so
      // baselineScore protects against immediate self-clearing on a soft limit, while still
      // updating the sidebar and refining `until` without stalling failover on `agy -p /usage`.
      void Promise.resolve(this.service.refreshOne(current))
        .then(() => {
          if (this.disposed) return;
          const freshUntil = resetOfExhausted(this.service.knownQuota(current), pool, Date.now());
          const active = this.activeCooldown(current, pool);
          if (freshUntil !== null && active?.reason === "quota") {
            this.setCooldown(current, cooldownPool, freshUntil, reason, active.baselineScore);
          }
        })
        .catch(() => undefined);
    }

    // Keep trying candidates when one fails to open (e.g. an account that lacks the agent's model).
    for (;;) {
      if (stale()) {
        abortTentative();
        return;
      }
      const next = await this.pickNext(current, chain.tried, model, strategy);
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
        });
        return;
      }
      chain.tried.add(next);
      let switchOutcome;
      try {
        switchOutcome = await switchAgentAccount(paseo, this.service, this.pending, {
          agentId,
          accountId: next,
          when: "now",
          manual: true,
          expectedCurrentAccountId: current,
        });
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
      if (stale() || switchOutcome.result === "unchanged") {
        // The user already moved this agent to another account while fallback was in flight.
        abortTentative();
        return;
      }
      chain.attempts = 0;
      await this.note(paseo, agentId, {
        event: "switch",
        reason,
        from: fromLabel,
        to: this.service.labelOf(next),
        attempt: 0,
        retries,
        message,
      });
      if (!stale()) await this.resume(paseo, agentId, stale, chain, ownerGen);
      else abortTentative();
      return;
    }
  }

  /** Synchronous best-account pick from already-loaded account state (used for Auto default preview). */
  pickBestSync(
    accounts: readonly AccountSummary[],
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
  ): string | null {
    const hasModel = Boolean(model && model.trim());
    const pool = hasModel ? quotaPoolForModel(model) : null;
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
      if (!account.usable || !account.fallbackEnabled || account.status === "signed-out" || account.status === "error") {
        continue;
      }
      if (pool ? this.activeCooldown(account.id, pool) : this.cooldownsOf(account.id).length > 0) continue;
      if (pool && (this.models?.supportsModel(account.id, model) === false || exhausted(account.quota, pool, Date.now()))) continue;
      candidates.push({
        id: account.id,
        orderIndex: index,
        signedIn: account.status === "signed-in",
        isProfile: account.kind === "profile",
        score: poolRemainingScore(account.quota, pool),
        soonestReset: poolSoonestReset(account.quota, pool),
      });
    }
    if (!candidates.length) return null;
    // Prefer verified signed-in accounts over unprobed "unknown" accounts so an unverified system
    // entry never shadows healthy profile accounts. On cold start (all unknown), prefer profiles.
    const signedInCandidates = candidates.filter((entry) => entry.signedIn);
    const poolCandidates =
      signedInCandidates.length > 0
        ? signedInCandidates
        : candidates.some((entry) => entry.isProfile)
          ? candidates.filter((entry) => entry.isProfile)
          : candidates;
    if (strategy === "quota") {
      poolCandidates.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
    } else if (strategy === "reset") {
      poolCandidates.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
    }
    return poolCandidates[0]!.id;
  }

  remainingQuota(accountId: string, model?: string | null): number {
    return poolRemainingScore(this.service.knownQuota(accountId), model?.trim() ? quotaPoolForModel(model) : null);
  }

  supportsModel(accountId: string, model?: string | null): boolean {
    return !model?.trim() || this.models?.supportsModel(accountId, model) !== false;
  }

  /** Picks the best eligible account across all accounts for a new agent (Auto routing mode). */
  async pickBest(
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    tried: ReadonlySet<string> = new Set(),
  ): Promise<string | null> {
    const state = await this.service.state();
    return this.selectFromOrdered(state.accounts, tried, model, strategy, { preferSignedIn: true });
  }

  /** Chooses a higher-quota account when current remaining quota is at or below `preemptiveThreshold`. */
  async lowQuotaTarget(
    accountId: string,
    model?: string | null,
    excluded: ReadonlySet<string> = new Set(),
  ): Promise<string | null> {
    if (!model?.trim()) return null;
    const settings = this.service.fallbackSettings();
    const threshold = settings.preemptiveThreshold ?? 0;
    const score = this.remainingQuota(accountId, model);
    if (!settings.enabled || threshold <= 0 || score < 0 || score > threshold) return null;
    const tried = new Set([accountId, ...excluded]);
    const next = await this.pickNext(accountId, tried, model, settings.strategy, {
      minScore: score + 0.05,
      requireKnownQuota: true,
    });
    if (!next) return null;
    const nextScore = this.remainingQuota(next, model);
    if (nextScore <= score + 0.05) return null;
    return next;
  }

  private async selectFromOrdered(
    ordered: readonly AccountSummary[],
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; preferSignedIn?: boolean },
  ): Promise<string | null> {
    const hasModel = Boolean(model && model.trim());
    const pool = hasModel ? quotaPoolForModel(model) : null;
    const candidates: Array<{
      id: string;
      orderIndex: number;
      signedIn: boolean;
      isProfile: boolean;
      score: number;
      soonestReset: number;
    }> = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const account = ordered[index]!;
      const id = account.id;
      if (tried.has(id)) continue;
      if (!account.fallbackEnabled) continue;
      if (pool ? this.activeCooldown(id, pool) : this.cooldownsOf(id).length > 0) continue;
      if (!account.usable || account.status === "signed-out" || account.status === "error") continue;
      if (hasModel && this.models?.supportsModel(id, model) === false) continue;
      const knownBefore = this.service.knownQuota(id);
      if (id !== SYSTEM_ACCOUNT_ID && account.status === "unknown") {
        await this.service.refreshOne(id, { skipPlan: true, timeoutMs: 5000 }).catch(() => undefined);
      } else if (pool && exhausted(knownBefore, pool) && hasExpiredReset(knownBefore)) {
        // Only background-refresh when cached quota looked exhausted but its reset window has elapsed.
        void this.service.refreshOne(id, { skipPlan: true, timeoutMs: 5000 }).catch(() => undefined);
      }
      const known = this.service.knownQuota(id);
      if (pool && exhausted(known, pool, Date.now())) continue;
      const score = poolRemainingScore(known, pool);
      if (options?.requireKnownQuota && score < 0) continue;
      if (options?.minScore !== undefined && (score < 0 || score <= options.minScore)) continue;
      const fresh = (await this.service.state()).accounts.find((entry) => entry.id === id);
      if (!fresh || fresh.status === "signed-out" || fresh.status === "error" || !fresh.usable || !fresh.fallbackEnabled) {
        continue;
      }
      if (hasModel && this.models?.supportsModel(id, model) === false) continue;
      candidates.push({
        id,
        orderIndex: index,
        signedIn: fresh.status === "signed-in",
        isProfile: fresh.kind === "profile",
        score,
        soonestReset: poolSoonestReset(known, pool),
      });
    }

    if (!candidates.length) return null;
    let ranked = candidates;
    if (options?.preferSignedIn) {
      const signedInCandidates = candidates.filter((entry) => entry.signedIn);
      ranked =
        signedInCandidates.length > 0
          ? signedInCandidates
          : candidates.some((entry) => entry.isProfile)
            ? candidates.filter((entry) => entry.isProfile)
            : candidates;
    }
    if (strategy === "quota") {
      ranked.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
    } else if (strategy === "reset") {
      ranked.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
    }
    return ranked[0]!.id;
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
    options?: { minScore?: number; requireKnownQuota?: boolean },
  ): Promise<string | null> {
    const state = await this.service.state();
    const ids = state.accounts.map((account) => account.id);
    const currentIndex = ids.indexOf(current);
    const ordered: AccountSummary[] = [];
    if (currentIndex < 0) {
      // Removed current account: evaluate all configured accounts from the top of priority order.
      ordered.push(...state.accounts);
    } else {
      for (let step = 1; step < ids.length; step += 1) {
        const id = ids[(currentIndex + step) % ids.length]!;
        const account = state.accounts.find((entry) => entry.id === id);
        if (account) ordered.push(account);
      }
    }
    return this.selectFromOrdered(ordered, tried, model, strategy, options);
  }

  /**
   * Why an account cannot take a session right now, or null. Uses only what is already known:
   * a missing sign-in file, a signed-out or unsafe account, an exhausted quota, or a cooldown.
   */
  async healthOf(accountId: string, model?: string | null): Promise<FailureKind | null> {
    const hasModel = Boolean(model && model.trim());
    const pool = hasModel ? quotaPoolForModel(model) : null;
    const cooling = pool ? this.activeCooldown(accountId, pool) : this.cooldownsOf(accountId)[0] ?? null;
    if (cooling) return cooling.reason;
    const state = await this.service.state();
    const account = state.accounts.find((entry) => entry.id === accountId);
    if (!account || !account.usable || account.status === "signed-out") return "auth";
    if (account.kind === "profile" && typeof this.service.hasSignInFile === "function" && !(await this.service.hasSignInFile(accountId))) {
      return "auth";
    }
    if (hasModel && this.models?.supportsModel(accountId, model) === false) return "error";
    if (pool && exhausted(this.service.knownQuota(accountId), pool, Date.now())) return "quota";
    return null;
  }

  /**
   * Called while an agent's session opens on an account that cannot take it (or is below preemptive threshold).
   * Returns the account to open on instead and, once the open is over, records the change on the agent and in its timeline.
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
    const next = explicitTarget ?? (await this.pickNext(accountId, new Set([accountId]), model));
    if (!next || !record) return next;
    const from = this.service.labelOf(accountId);
    const to = this.service.labelOf(next);
    // The open waits for this hook; touching the agent before it returns could deadlock.
    this.laterRedirect(agentId, 1500, async () => {
      if (this.redirectInflight.has(agentId)) return;
      this.redirectInflight.add(agentId);
      try {
        const handle = paseo.agents.ref(agentId);
        const snapshot = await handle.refresh().catch(() => null);
        if (!snapshot || snapshot.agent.archivedAt) return;
        // Only commit the redirect if the user did not manually switch the agent meanwhile.
        if (accountIdFromMetadata(snapshot.agent.metadata) !== accountId) return;
        await handle.setMetadata({
          [ACCOUNT_METADATA_KEY]: next,
          [PENDING_ACCOUNT_METADATA_KEY]: null,
        });
        await this.note(paseo, agentId, {
          event: "switch",
          reason,
          from,
          to,
          attempt: 0,
          retries: this.service.fallbackSettings().retries,
          message: "",
        });
      } finally {
        this.redirectInflight.delete(agentId);
      }
    });
    return next;
  }

  /** Sends the resume prompt unless the agent is already busy, archived, or fallback was turned off. */
  private async resume(
    paseo: PaseoApi,
    agentId: string,
    stale: () => boolean,
    chain: Chain,
    ownerGen: number,
  ): Promise<void> {
    const release = () => this.releaseChain(agentId, chain, ownerGen);
    if (stale() || !this.service.fallbackSettings().enabled) {
      release();
      return;
    }
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    if (
      stale() ||
      !snapshot ||
      snapshot.agent.archivedAt ||
      snapshot.agent.status === "running" ||
      snapshot.agent.status === "initializing"
    ) {
      release();
      return;
    }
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

  private laterRedirect(agentId: string, ms: number, task: () => Promise<void>): void {
    const existing = this.redirectTimers.get(agentId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      if (this.redirectTimers.get(agentId) === timer) {
        this.redirectTimers.delete(agentId);
      }
      void task().catch((error: unknown) => console.error("dsh-paseo/antigravity: redirect record failed", error));
    }, ms);
    this.redirectTimers.set(agentId, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.activeTurns.clear();
    this.turnGen.clear();
    for (const timer of this.redirectTimers.values()) clearTimeout(timer);
    this.redirectTimers.clear();
    this.redirectInflight.clear();
    this.chains.clear();
  }
}
