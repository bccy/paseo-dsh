import {
  SYSTEM_ACCOUNT_ID,
  groupForPool,
  isWeeklyQuotaBucket,
  quotaPoolForModel,
  type AccountSummary,
  type AccountsState,
  type KeepaliveAttempt,
  type KeepalivePool,
  type KeepaliveProgress,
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

function isTrackedWindow(bucket: QuotaBucket): boolean {
  const win = bucket.window.trim().toLowerCase();
  return win === "5h" || isWeeklyQuotaBucket(bucket.window, bucket.id);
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
): PoolKeepaliveState {
  const group = groupForPool(groups, pool);
  if (!group) return { state: "unavailable" };

  const tracked = group.buckets.filter((bucket) => !bucket.disabled && isTrackedWindow(bucket));
  if (tracked.length === 0) return { state: "unavailable" };

  let soonestFutureReset: number | null = null;
  let hasExpired = false;
  let hasUnstarted = false;
  let hasExhausted = false;

  for (const bucket of tracked) {
    const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
    const hasValidReset = Number.isFinite(resetAt);
    const expired = hasValidReset && resetAt <= now;

    if (hasValidReset && resetAt > now) {
      soonestFutureReset = soonestFutureReset === null ? resetAt : Math.min(soonestFutureReset, resetAt);
    }

    if (!expired && bucket.remainingFraction !== null && bucket.remainingFraction <= 0) {
      hasExhausted = true;
    }

    if (expired) {
      hasExpired = true;
    } else if (!hasValidReset && bucket.remainingFraction !== null && bucket.remainingFraction >= 0.999) {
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

  private readonly throttles = new Map<string, PoolThrottle>();
  private readonly recentAttempts: KeepaliveAttempt[] = [];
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
    };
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
    for (const key of this.throttles.keys()) {
      if (key.startsWith(prefix)) this.throttles.delete(key);
    }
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
  ): number | null {
    if (!settings.enabled || settings.pools.length === 0) return null;

    let earliest: number | null = null;
    const consider = (at: number) => {
      const clamped = Math.max(now + this.minScheduleDelayMs, at);
      earliest = earliest === null ? clamped : Math.min(earliest, clamped);
    };

    for (const account of state.accounts) {
      if (!account.usable) continue;
      if (account.status === "signed-out") continue;
      if (account.status !== "signed-in" || !account.quota) {
        // Account hasn't been probed yet (or errored transiently): fall back to maxSleepMs sweep.
        consider(now + this.maxSleepMs);
        continue;
      }
      for (const pool of settings.pools) {
        const throttle = this.throttles.get(this.key(account.id, pool));
        const evaluated = evaluatePoolKeepaliveState(account.quota, pool, now);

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

        if (evaluated.state === "needs-ping" || evaluated.state === "needs-refresh") {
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
    if (this.disposed || !this.started) return;
    await this.service.init();
    if (this.disposed) return;

    const settings = this.service.quotaKeepaliveSettings();
    if (!settings.enabled || settings.pools.length === 0) {
      const hadTimer = this.nextCheckAt !== null;
      this.clearTimer();
      if (hadTimer) this.service.notifyChange();
      return;
    }

    const state = await this.service.state();
    if (this.disposed) return;

    const now = this.now();
    const dueAt = this.computeNextWakeAt(state, settings, now);
    if (dueAt === null) {
      this.clearTimer();
      return;
    }

    if (this.timer && this.nextCheckAt !== null && Math.abs(this.nextCheckAt - dueAt) < 1_000) {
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
  }

  /** Manually triggers an immediate keepalive check/ping pass (ignores automatic failure backoff). */
  async runNow(options: { accountId?: string; pool?: KeepalivePool } = {}): Promise<{
    triggered: number;
    attempts: KeepaliveAttempt[];
  }> {
    return this.runPass({
      manual: true,
      accountId: options.accountId,
      pool: options.pool,
    });
  }

  async runPass(options: {
    manual: boolean;
    accountId?: string;
    pool?: KeepalivePool;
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

    await runPool(candidates, this.concurrency, async (initialAccount) => {
      if (this.disposed) return;
      try {
        const now = this.now();

        // Determine whether this account needs a fresh `/usage` probe before evaluating pings.
        let account = initialAccount;
        const needsInitialRefresh =
          account.status !== "signed-in" ||
          !account.quota ||
          pools.some((pool) => {
            const ev = evaluatePoolKeepaliveState(account.quota, pool, now);
            if (ev.state !== "needs-refresh") return false;
            if (options.manual) return true;
            const throttle = this.throttles.get(this.key(account.id, pool));
            return !throttle || throttle.nextAllowedAt <= now;
          });

        if (needsInitialRefresh) {
          updateProgress(account, "refreshing", null);
          await this.service.refreshOne(account.id, { skipPlan: true }).catch(() => undefined);
          if (this.disposed) return;
          const refreshedState = await this.service.state();
          const latest = refreshedState.accounts.find((entry) => entry.id === account.id);
          if (!latest || !latest.usable || latest.status !== "signed-in" || !latest.quota) return;
          account = latest;
        }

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

          const evaluated = evaluatePoolKeepaliveState(account.quota, pool, checkNow);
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
        activeTasks.delete(initialAccount.id);
        syncProgress();
      }
    });

    return { triggered, attempts };
  }
}
