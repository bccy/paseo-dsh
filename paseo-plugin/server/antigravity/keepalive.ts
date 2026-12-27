import fs from "node:fs";
import path from "node:path";
import {
  SYSTEM_ACCOUNT_ID,
  groupForPool,
  isWeeklyQuotaBucket,
  quotaPoolForModel,
  type AccountSummary,
  type AccountsState,
  type KeepaliveAttempt,
  type KeepaliveDeferred,
  type KeepalivePool,
  type KeepaliveProgress,
  type KeepaliveStaggerMode,
  type QuotaBucket,
  type QuotaGroup,
  type QuotaKeepaliveSettings,
  type QuotaKeepaliveStatus,
} from "../../shared/antigravity/contracts";
import type { AccountService } from "./accounts";
import { cleanKeepaliveConversation, sendKeepalivePing } from "./agy";
import type { OrchestratorSettings } from "./orchestrator";

const SUCCESS_COOLDOWN_MS = 15 * 60_000;
const REFRESH_RETRY_COOLDOWN_MS = 2 * 60_000;
const FAILURE_BACKOFF_STEPS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const RESET_SETTLE_DELAY_MS = 45_000;
const MAX_SLEEP_MS = 15 * 60_000;
const MIN_SCHEDULE_DELAY_MS = 2_000;
const MAX_RECENT_ATTEMPTS = 20;
const DEFAULT_CONCURRENCY = 3;
const WEEKLY_PERIOD_MS = 7 * 24 * 60 * 60_000;
const FIVE_HOUR_PERIOD_MS = 5 * 60 * 60_000;
const STAGGER_MIN_GAP_RATIO = 0.75;
const STAGGER_FIRE_TOLERANCE_MS = 2 * 60_000;
const STAGGER_LOW_QUOTA_THRESHOLD = 0.5;
const ROLLING_RESET_TOLERANCE_MS = 15_000;
const RECENT_PING_GRACE_MS = 2 * 60_000;
const STALE_SNAPSHOT_MS = 30 * 60_000;

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: count }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]!);
    }
  });
  await Promise.all(workers);
}

const VALID_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;
const EFFORT_SUFFIX = /-(minimal|none|low|medium|high|xhigh|max)$/i;

export type PoolKeepaliveState =
  | { state: "needs-ping" }
  | { state: "needs-refresh" }
  | { state: "active"; soonestResetAt: number }
  | { state: "exhausted"; soonestResetAt: number | null }
  | { state: "unavailable" };

export interface PoolEvalOptions {
  /** Timestamp (ms) when `groups` were probed (`Date.parse(account.checkedAt)`), used to spot rolling unstarted Gemini reset times. */
  checkedAt?: number | null;
  /** Timestamp (ms) of the last successful keepalive ping on this (account, pool) to avoid re-pinging a freshly activated window. */
  recentlyPingedAt?: number | null;
}

export interface PersistedStaggerSlot {
  window: "weekly" | "5h";
  scheduledAt: number;
}

function isTrackedWindow(bucket: QuotaBucket, pool: KeepalivePool): boolean {
  const isWeekly = isWeeklyQuotaBucket(bucket.window, bucket.id);
  // Third-party (Claude / GPT) keepalive pings consume ~1.5% of weekly quota per ping;
  // only activate unstarted weekly windows there so 5h pings never burn weekly allowance.
  if (pool === "third-party") return isWeekly;
  const win = bucket.window.trim().toLowerCase();
  return win === "5h" || isWeekly;
}

function isRollingUnstartedReset(
  bucket: QuotaBucket,
  isWeekly: boolean,
  resetAt: number,
  options?: PoolEvalOptions,
): boolean {
  if (bucket.remainingFraction === null || bucket.remainingFraction < 0.999) return false;
  const checkedAt = options?.checkedAt ?? null;
  if (checkedAt === null || !Number.isFinite(checkedAt)) return false;

  const recentlyPingedAt = options?.recentlyPingedAt ?? null;
  if (
    recentlyPingedAt !== null &&
    Number.isFinite(recentlyPingedAt) &&
    checkedAt >= recentlyPingedAt - 5_000 &&
    checkedAt - recentlyPingedAt <= RECENT_PING_GRACE_MS
  ) {
    return false;
  }

  const expectedPeriod = isWeekly ? WEEKLY_PERIOD_MS : FIVE_HOUR_PERIOD_MS;
  const delta = resetAt - checkedAt;
  return Math.abs(delta - expectedPeriod) <= ROLLING_RESET_TOLERANCE_MS;
}

function parseCheckedAtMs(checkedAt: string | null | undefined): number | null {
  if (!checkedAt) return null;
  const parsed = Date.parse(checkedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Evaluates whether a quota pool on an account needs a keepalive ping, needs a fresh
 * `/usage` probe because its reset timestamp passed, is already actively counting down,
 * is exhausted (must not ping), or has no usable bucket metadata.
 */
export function evaluatePoolKeepaliveState(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: KeepalivePool,
  now = Date.now(),
  options?: PoolEvalOptions,
): PoolKeepaliveState {
  const group = groupForPool(groups, pool);
  if (!group) return { state: "unavailable" };

  const tracked = group.buckets.filter((bucket) => !bucket.disabled && isTrackedWindow(bucket, pool));
  if (tracked.length === 0) return { state: "unavailable" };

  let soonestFutureReset: number | null = null;
  let hasExpired = false;
  let hasUnstarted = false;
  let hasExhausted = false;

  for (const bucket of tracked) {
    const isWeekly = isWeeklyQuotaBucket(bucket.window, bucket.id);
    const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
    const hasValidReset = Number.isFinite(resetAt);
    const expired = hasValidReset && resetAt <= now;
    const rollingUnstarted = hasValidReset && !expired && isRollingUnstartedReset(bucket, isWeekly, resetAt, options);

    if (hasValidReset && resetAt > now && !rollingUnstarted) {
      soonestFutureReset = soonestFutureReset === null ? resetAt : Math.min(soonestFutureReset, resetAt);
    }

    if (!expired && bucket.remainingFraction !== null && bucket.remainingFraction <= 0) {
      hasExhausted = true;
    }

    if (expired) {
      hasExpired = true;
    } else if (
      rollingUnstarted ||
      (!hasValidReset && bucket.remainingFraction !== null && bucket.remainingFraction >= 0.999)
    ) {
      hasUnstarted = true;
    }
  }

  if (hasExhausted) {
    return { state: "exhausted", soonestResetAt: soonestFutureReset };
  }
  if (hasExpired) {
    return { state: "needs-refresh" };
  }
  if (hasUnstarted) {
    return { state: "needs-ping" };
  }
  if (soonestFutureReset !== null) {
    return { state: "active", soonestResetAt: soonestFutureReset };
  }
  return { state: "unavailable" };
}

interface PoolWindowSnapshot {
  weeklyResetAt: number | null;
  weeklyUnstarted: boolean;
  weeklyRemaining: number | null;
  fiveHourResetAt: number | null;
  fiveHourUnstarted: boolean;
  fiveHourRemaining: number | null;
}

function inspectPoolWindows(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: KeepalivePool,
  now: number,
  options?: PoolEvalOptions,
): PoolWindowSnapshot | null {
  const group = groupForPool(groups, pool);
  if (!group) return null;

  let weeklyResetAt: number | null = null;
  let weeklyUnstarted = false;
  let weeklyRemaining: number | null = null;
  let fiveHourResetAt: number | null = null;
  let fiveHourUnstarted = false;
  let fiveHourRemaining: number | null = null;
  let foundTracked = false;

  for (const bucket of group.buckets) {
    if (bucket.disabled || !isTrackedWindow(bucket, pool)) continue;
    foundTracked = true;
    const isWeekly = isWeeklyQuotaBucket(bucket.window, bucket.id);
    const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
    const hasValidReset = Number.isFinite(resetAt);
    const expired = hasValidReset && resetAt <= now;
    const rollingUnstarted = hasValidReset && !expired && isRollingUnstartedReset(bucket, isWeekly, resetAt, options);
    const hasActiveFutureReset = hasValidReset && resetAt > now && !rollingUnstarted;
    const unstarted =
      rollingUnstarted ||
      (!hasValidReset && bucket.remainingFraction !== null && bucket.remainingFraction >= 0.999);

    if (isWeekly) {
      if (hasActiveFutureReset && (weeklyResetAt === null || resetAt < weeklyResetAt)) {
        weeklyResetAt = resetAt;
      }
      if (!expired && unstarted) weeklyUnstarted = true;
      if (hasActiveFutureReset && bucket.remainingFraction !== null) {
        weeklyRemaining =
          weeklyRemaining === null ? bucket.remainingFraction : Math.min(weeklyRemaining, bucket.remainingFraction);
      }
    } else {
      if (hasActiveFutureReset && (fiveHourResetAt === null || resetAt < fiveHourResetAt)) {
        fiveHourResetAt = resetAt;
      }
      if (!expired && unstarted) fiveHourUnstarted = true;
      if (hasActiveFutureReset && bucket.remainingFraction !== null) {
        fiveHourRemaining =
          fiveHourRemaining === null ? bucket.remainingFraction : Math.min(fiveHourRemaining, bucket.remainingFraction);
      }
    }
  }

  return foundTracked
    ? {
        weeklyResetAt,
        weeklyUnstarted,
        weeklyRemaining,
        fiveHourResetAt,
        fiveHourUnstarted,
        fiveHourRemaining,
      }
    : null;
}

function normalizePhase(deltaMs: number, periodMs: number): number {
  const mod = deltaMs % periodMs;
  return mod < 0 ? mod + periodMs : mod;
}

interface CircularStaggerResult {
  deferred: Map<string, number>;
  released: Map<string, number>;
}

/**
 * Computes deferred and immediately-released activation timestamps for pending accounts on
 * a circular window of length `periodMs` (168h for weekly, 5h for short window) using
 * D'Hondt largest-gap insertion so resets converge to uniform spacing across accounts.
 *
 * Preserves previously persisted `existingSlots` (both future deferred slots and already-due
 * released slots) so reloads, repeated schedule() passes, anchor shifts, or minor delays
 * never push a due slot back by an entire period.
 */
function planCircularStagger(options: {
  periodMs: number;
  anchorResetTimes: readonly number[];
  pendingAccountIds: readonly string[];
  activeRemainingSum: number;
  now: number;
  existingSlots?: ReadonlyMap<string, number>;
}): CircularStaggerResult {
  const { periodMs, anchorResetTimes, pendingAccountIds, activeRemainingSum, now, existingSlots } = options;
  const deferred = new Map<string, number>();
  const released = new Map<string, number>();
  const totalEligible = anchorResetTimes.length + pendingAccountIds.length;
  if (pendingAccountIds.length === 0 || totalEligible <= 1) return { deferred, released };

  const placedPhases = anchorResetTimes.map((resetAt) => normalizePhase(resetAt - now, periodMs));
  const unassigned: string[] = [];
  let releasedImmediate = false;

  // Step 1: honor persisted slots first. If persisted slot(s) are already due (now >= savedAt - tolerance),
  // release the earliest overdue slot immediately and keep its due timestamp (<= now) in `released` so
  // subsequent schedule()/Stage-2 passes stay idempotent; any additional simultaneously-overdue slots fall
  // back to `unassigned` so they re-spread instead of clustering.
  let earliestOverdueId: string | null = null;
  let earliestOverdueAt = Infinity;
  for (const id of pendingAccountIds) {
    const savedAt = existingSlots?.get(id);
    if (savedAt !== undefined && Number.isFinite(savedAt) && savedAt <= now + STAGGER_FIRE_TOLERANCE_MS) {
      if (savedAt < earliestOverdueAt) {
        earliestOverdueAt = savedAt;
        earliestOverdueId = id;
      }
    }
  }
  for (const id of pendingAccountIds) {
    const savedAt = existingSlots?.get(id);
    if (savedAt !== undefined && Number.isFinite(savedAt)) {
      if (id === earliestOverdueId) {
        released.set(id, Math.min(savedAt, now));
        releasedImmediate = true;
        placedPhases.push(0);
        continue;
      }
      if (savedAt > now + STAGGER_FIRE_TOLERANCE_MS && savedAt <= now + periodMs) {
        deferred.set(id, savedAt);
        placedPhases.push(normalizePhase(savedAt - now, periodMs));
        continue;
      }
    }
    unassigned.push(id);
  }

  // Step 2: safety valve — if no account is active or usable remaining quota across active accounts
  // is below half an account, release one pending account immediately (preferring unassigned, else
  // the soonest deferred slot) so normal work is never starved.
  const needsSafetyRelease =
    !releasedImmediate && (anchorResetTimes.length === 0 || activeRemainingSum < STAGGER_LOW_QUOTA_THRESHOLD);
  if (needsSafetyRelease) {
    if (unassigned.length > 0) {
      const id = unassigned.shift()!;
      released.set(id, now);
      releasedImmediate = true;
      placedPhases.push(0);
    } else if (deferred.size > 0) {
      let soonestId: string | null = null;
      let soonestAt = Infinity;
      for (const [id, at] of deferred.entries()) {
        if (at < soonestAt) {
          soonestAt = at;
          soonestId = id;
        }
      }
      if (soonestId !== null) {
        deferred.delete(soonestId);
        released.set(soonestId, now);
        releasedImmediate = true;
        placedPhases.push(0);
      }
    }
  }

  // Step 3: steady-state anti-drift — if activating one unassigned account right now already leaves
  // at least 75% of the ideal uniform spacing to the nearest existing anchor/slot, fire immediately.
  if (!releasedImmediate && unassigned.length > 0 && placedPhases.length > 0) {
    const minOkGap = (periodMs / totalEligible) * STAGGER_MIN_GAP_RATIO;
    const distFromNow = Math.min(...placedPhases.map((phase) => Math.min(phase, periodMs - phase)));
    if (distFromNow >= minOkGap) {
      const id = unassigned.shift()!;
      released.set(id, now);
      releasedImmediate = true;
      placedPhases.push(0);
    }
  }

  if (unassigned.length === 0) return { deferred, released };

  if (placedPhases.length === 0) {
    const id = unassigned.shift()!;
    released.set(id, now);
    placedPhases.push(0);
    if (unassigned.length === 0) return { deferred, released };
  }

  placedPhases.sort((a, b) => a - b);
  const gaps: Array<{ start: number; length: number; count: number }> = [];
  for (let i = 0; i < placedPhases.length; i += 1) {
    const start = placedPhases[i]!;
    const end = i + 1 < placedPhases.length ? placedPhases[i + 1]! : placedPhases[0]! + periodMs;
    gaps.push({ start, length: Math.max(0, end - start), count: 0 });
  }

  // D'Hondt largest-average allocation: each unassigned account goes into the gap that yields
  // the widest resulting spacing.
  for (let n = 0; n < unassigned.length; n += 1) {
    let best = gaps[0]!;
    let bestScore = best.length / (best.count + 1);
    for (let i = 1; i < gaps.length; i += 1) {
      const candidate = gaps[i]!;
      const score = candidate.length / (candidate.count + 1);
      if (score > bestScore + 1e-6) {
        best = candidate;
        bestScore = score;
      }
    }
    best.count += 1;
  }

  const slotPhases: number[] = [];
  for (const gap of gaps) {
    if (gap.count <= 0) continue;
    for (let r = 1; r <= gap.count; r += 1) {
      const rawPhase = normalizePhase(gap.start + (gap.length * r) / (gap.count + 1), periodMs);
      const nearNow = rawPhase <= STAGGER_FIRE_TOLERANCE_MS || periodMs - rawPhase <= STAGGER_FIRE_TOLERANCE_MS;
      slotPhases.push(nearNow ? 0 : rawPhase);
    }
  }
  slotPhases.sort((a, b) => a - b);

  for (let i = 0; i < unassigned.length; i += 1) {
    const id = unassigned[i]!;
    const phase = slotPhases[i] ?? 0;
    if (phase > 0) {
      deferred.set(id, Math.round(now + phase));
    } else {
      released.set(id, now);
    }
  }

  return { deferred, released };
}

export interface StaggerDeferredTarget {
  accountId: string;
  label: string;
  pool: KeepalivePool;
  window: "weekly" | "5h";
  scheduledAtMs: number;
}

export interface KeepaliveStaggerPlan {
  deferredByKey: Map<string, StaggerDeferredTarget>;
  releasedByKey: Map<string, StaggerDeferredTarget>;
  deferred: KeepaliveDeferred[];
}

/**
 * Computes which `needs-ping` (account, pool) pairs should be deferred to spread weekly
 * and/or 5-hour quota window resets across accounts.
 */
export function computeKeepaliveStaggerPlan(
  state: AccountsState,
  options: {
    pools: readonly KeepalivePool[];
    stagger: KeepaliveStaggerMode;
    now?: number;
    isCoolingDown?: (account: AccountSummary, pool: KeepalivePool, now: number) => boolean;
    /** Accounts currently backed off after failure or lacking a runnable model; excluded from pending slots. */
    isSkipped?: (account: AccountSummary, pool: KeepalivePool, now: number) => boolean;
    /** Per-(accountId:pool) timestamp of the most recent successful keepalive ping. */
    recentlyPingedAt?: ReadonlyMap<string, number>;
    /** Persisted fixed activation slots keyed by `accountId:pool`. */
    existingSlots?: ReadonlyMap<string, PersistedStaggerSlot>;
  },
): KeepaliveStaggerPlan {
  const deferredByKey = new Map<string, StaggerDeferredTarget>();
  const releasedByKey = new Map<string, StaggerDeferredTarget>();
  if (options.stagger === "off" || options.pools.length === 0) {
    return { deferredByKey, releasedByKey, deferred: [] };
  }

  const now = options.now ?? Date.now();
  const isCoolingDown =
    options.isCoolingDown ??
    ((account: AccountSummary, pool: KeepalivePool, at: number) =>
      account.cooldowns.some((entry) => (entry.pool === "all" || entry.pool === pool) && Date.parse(entry.until) > at));
  const isSkipped = options.isSkipped ?? (() => false);

  const eligibleAccounts = state.accounts.filter(
    (account) => account.usable && account.status === "signed-in" && Boolean(account.quota),
  );
  if (eligibleAccounts.length <= 1) {
    return { deferredByKey, releasedByKey, deferred: [] };
  }

  for (const pool of options.pools) {
    const weeklyAnchors: number[] = [];
    const weeklyPending: AccountSummary[] = [];
    const weeklyExisting = new Map<string, number>();
    let weeklyActiveRemaining = 0;

    const fiveHourAnchors: number[] = [];
    const fiveHourPending: AccountSummary[] = [];
    const fiveHourExisting = new Map<string, number>();
    let fiveHourActiveRemaining = 0;

    for (const account of eligibleAccounts) {
      const key = `${account.id}:${pool}`;
      const evalOpts: PoolEvalOptions = {
        checkedAt: parseCheckedAtMs(account.checkedAt),
        recentlyPingedAt: options.recentlyPingedAt?.get(key) ?? null,
      };
      const snap = inspectPoolWindows(account.quota, pool, now, evalOpts);
      if (!snap) continue;
      const evaluated = evaluatePoolKeepaliveState(account.quota, pool, now, evalOpts);
      const cooling = isCoolingDown(account, pool, now);
      const skipped = cooling || isSkipped(account, pool, now);
      const countsForSafety = !cooling && account.fallbackEnabled !== false;
      const savedSlot = options.existingSlots?.get(key);

      if (snap.weeklyResetAt !== null) {
        weeklyAnchors.push(snap.weeklyResetAt);
        if (countsForSafety && snap.weeklyRemaining !== null && snap.weeklyRemaining > 0) {
          weeklyActiveRemaining += snap.weeklyRemaining;
        }
      } else if (!skipped && evaluated.state === "needs-ping" && snap.weeklyUnstarted) {
        weeklyPending.push(account);
        if (savedSlot?.window === "weekly") weeklyExisting.set(account.id, savedSlot.scheduledAt);
      }

      if (pool === "gemini") {
        if (snap.fiveHourResetAt !== null) {
          fiveHourAnchors.push(snap.fiveHourResetAt);
          const weeklyExhausted = snap.weeklyRemaining !== null && snap.weeklyRemaining <= 0;
          if (countsForSafety && !weeklyExhausted && snap.fiveHourRemaining !== null && snap.fiveHourRemaining > 0) {
            fiveHourActiveRemaining += snap.fiveHourRemaining;
          }
        } else if (!skipped && evaluated.state === "needs-ping" && !snap.weeklyUnstarted && snap.fiveHourUnstarted) {
          fiveHourPending.push(account);
          if (savedSlot?.window === "5h") fiveHourExisting.set(account.id, savedSlot.scheduledAt);
        }
      }
    }

    const weeklyResult = planCircularStagger({
      periodMs: WEEKLY_PERIOD_MS,
      anchorResetTimes: weeklyAnchors,
      pendingAccountIds: weeklyPending.map((a) => a.id),
      activeRemainingSum: weeklyActiveRemaining,
      now,
      existingSlots: weeklyExisting,
    });

    for (const account of weeklyPending) {
      const key = `${account.id}:${pool}`;
      const deferredAt = weeklyResult.deferred.get(account.id);
      if (deferredAt !== undefined) {
        deferredByKey.set(key, {
          accountId: account.id,
          label: account.label,
          pool,
          window: "weekly",
          scheduledAtMs: deferredAt,
        });
      } else {
        const releasedAt = weeklyResult.released.get(account.id) ?? now;
        releasedByKey.set(key, {
          accountId: account.id,
          label: account.label,
          pool,
          window: "weekly",
          scheduledAtMs: releasedAt,
        });
        if (pool === "gemini") {
          // Account will activate immediately on weekly, which also starts its 5h window at `now`.
          fiveHourAnchors.push(now + FIVE_HOUR_PERIOD_MS);
        }
      }
    }

    if (pool === "gemini" && options.stagger === "all" && fiveHourPending.length > 0) {
      const fiveHourResult = planCircularStagger({
        periodMs: FIVE_HOUR_PERIOD_MS,
        anchorResetTimes: fiveHourAnchors,
        pendingAccountIds: fiveHourPending.map((a) => a.id),
        activeRemainingSum: fiveHourActiveRemaining,
        now,
        existingSlots: fiveHourExisting,
      });

      for (const account of fiveHourPending) {
        const key = `${account.id}:${pool}`;
        const deferredAt = fiveHourResult.deferred.get(account.id);
        if (deferredAt !== undefined) {
          deferredByKey.set(key, {
            accountId: account.id,
            label: account.label,
            pool,
            window: "5h",
            scheduledAtMs: deferredAt,
          });
        } else {
          const releasedAt = fiveHourResult.released.get(account.id) ?? now;
          releasedByKey.set(key, {
            accountId: account.id,
            label: account.label,
            pool,
            window: "5h",
            scheduledAtMs: releasedAt,
          });
        }
      }
    }
  }

  const deferred: KeepaliveDeferred[] = [...deferredByKey.values()]
    .sort((a, b) => a.scheduledAtMs - b.scheduledAtMs || a.accountId.localeCompare(b.accountId))
    .map((entry) => ({
      accountId: entry.accountId,
      label: entry.label,
      pool: entry.pool,
      window: entry.window,
      scheduledAt: new Date(entry.scheduledAtMs).toISOString(),
    }));

  return { deferredByKey, releasedByKey, deferred };
}

function effortRank(modelId: string): number {
  const match = EFFORT_SUFFIX.exec(modelId);
  if (!match) return 2;
  switch (match[1]!.toLowerCase()) {
    case "none":
    case "minimal":
      return 0;
    case "low":
      return 1;
    case "medium":
      return 3;
    case "high":
      return 4;
    case "xhigh":
      return 5;
    case "max":
      return 6;
    default:
      return 4;
  }
}

function familyRank(modelId: string, pool: KeepalivePool): number {
  const lower = modelId.toLowerCase();
  const hasToken = (re: RegExp) => re.test(lower);
  if (pool === "third-party") {
    if (hasToken(/(?:^|[-_/])(haiku|mini|nano|flash|lite)(?:$|[-_/])/)) return 0;
    if (hasToken(/(?:^|[-_/])sonnet(?:$|[-_/])/)) return 1;
    if (hasToken(/(?:^|[-_/])opus(?:$|[-_/])/)) return 2;
    return 3;
  }
  if (hasToken(/(?:^|[-_/])(flash|lite|nano|mini)(?:$|[-_/])/)) return 0;
  if (hasToken(/(?:^|[-_/])hydrogen(?:$|[-_/])/)) return 1;
  if (hasToken(/(?:^|[-_/])carbon(?:$|[-_/])/)) return 2;
  if (hasToken(/(?:^|[-_/])(pro|neon)(?:$|[-_/])/)) return 3;
  return 4;
}

/**
 * Picks the lightest non-orchestrator model ID belonging to `pool` from an account's
 * `agy models` catalog. Never hardcodes a user-specific model name.
 */
export function selectKeepaliveModel(
  models: readonly string[] | null | undefined,
  pool: KeepalivePool,
): string | null {
  if (!models || models.length === 0) return null;
  const candidates = [...new Set(models.map((id) => id.trim()).filter(Boolean))].filter((id) => {
    if (!VALID_MODEL_ID.test(id)) return false;
    if (/orchestrator/i.test(id)) return false;
    return quotaPoolForModel(id) === pool;
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const effortDiff = effortRank(a) - effortRank(b);
    if (effortDiff !== 0) return effortDiff;
    const familyDiff = familyRank(a, pool) - familyRank(b, pool);
    if (familyDiff !== 0) return familyDiff;
    return a.localeCompare(b);
  });
  return candidates[0] ?? null;
}

export interface KeepaliveAccountServiceLike {
  backgroundAccess: AccountService["backgroundAccess"];
  init(): Promise<void>;
  agy(): Promise<string | null>;
  state(): Promise<AccountsState>;
  quotaKeepaliveSettings(): QuotaKeepaliveSettings;
  refreshOne(accountId: string, options?: { skipPlan?: boolean; timeoutMs?: number }): Promise<void>;
  ensureAccountProfile(accountId: string): Promise<void>;
  notifyChange(): void;
}

export interface KeepaliveModelCatalogLike {
  listModelsForAccount(accountId: string, refresh?: boolean): Promise<string[] | null>;
}

export interface KeepaliveControllerOptions {
  now?: () => number;
  sendPing?: typeof sendKeepalivePing;
  cleanConversation?: typeof cleanKeepaliveConversation;
  successCooldownMs?: number;
  refreshRetryCooldownMs?: number;
  resetSettleDelayMs?: number;
  maxSleepMs?: number;
  minScheduleDelayMs?: number;
  concurrency?: number;
  /** Optional path to persist assigned stagger slots across plugin reloads (null = in-memory only). */
  staggerStatePath?: string | null;
}

interface PoolThrottle {
  nextAllowedAt: number;
  failures: number;
}

export class QuotaKeepaliveController {
  private readonly now: () => number;
  private readonly sendPing: typeof sendKeepalivePing;
  private readonly cleanConversation: typeof cleanKeepaliveConversation;
  private readonly successCooldownMs: number;
  private readonly refreshRetryCooldownMs: number;
  private readonly resetSettleDelayMs: number;
  private readonly maxSleepMs: number;
  private readonly minScheduleDelayMs: number;
  private readonly concurrency: number;
  private readonly staggerStatePath: string | null;

  private readonly throttles = new Map<string, PoolThrottle>();
  private readonly lastPingOkAt = new Map<string, number>();
  private readonly persistedSlots = new Map<string, PersistedStaggerSlot>();
  private readonly recentAttempts: KeepaliveAttempt[] = [];
  private deferredEntries: KeepaliveDeferred[] = [];
  private timer: NodeJS.Timeout | null = null;
  private nextCheckAt: number | null = null;
  private currentProgress: KeepaliveProgress | null = null;
  private started = false;
  private disposed = false;
  private running = false;
  private inflight: Promise<{ triggered: number; attempts: KeepaliveAttempt[] }> | null = null;

  constructor(
    private readonly service: KeepaliveAccountServiceLike | AccountService,
    private readonly orchestrator: KeepaliveModelCatalogLike | OrchestratorSettings,
    options: KeepaliveControllerOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.sendPing = options.sendPing ?? sendKeepalivePing;
    this.cleanConversation = options.cleanConversation ?? cleanKeepaliveConversation;
    this.successCooldownMs = options.successCooldownMs ?? SUCCESS_COOLDOWN_MS;
    this.refreshRetryCooldownMs = options.refreshRetryCooldownMs ?? REFRESH_RETRY_COOLDOWN_MS;
    this.resetSettleDelayMs = options.resetSettleDelayMs ?? RESET_SETTLE_DELAY_MS;
    this.maxSleepMs = options.maxSleepMs ?? MAX_SLEEP_MS;
    this.minScheduleDelayMs = options.minScheduleDelayMs ?? MIN_SCHEDULE_DELAY_MS;
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
    this.staggerStatePath = options.staggerStatePath ?? null;
    this.loadPersistedSlots();
  }

  private loadPersistedSlots(): void {
    if (!this.staggerStatePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.staggerStatePath, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const slotsRecord =
        raw.slots && typeof raw.slots === "object" && !Array.isArray(raw.slots)
          ? (raw.slots as Record<string, unknown>)
          : raw;
      for (const [key, val] of Object.entries(slotsRecord)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        if (
          (rec.window === "weekly" || rec.window === "5h") &&
          typeof rec.scheduledAt === "number" &&
          Number.isFinite(rec.scheduledAt)
        ) {
          this.persistedSlots.set(key, { window: rec.window, scheduledAt: rec.scheduledAt });
        }
      }
      if (raw.lastPingOkAt && typeof raw.lastPingOkAt === "object" && !Array.isArray(raw.lastPingOkAt)) {
        for (const [key, val] of Object.entries(raw.lastPingOkAt as Record<string, unknown>)) {
          if (typeof val === "number" && Number.isFinite(val)) {
            this.lastPingOkAt.set(key, val);
          }
        }
      }
    } catch {
      // Missing or unreadable stagger state file: start fresh.
    }
  }

  private savePersistedSlots(): void {
    if (!this.staggerStatePath) return;
    try {
      const now = this.now();
      const slots: Record<string, PersistedStaggerSlot> = {};
      for (const [key, slot] of [...this.persistedSlots.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        slots[key] = slot;
      }
      const lastPingOkAt: Record<string, number> = {};
      const maxAgeMs = 24 * 60 * 60_000;
      for (const [key, at] of [...this.lastPingOkAt.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        if (Number.isFinite(at) && now - at <= maxAgeMs) {
          lastPingOkAt[key] = at;
        }
      }
      const dir = path.dirname(this.staggerStatePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.staggerStatePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 2, slots, lastPingOkAt }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.staggerStatePath);
    } catch {
      // Non-fatal: in-memory state still works for the current process lifetime.
    }
  }

  private syncPersistedSlotsFromPlan(
    state: AccountsState,
    plan: KeepaliveStaggerPlan,
    settings: QuotaKeepaliveSettings,
    now: number,
  ): void {
    let dirty = false;
    const staggerMode = settings.stagger ?? "off";
    if (!settings.enabled || staggerMode === "off") {
      if (this.persistedSlots.size > 0) {
        this.persistedSlots.clear();
        this.savePersistedSlots();
      }
      return;
    }

    const poolSet = new Set(settings.pools);
    const accountsById = new Map(state.accounts.map((acc) => [acc.id, acc]));

    // Only delete an existing slot on terminal/invalidating transitions (account removed/signed-out,
    // pool/window no longer staggered, or window confirmed active/started/exhausted/unavailable).
    // Preserve slots across failure backoff, cooldown, transient errors, missing quota, auth-in-progress,
    // and needs-refresh so a due slot is never dropped before the ping succeeds.
    for (const [key, slot] of [...this.persistedSlots.entries()]) {
      const sep = key.lastIndexOf(":");
      if (sep <= 0) {
        this.persistedSlots.delete(key);
        dirty = true;
        continue;
      }
      const accId = key.slice(0, sep);
      const pool = key.slice(sep + 1) as KeepalivePool;
      if (!poolSet.has(pool) || (staggerMode === "weekly" && slot.window === "5h")) {
        this.persistedSlots.delete(key);
        dirty = true;
        continue;
      }
      const account = accountsById.get(accId);
      if (!account || !account.usable || account.status === "signed-out") {
        this.persistedSlots.delete(key);
        dirty = true;
        continue;
      }
      if (
        account.status !== "signed-in" ||
        !account.quota ||
        !this.service.backgroundAccess(account.id).current() ||
        this.hasActivePoolCooldown(account, pool, now) ||
        this.isThrottled(account.id, pool, now)
      ) {
        continue;
      }
      const evalOpts = this.evalOptionsFor(account, pool);
      const evaluated = evaluatePoolKeepaliveState(account.quota, pool, now, evalOpts);
      if (evaluated.state === "needs-refresh") continue;
      if (evaluated.state === "active" || evaluated.state === "exhausted" || evaluated.state === "unavailable") {
        this.persistedSlots.delete(key);
        dirty = true;
        continue;
      }
      const snap = inspectPoolWindows(account.quota, pool, now, evalOpts);
      if (
        snap &&
        ((slot.window === "weekly" && !snap.weeklyUnstarted) || (slot.window === "5h" && !snap.fiveHourUnstarted))
      ) {
        this.persistedSlots.delete(key);
        dirty = true;
      }
    }

    // Persist both deferred slots (> now) and released-immediate slots (<= now) so repeated
    // schedule()/Stage-2 passes stay strictly idempotent until the ping succeeds.
    for (const [key, entry] of [...plan.deferredByKey.entries(), ...plan.releasedByKey.entries()]) {
      const prev = this.persistedSlots.get(key);
      if (!prev || prev.window !== entry.window || prev.scheduledAt !== entry.scheduledAtMs) {
        this.persistedSlots.set(key, { window: entry.window, scheduledAt: entry.scheduledAtMs });
        dirty = true;
      }
    }
    if (dirty) this.savePersistedSlots();
  }

  private isThrottled(accountId: string, pool: KeepalivePool, now: number): boolean {
    const throttle = this.throttles.get(this.key(accountId, pool));
    return Boolean(throttle && throttle.nextAllowedAt > now);
  }

  private evalOptionsFor(account: AccountSummary, pool: KeepalivePool): PoolEvalOptions {
    return {
      checkedAt: parseCheckedAtMs(account.checkedAt),
      recentlyPingedAt: this.lastPingOkAt.get(this.key(account.id, pool)) ?? null,
    };
  }

  private key(accountId: string, pool: KeepalivePool): string {
    return `${accountId}:${pool}`;
  }

  status(): QuotaKeepaliveStatus {
    return {
      running: this.running,
      nextCheckAt: this.nextCheckAt ? new Date(this.nextCheckAt).toISOString() : null,
      recentAttempts: this.recentAttempts.map((entry) => ({ ...entry })),
      progress: this.currentProgress ? { ...this.currentProgress } : null,
      ...(this.deferredEntries.length > 0
        ? { deferred: this.deferredEntries.map((entry) => ({ ...entry })) }
        : {}),
    };
  }

  private setDeferred(next: readonly KeepaliveDeferred[]): boolean {
    const same =
      next.length === this.deferredEntries.length &&
      next.every((entry, idx) => {
        const prev = this.deferredEntries[idx]!;
        return (
          prev.accountId === entry.accountId &&
          prev.pool === entry.pool &&
          prev.window === entry.window &&
          prev.scheduledAt === entry.scheduledAt
        );
      });
    if (same) return false;
    this.deferredEntries = next.map((entry) => ({ ...entry }));
    return true;
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    void this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  resetAccount(accountId: string): void {
    const prefix = `${accountId}:`;
    let stateChanged = false;
    for (const key of [...this.throttles.keys()]) {
      if (key.startsWith(prefix)) this.throttles.delete(key);
    }
    for (const key of [...this.lastPingOkAt.keys()]) {
      if (key.startsWith(prefix)) {
        this.lastPingOkAt.delete(key);
        stateChanged = true;
      }
    }
    for (const key of [...this.persistedSlots.keys()]) {
      if (key.startsWith(prefix)) {
        this.persistedSlots.delete(key);
        stateChanged = true;
      }
    }
    if (stateChanged) this.savePersistedSlots();
    if (this.started && !this.disposed) {
      void this.schedule();
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextCheckAt = null;
  }

  private recordAttempt(attempt: KeepaliveAttempt): void {
    this.recentAttempts.unshift(attempt);
    if (this.recentAttempts.length > MAX_RECENT_ATTEMPTS) {
      this.recentAttempts.length = MAX_RECENT_ATTEMPTS;
    }
  }

  private hasActivePoolCooldown(account: AccountSummary, pool: KeepalivePool, now: number): boolean {
    return account.cooldowns.some(
      (entry) => (entry.pool === "all" || entry.pool === pool) && Date.parse(entry.until) > now,
    );
  }

  /** Computes the next wall-clock timestamp when an automatic check should wake up, or null if disabled. */
  computeNextWakeAt(
    state: AccountsState,
    settings: QuotaKeepaliveSettings,
    now = this.now(),
    precomputedPlan?: KeepaliveStaggerPlan,
  ): number | null {
    if (!settings.enabled || settings.pools.length === 0) return null;
    if (!state.agyPath) return now + this.maxSleepMs;

    let earliest: number | null = null;
    const consider = (at: number) => {
      const clamped = Math.max(now + this.minScheduleDelayMs, at);
      earliest = earliest === null ? clamped : Math.min(earliest, clamped);
    };

    const staggerPlan =
      precomputedPlan ??
      computeKeepaliveStaggerPlan(state, {
        pools: settings.pools,
        stagger: settings.stagger ?? "off",
        now,
        isCoolingDown: (acc, pool, at) => this.hasActivePoolCooldown(acc, pool, at),
        isSkipped: (acc, pool, at) =>
          !this.service.backgroundAccess(acc.id).current() || this.isThrottled(acc.id, pool, at),
        recentlyPingedAt: this.lastPingOkAt,
        existingSlots: this.persistedSlots,
      });

    for (const account of state.accounts) {
      if (!account.usable) continue;
      if (account.status === "signed-out") continue;
      if (!this.service.backgroundAccess(account.id).current()) {
        // Sign-in or auth operation in progress: wait for change notification instead of spinning at 2s.
        consider(now + this.maxSleepMs);
        continue;
      }
      if (account.status !== "signed-in" || !account.quota) {
        // Account hasn't been probed yet (or errored transiently): fall back to maxSleepMs sweep.
        consider(now + this.maxSleepMs);
        continue;
      }
      for (const pool of settings.pools) {
        const key = this.key(account.id, pool);
        const throttle = this.throttles.get(key);
        const evaluated = evaluatePoolKeepaliveState(account.quota, pool, now, this.evalOptionsFor(account, pool));

        if (this.hasActivePoolCooldown(account, pool, now)) {
          const cooldownUntil = Math.max(
            ...account.cooldowns
              .filter((c) => c.pool === "all" || c.pool === pool)
              .map((c) => Date.parse(c.until))
              .filter(Number.isFinite),
          );
          if (Number.isFinite(cooldownUntil)) consider(cooldownUntil + 5_000);
          continue;
        }

        if (evaluated.state === "needs-ping") {
          const deferred = staggerPlan.deferredByKey.get(key);
          const baseDue = deferred ? deferred.scheduledAtMs : now + this.minScheduleDelayMs;
          const dueAt = throttle && throttle.nextAllowedAt > baseDue ? throttle.nextAllowedAt : baseDue;
          consider(dueAt);
        } else if (evaluated.state === "needs-refresh") {
          const dueAt = throttle && throttle.nextAllowedAt > now ? throttle.nextAllowedAt : now + this.minScheduleDelayMs;
          consider(dueAt);
        } else if (evaluated.state === "active" || (evaluated.state === "exhausted" && evaluated.soonestResetAt !== null)) {
          const resetAt = evaluated.soonestResetAt!;
          const dueAt = Math.max(resetAt + this.resetSettleDelayMs, throttle?.nextAllowedAt ?? 0);
          consider(dueAt);
        } else {
          consider(now + this.maxSleepMs);
        }
      }
    }

    if (earliest === null) return null;
    return earliest;
  }

  async schedule(): Promise<void> {
    if (this.disposed || !this.started || this.running) return;
    await this.service.init();
    if (this.disposed || this.running) return;

    const settings = this.service.quotaKeepaliveSettings();
    if (!settings.enabled || settings.pools.length === 0) {
      const hadTimer = this.nextCheckAt !== null;
      const deferredChanged = this.setDeferred([]);
      if (this.persistedSlots.size > 0) {
        this.persistedSlots.clear();
        this.savePersistedSlots();
      }
      this.clearTimer();
      if (hadTimer || deferredChanged) this.service.notifyChange();
      return;
    }

    const state = await this.service.state();
    if (this.disposed || this.running) return;

    const now = this.now();
    const staggerPlan = computeKeepaliveStaggerPlan(state, {
      pools: settings.pools,
      stagger: settings.stagger ?? "off",
      now,
      isCoolingDown: (acc, pool, at) => this.hasActivePoolCooldown(acc, pool, at),
      isSkipped: (acc, pool, at) =>
        !this.service.backgroundAccess(acc.id).current() || this.isThrottled(acc.id, pool, at),
      recentlyPingedAt: this.lastPingOkAt,
      existingSlots: this.persistedSlots,
    });
    this.syncPersistedSlotsFromPlan(state, staggerPlan, settings, now);
    const deferredChanged = this.setDeferred(staggerPlan.deferred);
    const dueAt = this.computeNextWakeAt(state, settings, now, staggerPlan);
    if (dueAt === null) {
      this.clearTimer();
      if (deferredChanged) this.service.notifyChange();
      return;
    }

    if (this.timer && this.nextCheckAt !== null && Math.abs(this.nextCheckAt - dueAt) < 1_000) {
      if (deferredChanged) this.service.notifyChange();
      return;
    }

    this.clearTimer();
    this.nextCheckAt = dueAt;
    // Cap each single setTimeout to maxSleepMs to survive clock jumps/sleep cleanly,
    // while keeping nextCheckAt set to the real earliest quota reset time.
    const delay = Math.min(Math.max(50, dueAt - now), this.maxSleepMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      if (this.now() < dueAt - 1_000) {
        // Heartbeat wake before actual due time: re-arm silently without running a pass.
        void this.schedule();
        return;
      }
      this.nextCheckAt = null;
      void this.runPass({ manual: false })
        .catch((error: unknown) => {
          console.error("dsh-paseo/antigravity: quota keepalive pass failed", error);
        });
    }, delay);
    this.timer.unref?.();
    if (deferredChanged) this.service.notifyChange();
  }

  /** Manually triggers an immediate keepalive check/ping pass (ignores automatic failure backoff). */
  async runNow(options: { accountId?: string; pool?: KeepalivePool; ignoreStagger?: boolean } = {}): Promise<{
    triggered: number;
    attempts: KeepaliveAttempt[];
  }> {
    return this.runPass({
      manual: true,
      accountId: options.accountId,
      pool: options.pool,
      ignoreStagger: options.ignoreStagger,
    });
  }

  async runPass(options: {
    manual: boolean;
    accountId?: string;
    pool?: KeepalivePool;
    ignoreStagger?: boolean;
  }): Promise<{ triggered: number; attempts: KeepaliveAttempt[] }> {
    if (this.inflight) return this.inflight;
    const task = this.executePass(options).finally(async () => {
      this.running = false;
      this.currentProgress = null;
      this.inflight = null;
      if (!this.disposed) {
        if (this.started) {
          await this.schedule().catch(() => undefined);
        }
        this.service.notifyChange();
      }
    });
    this.running = true;
    this.inflight = task;
    this.service.notifyChange();
    return task;
  }

  private async executePass(options: {
    manual: boolean;
    accountId?: string;
    pool?: KeepalivePool;
    ignoreStagger?: boolean;
  }): Promise<{ triggered: number; attempts: KeepaliveAttempt[] }> {
    await this.service.init();
    if (this.disposed) return { triggered: 0, attempts: [] };

    const settings = this.service.quotaKeepaliveSettings();
    if (!options.manual && !settings.enabled) {
      return { triggered: 0, attempts: [] };
    }

    const pools: KeepalivePool[] = options.pool
      ? [options.pool]
      : settings.pools.length > 0
        ? [...settings.pools]
        : options.manual
          ? ["gemini", "third-party"]
          : [];
    if (pools.length === 0) return { triggered: 0, attempts: [] };

    const agyPath = await this.service.agy();
    if (!agyPath) return { triggered: 0, attempts: [] };

    const initialState = await this.service.state();
    const candidates = initialState.accounts.filter((account) => {
      if (!account.usable || account.status === "signed-out") return false;
      if (options.accountId && account.id !== options.accountId) return false;
      return true;
    });

    const attempts: KeepaliveAttempt[] = [];
    let triggered = 0;
    const total = candidates.length;
    let completed = 0;
    const activeTasks = new Map<
      string,
      {
        accountId: string;
        label: string;
        stage: KeepaliveProgress["stage"];
        pool: KeepalivePool | null;
        model: string | null;
      }
    >();

    const stagePriority: Record<KeepaliveProgress["stage"], number> = {
      pinging: 3,
      cleaning: 2,
      refreshing: 1,
    };

    const syncProgress = () => {
      if (this.disposed) return;
      let picked:
        | {
            accountId: string;
            label: string;
            stage: KeepaliveProgress["stage"];
            pool: KeepalivePool | null;
            model: string | null;
          }
        | null = null;
      for (const task of activeTasks.values()) {
        if (!picked || stagePriority[task.stage] >= stagePriority[picked.stage]) {
          picked = task;
        }
      }
      this.currentProgress = picked
        ? {
            stage: picked.stage,
            accountId: picked.accountId,
            label: picked.label,
            pool: picked.pool,
            ...(picked.model ? { model: picked.model } : {}),
            completed,
            total,
            activeCount: activeTasks.size,
          }
        : null;
      this.service.notifyChange();
    };

    const updateProgress = (
      account: AccountSummary,
      stage: KeepaliveProgress["stage"],
      pool: KeepalivePool | null,
      model: string | null = null,
    ) => {
      activeTasks.set(account.id, {
        accountId: account.id,
        label: account.label,
        stage,
        pool,
        model,
      });
      syncProgress();
    };

    // Stage 1: concurrently refresh accounts whose quota is missing or has an expired reset time;
    // when staggering is active and any account needs work, also refresh stale (>30m) snapshots
    // so stagger decisions never plan from hours-old quota readings.
    const effectiveStagger: KeepaliveStaggerMode = options.ignoreStagger ? "off" : (settings.stagger ?? "off");
    const stage1Now = this.now();
    const anyNeedsWork = candidates.some(
      (account) =>
        account.status !== "signed-in" ||
        !account.quota ||
        pools.some((pool) => {
          const ev = evaluatePoolKeepaliveState(account.quota, pool, stage1Now, this.evalOptionsFor(account, pool));
          return ev.state === "needs-refresh" || ev.state === "needs-ping";
        }),
    );

    const toRefresh = candidates.filter((account) => {
      if (account.status !== "signed-in" || !account.quota) return true;
      const hasExpiredPool = pools.some((pool) => {
        const ev = evaluatePoolKeepaliveState(account.quota, pool, stage1Now, this.evalOptionsFor(account, pool));
        if (ev.state !== "needs-refresh") return false;
        if (options.manual) return true;
        const throttle = this.throttles.get(this.key(account.id, pool));
        return !throttle || throttle.nextAllowedAt <= stage1Now;
      });
      if (hasExpiredPool) return true;
      if (effectiveStagger !== "off" && anyNeedsWork) {
        const checkedAt = parseCheckedAtMs(account.checkedAt);
        if (checkedAt === null || stage1Now - checkedAt > STALE_SNAPSHOT_MS) return true;
      }
      return false;
    });

    await runPool(toRefresh, this.concurrency, async (account) => {
      if (this.disposed) return;
      updateProgress(account, "refreshing", null);
      try {
        await this.service.refreshOne(account.id, { skipPlan: true }).catch(() => undefined);
      } finally {
        activeTasks.delete(account.id);
        syncProgress();
      }
    });
    if (this.disposed) return { triggered: 0, attempts: [] };

    // Stage 2: compute a single unified stagger plan over the latest state so concurrent
    // workers never race to activate multiple accounts into the same window slot.
    const refreshedState = await this.service.state();
    if (this.disposed) return { triggered: 0, attempts: [] };
    const planNow = this.now();
    const staggerPlan = computeKeepaliveStaggerPlan(refreshedState, {
      pools,
      stagger: effectiveStagger,
      now: planNow,
      isCoolingDown: (acc, pool, at) => this.hasActivePoolCooldown(acc, pool, at),
      isSkipped: (acc, pool, at) =>
        !this.service.backgroundAccess(acc.id).current() || (!options.manual && this.isThrottled(acc.id, pool, at)),
      recentlyPingedAt: this.lastPingOkAt,
      existingSlots: this.persistedSlots,
    });
    if (!options.accountId && !options.pool && !options.ignoreStagger) {
      this.syncPersistedSlotsFromPlan(refreshedState, staggerPlan, settings, planNow);
      this.setDeferred(staggerPlan.deferred);
    }

    const readyCandidates = refreshedState.accounts.filter((account) => {
      if (!account.usable || account.status !== "signed-in" || !account.quota) return false;
      if (options.accountId && account.id !== options.accountId) return false;
      return true;
    });

    await runPool(readyCandidates, this.concurrency, async (account) => {
      if (this.disposed) return;
      try {
        let refreshedAfterPing = false;
        const access = this.service.backgroundAccess(account.id);
        const current = () => !this.disposed && access.current();
        for (const pool of pools) {
          if (!current()) break;
          const checkNow = this.now();
          if (this.hasActivePoolCooldown(account, pool, checkNow)) continue;

          const key = this.key(account.id, pool);
          const throttle = this.throttles.get(key);
          if (!options.manual && throttle && throttle.nextAllowedAt > checkNow) continue;

          const evaluated = evaluatePoolKeepaliveState(
            account.quota,
            pool,
            checkNow,
            this.evalOptionsFor(account, pool),
          );
          if (evaluated.state === "needs-refresh") {
            // Even right after refreshing, reset_time is still in the past (backend settle lag):
            // back off briefly so we never spin in a tight refresh loop.
            this.throttles.set(key, {
              nextAllowedAt: checkNow + this.refreshRetryCooldownMs,
              failures: throttle?.failures ?? 0,
            });
            continue;
          }
          if (evaluated.state !== "needs-ping") {
            // Window is already active or exhausted; clear stale failure counters if active.
            if (evaluated.state === "active" && throttle && throttle.failures > 0) {
              this.throttles.delete(key);
            }
            continue;
          }

          // Respect stagger schedule unless caller explicitly requested ignoreStagger.
          if (staggerPlan.deferredByKey.has(key)) {
            continue;
          }

          // Resolve the lightest available model in this pool dynamically from `agy models`.
          updateProgress(account, "refreshing", pool);
          let modelIds = await this.orchestrator.listModelsForAccount(account.id, false).catch(() => null);
          if (!current()) return;
          let model = selectKeepaliveModel(modelIds, pool);
          if (!model) {
            modelIds = await this.orchestrator.listModelsForAccount(account.id, true).catch(() => null);
            if (!current()) return;
            model = selectKeepaliveModel(modelIds, pool);
          }
          if (!model) {
            const failures = (throttle?.failures ?? 0) + 1;
            const backoff = FAILURE_BACKOFF_STEPS_MS[Math.min(failures - 1, FAILURE_BACKOFF_STEPS_MS.length - 1)]!;
            this.throttles.set(key, { nextAllowedAt: checkNow + backoff, failures });
            const attempt: KeepaliveAttempt = {
              accountId: account.id,
              label: account.label,
              pool,
              model: null,
              at: new Date(checkNow).toISOString(),
              status: "failed",
              detail: `No available model found in the ${pool} pool`,
            };
            this.recordAttempt(attempt);
            attempts.push(attempt);
            continue;
          }

          const pingResult = await access.run(async (signal) => {
            if (account.id !== SYSTEM_ACCOUNT_ID) await this.service.ensureAccountProfile(account.id);
            if (!current()) return null;
            updateProgress(account, "pinging", pool, model);
            return this.sendPing(agyPath, account.id, model, { current, signal });
          });
          if (!pingResult || !current()) return;
          const finishedAt = this.now();

          let cleaned: boolean | undefined;
          let cleanDetail: string | undefined;
          const conversationId = pingResult.kind === "signed-out" ? null : pingResult.conversationId;
          if (settings.autoClean && conversationId) {
            updateProgress(account, "cleaning", pool, model);
            const cleanRes = await access.run((signal) =>
              this.cleanConversation(agyPath, account.id, conversationId, { current, signal }));
            if (!cleanRes || !current()) return;
            cleaned = cleanRes.cleaned;
            if (!cleanRes.cleaned && cleanRes.detail) {
              cleanDetail = cleanRes.detail;
              console.warn(
                `dsh-paseo/antigravity: failed to clean keepalive conversation ${conversationId} for ${account.id}: ${cleanRes.detail}`,
              );
            }
          }

          if (pingResult.kind === "ok") {
            triggered += 1;
            this.lastPingOkAt.set(key, finishedAt);
            this.persistedSlots.delete(key);
            this.savePersistedSlots();
            this.throttles.set(key, {
              nextAllowedAt: finishedAt + this.successCooldownMs,
              failures: 0,
            });
            const attempt: KeepaliveAttempt = {
              accountId: account.id,
              label: account.label,
              pool,
              model,
              at: new Date(finishedAt).toISOString(),
              status: "ok",
              ...(cleaned !== undefined ? { cleaned } : {}),
              ...(cleanDetail ? { detail: `Cleanup failed: ${cleanDetail}` } : {}),
            };
            this.recordAttempt(attempt);
            attempts.push(attempt);
            refreshedAfterPing = true;
          } else if (pingResult.kind === "signed-out") {
            this.throttles.set(key, {
              nextAllowedAt: finishedAt + FAILURE_BACKOFF_STEPS_MS[FAILURE_BACKOFF_STEPS_MS.length - 1]!,
              failures: FAILURE_BACKOFF_STEPS_MS.length,
            });
            const attempt: KeepaliveAttempt = {
              accountId: account.id,
              label: account.label,
              pool,
              model,
              at: new Date(finishedAt).toISOString(),
              status: "failed",
              detail: pingResult.detail,
            };
            this.recordAttempt(attempt);
            attempts.push(attempt);
            // Refresh account status so signed-out state propagates to the UI and halts further pings.
            await this.service.refreshOne(account.id, { skipPlan: true }).catch(() => undefined);
            break;
          } else {
            const failures = (throttle?.failures ?? 0) + 1;
            const backoff = FAILURE_BACKOFF_STEPS_MS[Math.min(failures - 1, FAILURE_BACKOFF_STEPS_MS.length - 1)]!;
            this.throttles.set(key, { nextAllowedAt: finishedAt + backoff, failures });
            const attempt: KeepaliveAttempt = {
              accountId: account.id,
              label: account.label,
              pool,
              model,
              at: new Date(finishedAt).toISOString(),
              status: "failed",
              ...(cleaned !== undefined ? { cleaned } : {}),
              detail: pingResult.detail,
            };
            this.recordAttempt(attempt);
            attempts.push(attempt);
          }
        }

        if (refreshedAfterPing && current()) {
          updateProgress(account, "refreshing", null);
          await this.service.refreshOne(account.id, { skipPlan: true }).catch(() => undefined);
        }
      } finally {
        completed += 1;
        activeTasks.delete(account.id);
        syncProgress();
      }
    });

    return { triggered, attempts };
  }
}
