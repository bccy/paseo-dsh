import {
  accountSupportsModel,
  groupForPool,
  isProbeTimedOut,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackStrategy,
  type ModelQuotaPool,
  type QuotaBucket,
  type QuotaGroup,
} from "../../shared/antigravity/contracts";
import { percent, safeLocale } from "./format";

export { accountSupportsModel, groupForPool };

export interface GeminiQuotaPair {
  readonly fiveHour: QuotaBucket | null;
  readonly weekly: QuotaBucket | null;
}

const QUOTA_WINDOW_MS: Readonly<Record<string, number>> = {
  "5h": 5 * 3_600_000,
  daily: 86_400_000,
  weekly: 7 * 86_400_000,
  monthly: 30 * 86_400_000,
};

/** Absorbs binary rounding when the remaining fraction lands right on the 2% tolerance. */
const PACE_TOLERANCE = 1e-9;

export interface QuotaPace {
  /** Fraction of the window still ahead, clamped to 0..1: the quota a uniform pace would leave. */
  readonly timeLeft: number;
  /** remainingFraction - timeLeft; negative means usage is ahead of a uniform pace. */
  readonly delta: number;
  /** Rounded percentage points ahead of pace; 0 while on pace. */
  readonly aheadPercent: number;
  readonly status: "on-pace" | "ahead";
  /** Success while on pace, warning under 20% ahead, danger from 20% ahead. */
  readonly tone: "success" | "warning" | "danger";
}

/**
 * Compares a bucket's remaining quota with the quota a uniform pace would leave by `now`.
 * Returns `null` when unknown window, missing reset/remaining value, disabled, or expired.
 */
export function quotaPace(bucket: QuotaBucket | null | undefined, now = Date.now()): QuotaPace | null {
  if (!bucket || bucket.disabled || bucket.remainingFraction === null || !bucket.resetTime) return null;
  if (isBucketResetExpired(bucket, now)) return null;
  const duration = QUOTA_WINDOW_MS[bucket.window.trim().toLowerCase()];
  if (!duration) return null;
  const resetAt = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetAt)) return null;
  const timeLeft = Math.max(0, Math.min(1, (resetAt - now) / duration));
  const delta = bucket.remainingFraction - timeLeft;
  if (delta >= -0.02 - PACE_TOLERANCE) {
    return { timeLeft, delta, aheadPercent: 0, status: "on-pace", tone: "success" };
  }
  const aheadPercent = Math.round(-delta * 100);
  return {
    timeLeft,
    delta,
    aheadPercent,
    status: "ahead",
    tone: aheadPercent >= 20 ? "danger" : "warning",
  };
}

/** True when a bucket's reported reset timestamp has already passed. */
export function isBucketResetExpired(bucket: QuotaBucket | null | undefined, now = Date.now()): boolean {
  if (!bucket || bucket.disabled || !bucket.resetTime) return false;
  const at = Date.parse(bucket.resetTime);
  return Number.isFinite(at) && at <= now;
}

export function bucketForWindow(group: QuotaGroup | null | undefined, window: string): QuotaBucket | null {
  return (
    group?.buckets.find((bucket) => bucket.window.trim().toLowerCase() === window && !bucket.disabled) ??
    null
  );
}

/**
 * Extracts only the Gemini quota group's active 5-hour and weekly buckets.
 * Returns `null` when no Gemini group or neither window is available.
 */
export function extractGeminiQuota(
  groups: readonly QuotaGroup[] | null | undefined,
): GeminiQuotaPair | null {
  if (!groups || groups.length === 0) return null;
  const group = groupForPool(groups, "gemini");
  if (!group) return null;
  const fiveHour = bucketForWindow(group, "5h");
  const weekly = bucketForWindow(group, "weekly");
  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly };
}

/** Minimum remaining fraction (0..1) across all active buckets of `pool`, or -1 when unknown. */
export function poolRemainingFraction(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.max(poolRemainingFraction(groups, "gemini", now), poolRemainingFraction(groups, "third-party", now));
  const group = groupForPool(groups, pool);
  if (!group) return -1;
  let min = Infinity;
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.remainingFraction === null) continue;
    if (isBucketResetExpired(bucket, now)) continue;
    if (bucket.remainingFraction < min) min = bucket.remainingFraction;
  }
  return min === Infinity ? -1 : min;
}

function poolSoonestReset(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.min(poolSoonestReset(groups, "gemini", now), poolSoonestReset(groups, "third-party", now));
  const group = groupForPool(groups, pool);
  if (!group) return Infinity;
  let earliest = Infinity;
  for (const bucket of group.buckets) {
    if (bucket.disabled || !bucket.resetTime) continue;
    const at = Date.parse(bucket.resetTime);
    if (Number.isFinite(at) && at > now && at < earliest) earliest = at;
  }
  return earliest;
}

export function activeCooldownForModel(
  account: AccountSummary,
  model: string | null | undefined,
  now = Date.now(),
): AccountCooldown | null {
  const active = account.cooldowns.filter((entry) => Date.parse(entry.until) > now);
  if (!active.length) return null;
  if (!model || !model.trim()) return active[0] ?? null;
  const pool = quotaPoolForModel(model);
  return active.find((entry) => entry.pool === "all" || entry.pool === pool) ?? null;
}

/**
 * Compact remaining-time countdown until reset:
 * - < 1h: "45分" / "45m" (or "<1分" / "<1m")
 * - 1h..24h: "2时15分" / "3小时" ("2h15m" / "3h")
 * - >= 24h: "3天12时" / "4天" ("3d12h" / "4d")
 * Returns `null` when missing, invalid, disabled, or already expired.
 */
export function smartResetLabel(
  bucket: QuotaBucket | null | undefined,
  locale = "en",
  now = Date.now(),
): string | null {
  if (!bucket || bucket.disabled || !bucket.resetTime) return null;
  const at = Date.parse(bucket.resetTime);
  if (!Number.isFinite(at) || at <= now) return null;
  const diffMs = at - now;
  const zh = safeLocale(locale).toLowerCase().startsWith("zh");
  if (diffMs < 60_000) {
    return zh ? "<1分" : "<1m";
  }
  const totalMinutes = Math.round(diffMs / 60_000);
  if (totalMinutes < 60) {
    return zh ? `${totalMinutes}分` : `${totalMinutes}m`;
  }
  if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (zh) return mins > 0 ? `${hours}时${mins}分` : `${hours}小时`;
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  }
  const totalHours = Math.round(diffMs / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (zh) return remHours > 0 ? `${days}天${remHours}时` : `${days}天`;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function compactQuotaSummary(
  account: AccountSummary,
  model: string | null | undefined,
  locale: string,
  now = Date.now(),
  options?: { readonly includeReset?: boolean },
): string | null {
  const pool = model && model.trim() ? quotaPoolForModel(model) : "gemini";
  const group = groupForPool(account.quota, pool);
  if (!group) return null;
  const fiveHour = bucketForWindow(group, "5h");
  const weekly = bucketForWindow(group, "weekly");
  const includeReset = options?.includeReset === true;
  const fmt = (bucket: QuotaBucket | null, tag: string) => {
    if (!bucket || bucket.remainingFraction === null || isBucketResetExpired(bucket, now)) return null;
    const base = `${tag} ${percent(bucket.remainingFraction, locale)}`;
    if (!includeReset) return base;
    const reset = smartResetLabel(bucket, locale, now);
    return reset ? `${base} (${reset})` : base;
  };
  const parts = [fmt(fiveHour, "5h"), fmt(weekly, "7d")].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Local preview of Auto routing for the draft composer, matching server `pickBestSync` rules. */
export function pickBestLocal(
  accounts: readonly AccountSummary[],
  model: string | null | undefined,
  strategy: FallbackStrategy,
  now = Date.now(),
): AccountSummary | null {
  const hasModel = Boolean(model && model.trim());
  const pool = hasModel ? quotaPoolForModel(model) : null;
  const candidates: Array<{ account: AccountSummary; orderIndex: number; score: number; soonestReset: number }> = [];
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!;
    if (!account.usable || !account.fallbackEnabled || account.status === "signed-out" || isProbeTimedOut(account)) continue;
    if (activeCooldownForModel(account, model, now)) continue;
    if (hasModel && accountSupportsModel(account, model) === false) continue;
    const score = poolRemainingFraction(account.quota, pool, now);
    if (score === 0) continue;
    candidates.push({
      account,
      orderIndex: index,
      score,
      soonestReset: poolSoonestReset(account.quota, pool, now),
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aSigned = a.account.status === "signed-in" ? 1 : 0;
    const bSigned = b.account.status === "signed-in" ? 1 : 0;
    if (bSigned !== aSigned) return bSigned - aSigned;
    if (strategy === "quota" && b.score !== a.score) return b.score - a.score;
    if (strategy === "reset" && a.soonestReset !== b.soonestReset) return a.soonestReset - b.soonestReset;
    return a.orderIndex - b.orderIndex;
  });
  return candidates[0]?.account ?? null;
}
