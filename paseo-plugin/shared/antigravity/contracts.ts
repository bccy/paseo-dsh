/**
 * Shared RPC contracts, subscription definitions, timeline kinds, and schemas
 * for the integrated Antigravity Console capabilities inside `dsh-paseo`.
 *
 * Kept strictly runtime-neutral (`@getpaseo/plugin` + `zod` only; zero `node:*`
 * imports, Hermes/React Native safe) so both the daemon server and client UI
 * share one source of truth.
 *
 * Note: context-window usage RPC/schemas are intentionally omitted (the
 * Antigravity context window pill is excluded).
 *
 * @module dsh-paseo/shared/antigravity/contracts
 */
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** The built-in provider this module works with. */
export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/**
 * Agent metadata key that names the account an Antigravity agent currently runs on.
 * Absent (or "default") means the system sign-in that `agy` uses on its own.
 */
export const ACCOUNT_METADATA_KEY = "antigravity-accounts.account";

/**
 * Agent metadata key that holds a queued account switch to be consumed on the next session open.
 * Stores `{ accountId, requestId, source }` (and reads legacy plain string values).
 */
export const PENDING_ACCOUNT_METADATA_KEY = "antigravity-accounts.pendingAccount";

/**
 * Agent metadata key that records the confirmed live session account for a given configured
 * `ACCOUNT_METADATA_KEY` (`forAccount`).
 */
export const RUNTIME_ACCOUNT_METADATA_KEY = "antigravity-accounts.runtimeAccount";

/** Agent metadata keys recorded at `agent.create.before` for initial open routing. */
export const CREATED_MODEL_METADATA_KEY = "antigravity-accounts.createdModel";
export const CREATED_AUTO_METADATA_KEY = "antigravity-accounts.createdAuto";
export const CREATED_REDIRECT_METADATA_KEY = "antigravity-accounts.createdRedirect";
/** Set at `agent.create.before` when the account came from global fallback without workspaceId, so initial `agent.open.before` can apply a workspace default on Paseo 0.17.1-0.17.4. */
export const CREATED_DEFAULT_SOURCE_METADATA_KEY = "antigravity-accounts.createdDefaultSource";

export interface PendingSwitchRecord {
  accountId: string;
  requestId: string;
  source: "user" | "fallback";
}

export interface RuntimeAccountRecord {
  accountId: string;
  forAccount: string;
  consumedRequestId?: string | null;
  confirmedAt: number;
}

/** Id of the system sign-in (the keychain login `agy` uses without this plugin). */
export const SYSTEM_ACCOUNT_ID = "default";

/** Synthetic account id used in usage analytics for requests without an observed account attribution. */
export const UNATTRIBUTED_ACCOUNT_ID = "unattributed";

/** Virtual default choice that lets the plugin pick the best eligible account per new agent. */
export const AUTO_ACCOUNT_ID = "auto";

/** True when a provider string (`antigravity` or `antigravity/<model>`) is Antigravity. */
export function isAntigravityProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return provider.split("/")[0] === ANTIGRAVITY_PROVIDER_ID;
}

/**
 * True when an older Paseo host/SDK rejected `filter: { includeBackground: true }` due to missing
 * background-workspaces / background-agents capability or unsupported filter parameters.
 */
export function isUnsupportedBackgroundFilterError(error: unknown): boolean {
  const failure = error as { name?: string; code?: unknown; message?: unknown } | null;
  const message = typeof failure?.message === "string" ? failure.message : String(error ?? "");
  if (failure?.name === "AbortError" || /\babort(?:ed)?\b|\bcancell?ed\b/i.test(message)) return false;
  if (failure?.code === -32602 || /^unsupported$/i.test(message)) return true;
  if (/update the host to use background (?:workspaces|agents)/i.test(message)) return true;
  return (
    /includeBackground|\bfilter\b|background/i.test(message) &&
    /unknown|unrecognized|unsupported|not supported|unexpected|invalid|not allowed|not implemented|not available|update the host/i.test(
      message,
    )
  );
}

/** Reads the raw configured account id stored in `ACCOUNT_METADATA_KEY`; returns SYSTEM_ACCOUNT_ID when absent. */
export function configuredAccountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  const value = metadata?.[ACCOUNT_METADATA_KEY];
  return typeof value === "string" && value.length > 0 ? value : SYSTEM_ACCOUNT_ID;
}

/** Reads the confirmed runtime account record stored in `RUNTIME_ACCOUNT_METADATA_KEY`, if valid. */
export function runtimeAccountFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): RuntimeAccountRecord | null {
  const value = metadata?.[RUNTIME_ACCOUNT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.unconfirmed === true) return null;
  if (typeof record.accountId !== "string" || !record.accountId) return null;
  if (typeof record.forAccount !== "string" || !record.forAccount) return null;
  const confirmedAt = typeof record.confirmedAt === "number" && Number.isFinite(record.confirmedAt) ? record.confirmedAt : 0;
  const consumedRequestId =
    typeof record.consumedRequestId === "string" && record.consumedRequestId ? record.consumedRequestId : null;
  return { accountId: record.accountId, forAccount: record.forAccount, consumedRequestId, confirmedAt };
}

export function unconfirmedSwitchFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const value = metadata?.[RUNTIME_ACCOUNT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const targetAccountId = configuredAccountIdFromMetadata(metadata);
  if (record.unconfirmed !== true || typeof record.writeId !== "string" || !record.writeId ||
      typeof record.sourceAccountId !== "string" || !record.sourceAccountId ||
      record.targetAccountId !== targetAccountId) return null;
  return { writeId: record.writeId, sourceAccountId: record.sourceAccountId, targetAccountId };
}

/**
 * Reads the effective account id for an agent from metadata.
 * A staged switch keeps its previous runtime identity until the new session is confirmed.
 */
export function accountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  const configured = configuredAccountIdFromMetadata(metadata);
  const unconfirmed = unconfirmedSwitchFromMetadata(metadata);
  if (unconfirmed) return unconfirmed.sourceAccountId;
  const runtime = runtimeAccountFromMetadata(metadata);
  if (runtime && runtime.forAccount === configured) return runtime.accountId;
  return configured;
}

/** Reads a queued switch record stored in `PENDING_ACCOUNT_METADATA_KEY`, or null when absent/invalid. */
export function pendingSwitchFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): PendingSwitchRecord | null {
  const value = metadata?.[PENDING_ACCOUNT_METADATA_KEY];
  if (typeof value === "string" && value.length > 0) {
    return { accountId: value, requestId: `legacy:${value}`, source: "user" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.accountId !== "string" || !record.accountId) return null;
  if (typeof record.requestId !== "string" || !record.requestId) return null;
  const source = record.source === "fallback" ? "fallback" : "user";
  return { accountId: record.accountId, requestId: record.requestId, source };
}

/** Reads the queued target account id from metadata, or null when no switch is queued. */
export function pendingAccountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string | null {
  return pendingSwitchFromMetadata(metadata)?.accountId ?? null;
}

/** Quota pool a model draws from. */
export const quotaPoolSchema = z.enum(["gemini", "argon", "third-party", "unknown", "all"]);
export type QuotaPool = z.infer<typeof quotaPoolSchema>;
export type ModelQuotaPool = "gemini" | "argon" | "third-party";

/** Infers which agy quota pool a model id or label uses. */
export function quotaPoolForModel(model: string | null | undefined): ModelQuotaPool {
  const name = (model ?? "").trim().toLowerCase().replace(/^antigravity\//, "");
  if (name.startsWith("claude") || name.startsWith("gpt")) return "third-party";
  if (name.includes("argon")) return "argon";
  return "gemini";
}

/** True when a quota bucket represents a weekly limit window. */
export function isWeeklyQuotaBucket(windowName: string, bucketId: string): boolean {
  return windowName.trim().toLowerCase() === "weekly" || /weekly/i.test(bucketId);
}

/** Maps a group/bucket or model description to its canonical weekly pool key, when recognized. */
export function weeklyPoolKey(text: string): ModelQuotaPool | null {
  if (/claude|gpt|3p|third[ -]?party/i.test(text)) return "third-party";
  if (/argon/i.test(text)) return "argon";
  if (/gemini|orchestrator/i.test(text)) return "gemini";
  return null;
}

/** Resolves the weekly pool key for a quota bucket within `groupName`, preserving custom pool names. */
export function resolveWeeklyBucketPoolKey(groupName: string, bucketId: string): string {
  return weeklyPoolKey(`${groupName} ${bucketId}`) ?? (groupName || bucketId);
}

/**
 * Picks the primary QuotaGroup matching a model pool (`gemini`, `argon`, or `third-party`).
 * Shared between server routing and client UI so previews and enforcement never diverge.
 */
export function groupForPool(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool,
): QuotaGroup | null {
  if (!groups?.length) return null;
  if (pool === "third-party") {
    return (
      groups.find((group) => /claude|gpt|3p|third/i.test(group.name)) ??
      groups.find((group) => !/gemini|argon/i.test(group.name)) ??
      null
    );
  }
  if (pool === "argon") {
    return (
      groups.find((group) => /argon/i.test(group.name)) ??
      groups.find((group) => /gemini/i.test(group.name)) ??
      groups.find((group) => !/claude|gpt|3p|third/i.test(group.name)) ??
      null
    );
  }
  return (
    groups.find((group) => /gemini/i.test(group.name) && !/argon/i.test(group.name)) ??
    groups.find((group) => !/claude|gpt|3p|third|argon/i.test(group.name)) ??
    null
  );
}

/**
 * Reset-time ranking tuple for the "reset" (soonest reset) routing strategy.
 * Ranks weekly quota resets first; when tied (or absent), ranks active shorter-window
 * resets (e.g. 5h buckets that have started counting down, `remainingFraction < 1` or null),
 * and finally unstarted full (`1.0`) shorter buckets whose `resetTime` drifts with `checkedAt + window`.
 */
export interface ResetPriority {
  readonly weeklyReset: number;
  readonly shortReset: number;
  readonly unstartedShortReset: number;
}

/** Computes the reset-priority tuple for active buckets in `pool` (or all groups when `pool` is null). */
export function poolResetPriority(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): ResetPriority {
  const targetGroups = pool ? (groupForPool(groups, pool) ? [groupForPool(groups, pool)!] : []) : (groups ?? []);
  let weeklyReset = Infinity;
  let shortReset = Infinity;
  let unstartedShortReset = Infinity;
  for (const group of targetGroups) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !bucket.resetTime) continue;
      const at = Date.parse(bucket.resetTime);
      if (!Number.isFinite(at) || at <= now) continue;
      if (isWeeklyQuotaBucket(bucket.window, bucket.id)) {
        if (at < weeklyReset) weeklyReset = at;
      } else if (bucket.remainingFraction !== null && bucket.remainingFraction >= 1) {
        if (at < unstartedShortReset) unstartedShortReset = at;
      } else {
        if (at < shortReset) shortReset = at;
      }
    }
  }
  return { weeklyReset, shortReset, unstartedShortReset };
}

/** Merges multiple ResetPriority tuples (e.g. across Orchestrator candidate pools) by taking earliest per tier. */
export function mergeResetPriorities(priorities: readonly ResetPriority[]): ResetPriority {
  let weeklyReset = Infinity;
  let shortReset = Infinity;
  let unstartedShortReset = Infinity;
  for (const p of priorities) {
    if (p.weeklyReset < weeklyReset) weeklyReset = p.weeklyReset;
    if (p.shortReset < shortReset) shortReset = p.shortReset;
    if (p.unstartedShortReset < unstartedShortReset) unstartedShortReset = p.unstartedShortReset;
  }
  return { weeklyReset, shortReset, unstartedShortReset };
}

/** Compares two ResetPriority tuples ascending (earlier reset first; Infinity sorts last). */
export function compareResetPriority(a: ResetPriority, b: ResetPriority): number {
  if (a.weeklyReset !== b.weeklyReset) return a.weeklyReset - b.weeklyReset;
  if (a.shortReset !== b.shortReset) return a.shortReset - b.shortReset;
  if (a.unstartedShortReset !== b.unstartedShortReset) return a.unstartedShortReset - b.unstartedShortReset;
  return 0;
}

/**
 * Whether `account` supports `model` based on its cached `agy models` list.
 * Returns `null` when unknown (no model specified or catalog not yet loaded).
 */
export function accountSupportsModel(
  account: { supportedModels?: readonly string[] | null },
  model: string | null | undefined,
): boolean | null {
  if (!model || !account.supportedModels) return null;
  const normalize = (id: string) => id.trim().toLowerCase().replace(/^antigravity\//, "");
  const normalized = normalize(model);
  if (!normalized) return null;
  const alias = (value: string) =>
    value.replace(/[()]/g, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const modelAlias = alias(normalized);
  const effortSuffix = /-(minimal|low|medium|high|xhigh|max)$/;
  const stripped = normalized.replace(effortSuffix, "");
  return account.supportedModels.some((id) => {
    const candidate = normalize(id);
    if (candidate === normalized || (modelAlias !== "" && alias(candidate) === modelAlias)) return true;
    if (normalized === stripped && candidate.replace(effortSuffix, "") === normalized) return true;
    return false;
  });
}

export const accountIdSchema = z
  .string()
  .regex(/^(default|a[0-9a-f]{8})$/, "Unknown account id");

export const defaultAccountIdSchema = z.union([accountIdSchema, z.literal(AUTO_ACCOUNT_ID)]);
export type DefaultAccountId = z.infer<typeof defaultAccountIdSchema>;

export const accountLabelSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(40, "Use at most 40 characters");

export const accountNoteSchema = z.string().trim().max(80, "Use at most 80 characters");

export const quotaBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Provider period name, for example "weekly" or "5h". */
  window: z.string(),
  /** 0..1 of quota left; null when agy reports none. */
  remainingFraction: z.number().min(0).max(1).nullable(),
  /** ISO timestamp of the next reset, when reported. */
  resetTime: z.string().nullable(),
  disabled: z.boolean(),
});

export const quotaGroupSchema = z.object({
  name: z.string(),
  buckets: z.array(quotaBucketSchema),
});

export const accountStatusSchema = z.enum([
  /** agy answered with this account's quota. */
  "signed-in",
  /** agy asked to sign in. */
  "signed-out",
  /** Never checked yet. */
  "unknown",
  /** The last check failed for another reason; see statusDetail. */
  "error",
]);

export const failureReasonSchema = z.enum(["quota", "low-quota", "auth", "transient", "error"]);
export type FailureReason = z.infer<typeof failureReasonSchema>;

const createdRedirectSchema = z.object({
  from: accountIdSchema,
  to: accountIdSchema,
  reason: failureReasonSchema,
});

export function createdRedirectFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const parsed = createdRedirectSchema.safeParse(metadata?.[CREATED_REDIRECT_METADATA_KEY]);
  return parsed.success && parsed.data.from === configuredAccountIdFromMetadata(metadata) ? parsed.data : null;
}

export const accountCooldownSchema = z.object({
  pool: quotaPoolSchema,
  reason: failureReasonSchema,
  until: z.string(),
});
export type AccountCooldown = z.infer<typeof accountCooldownSchema>;

export const orchestratorChoiceSchema = z.object({
  /** String sets a specific model, null restores agy's default, undefined inherits global (for per-account overrides). */
  planner: z.string().nullable().optional(),
  executor: z.string().nullable().optional(),
});
export type OrchestratorChoice = z.infer<typeof orchestratorChoiceSchema>;

export const accountSummarySchema = z.object({
  id: accountIdSchema,
  label: z.string(),
  /** "system": agy's own keychain login. "profile": a login this plugin keeps in its own profile. */
  kind: z.enum(["system", "profile"]),
  /** New Antigravity agents get this account unless the composer picks another. */
  isDefaultForNewAgents: z.boolean(),
  status: accountStatusSchema,
  /** Google account email from agy's log, when known. */
  email: z.string().nullable(),
  /** The account's Google AI plan as agy names it, for example "Google AI Pro"; null until known. */
  plan: z.string().nullable(),
  /** Human-readable reason for status "error" or "signed-out", or a safety warning. */
  statusDetail: z.string().nullable(),
  /** ISO timestamp of the last status check. */
  checkedAt: z.string().nullable(),
  quota: z.array(quotaGroupSchema).nullable(),
  /** ISO timestamp; null for the system account. */
  createdAt: z.string().nullable(),
  /** False when the plugin found credentials stored outside the profile and refuses to launch it. */
  usable: z.boolean(),
  /** Whether automatic fallback may route turns onto this account. */
  fallbackEnabled: z.boolean(),
  /** Active fallback cooldowns on this account (by quota pool or whole account). */
  cooldowns: z.array(accountCooldownSchema),
  /** Per-account Orchestrator override for profile accounts; null inherits the global choice. */
  orchestratorOverride: orchestratorChoiceSchema.nullable(),
  /** Optional short user note/tag (for example "Main", "Claude only", or "Backup Ultra"). */
  note: z.string().nullable().default(null),
  /** Cached model IDs this account supports (`agy models`), or null when not yet queried. */
  supportedModels: z.array(z.string()).nullable().default(null),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;
export type QuotaGroup = z.infer<typeof quotaGroupSchema>;
export type QuotaBucket = z.infer<typeof quotaBucketSchema>;

/** Strategy used when picking the next account for fallback (or smart routing). */
export const fallbackStrategySchema = z.enum(["order", "quota", "reset"]);
export type FallbackStrategy = z.infer<typeof fallbackStrategySchema>;

/** Controls which accounts are probed by background quota and model-catalog refresh timers. */
export const backgroundRefreshModeSchema = z.enum(["all", "active", "manual"]);
export type BackgroundRefreshMode = z.infer<typeof backgroundRefreshModeSchema>;

/** Quota pools supported by automatic quota keepalive pings. */
export const keepalivePoolSchema = z.enum(["gemini", "third-party"]);
export type KeepalivePool = z.infer<typeof keepalivePoolSchema>;

/** Stagger mode for spreading keepalive pings across accounts instead of firing them all at once. */
export const keepaliveStaggerModeSchema = z.enum(["off", "weekly", "all"]);
export type KeepaliveStaggerMode = z.infer<typeof keepaliveStaggerModeSchema>;

/** Global settings for keeping 5-hour and 7-day rolling quota windows active after reset. */
export const quotaKeepaliveSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  pools: z.array(keepalivePoolSchema).default(["gemini", "third-party"]),
  /** Automatically remove the temporary keepalive conversation via `agy conversations clean`. */
  autoClean: z.boolean().default(true),
  /** Spread unstarted window activations across accounts: off, weekly only, or weekly + 5h. */
  stagger: keepaliveStaggerModeSchema.default("off"),
});
export type QuotaKeepaliveSettings = z.infer<typeof quotaKeepaliveSettingsSchema>;

export const keepaliveDeferredSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  pool: keepalivePoolSchema,
  window: z.enum(["weekly", "5h"]),
  scheduledAt: z.string(),
});
export type KeepaliveDeferred = z.infer<typeof keepaliveDeferredSchema>;

export const keepaliveAttemptSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  pool: keepalivePoolSchema,
  model: z.string().nullable(),
  at: z.string(),
  status: z.enum(["ok", "failed"]),
  cleaned: z.boolean().optional(),
  detail: z.string().nullable().optional(),
});
export type KeepaliveAttempt = z.infer<typeof keepaliveAttemptSchema>;

export const keepaliveProgressSchema = z.object({
  stage: z.enum(["refreshing", "pinging", "cleaning"]),
  accountId: accountIdSchema,
  label: z.string(),
  pool: keepalivePoolSchema.nullable(),
  model: z.string().nullable().optional(),
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative().optional(),
});
export type KeepaliveProgress = z.infer<typeof keepaliveProgressSchema>;

export const quotaKeepaliveStatusSchema = z.object({
  running: z.boolean(),
  nextCheckAt: z.string().nullable(),
  recentAttempts: z.array(keepaliveAttemptSchema),
  progress: keepaliveProgressSchema.nullable().optional(),
  deferred: z.array(keepaliveDeferredSchema).optional(),
});
export type QuotaKeepaliveStatus = z.infer<typeof quotaKeepaliveStatusSchema>;

/** Automatic account fallback when an Antigravity turn fails. */
export const fallbackSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Retries on the same account for errors that may pass (network, 5xx, unknown) before moving on. */
  retries: z.number().int().min(0).max(3),
  /** order: list order; quota: highest remaining quota for the model's pool; reset: soonest reset with quota left. */
  strategy: fallbackStrategySchema,
  /** Proactive switch threshold (0 disables; e.g. 0.05 switches when remaining <= 5%). */
  preemptiveThreshold: z.number().min(0).max(0.5).default(0),
});

export type FallbackSettings = z.infer<typeof fallbackSettingsSchema>;

export const quotaRecoveryEventSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  pool: quotaPoolSchema,
  recoveredAt: z.string(),
});
export type QuotaRecoveryEvent = z.infer<typeof quotaRecoveryEventSchema>;

export const refreshProgressSchema = z.object({
  /** True while a batch refresh-all run is in flight. */
  all: z.boolean(),
  /** Account ids currently being refreshed (manual single-account refresh or active probe during refresh-all). */
  activeAccountIds: z.array(accountIdSchema),
  /** Number of accounts completed so far in the current refresh-all batch. */
  completed: z.number().int().nonnegative(),
  /** Total accounts scheduled in the current refresh-all batch. */
  total: z.number().int().nonnegative(),
  /** ISO timestamp when the current refresh-all batch started, when known. */
  startedAt: z.string().nullable().optional(),
});
export type RefreshProgress = z.infer<typeof refreshProgressSchema>;

export const accountsStateSchema = z.object({
  /** Accounts in configured fallback priority order. */
  accounts: z.array(accountSummarySchema),
  /** Configured default for new agents: a specific account id, or "auto" for smart selection. */
  defaultAccountId: defaultAccountIdSchema,
  /** Concrete account id currently preferred, or null when "auto" has no eligible account. */
  resolvedDefaultAccountId: accountIdSchema.nullable().default(null),
  /** Resolved agy executable, or null when it was not found. */
  agyPath: z.string().nullable(),
  agyVersion: z.string().nullable(),
  /** Host-level problems to show above the list, for example "agy was not found". */
  problems: z.array(z.string()),
  fallback: fallbackSettingsSchema,
  /** Background quota/model refresh scope: all accounts, active default only, or manual/on-demand only. */
  backgroundRefresh: backgroundRefreshModeSchema.default("all"),
  /** Automatic 5h/7d quota window keepalive configuration (global across all signed-in accounts). */
  quotaKeepalive: quotaKeepaliveSettingsSchema.optional(),
  /** Runtime status and recent attempts of the quota keepalive scheduler. */
  quotaKeepaliveStatus: quotaKeepaliveStatusSchema.optional(),
  /** Optional per-workspace default account overrides keyed by workspaceId. */
  workspaceDefaults: z.record(z.string(), defaultAccountIdSchema).optional(),
  /** True while a background refreshAll or single-account refresh run is currently in flight. */
  refreshing: z.boolean().optional(),
  /** Detailed live progress for single-account and batch quota refreshes. */
  refreshProgress: refreshProgressSchema.optional(),
  /** Recently recovered accounts that transitioned from exhausted to available. */
  recentRecoveries: z.array(quotaRecoveryEventSchema).optional(),
  /** Increases on every change; clients can compare it with the watch event. */
  revision: z.number().int().nonnegative(),
});

export type AccountsState = z.infer<typeof accountsStateSchema>;

const empty = z.object({}).strict();

/** Lists accounts. `refresh: true` re-checks every account's sign-in and quota first (a few seconds). */
export const listAccountsRpc = defineRpc({
  name: "accounts.list",
  input: z.object({ refresh: z.boolean().optional() }).strict(),
  output: accountsStateSchema,
});

/** Re-checks one account (or all when accountId is omitted) and returns the new state. */
export const refreshAccountsRpc = defineRpc({
  name: "accounts.refresh",
  input: z.object({ accountId: accountIdSchema.optional(), async: z.boolean().optional() }).strict(),
  output: accountsStateSchema,
});

/** Sets or clears the default Antigravity account for a specific workspace/project. */
export const setWorkspaceDefaultAccountRpc = defineRpc({
  name: "accounts.set-workspace-default",
  input: z
    .object({
      workspaceId: z.string().trim().min(1).max(200),
      accountId: defaultAccountIdSchema.nullable(),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Creates a profile account. It starts signed out; call signIn.start next. */
export const createAccountRpc = defineRpc({
  name: "accounts.create",
  input: z.object({ label: accountLabelSchema }).strict(),
  output: z.object({ account: accountSummarySchema, state: accountsStateSchema }),
});

/** Renames an account. The system account can be renamed too (display only). */
export const renameAccountRpc = defineRpc({
  name: "accounts.rename",
  input: z.object({ accountId: accountIdSchema, label: accountLabelSchema }).strict(),
  output: accountsStateSchema,
});

/** Chooses the account new Antigravity agents get (or "auto" for smart selection). */
export const setDefaultAccountRpc = defineRpc({
  name: "accounts.set-default",
  input: z.object({ accountId: defaultAccountIdSchema }).strict(),
  output: accountsStateSchema,
});

/** Moves an account up or down in the list and fallback priority order. */
export const moveAccountRpc = defineRpc({
  name: "accounts.move",
  input: z
    .object({
      accountId: accountIdSchema,
      direction: z.enum(["up", "down"]),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Updates per-account options: fallback eligibility, note/tag, and optional Orchestrator override. */
export const setAccountOptionsRpc = defineRpc({
  name: "accounts.set-options",
  input: z
    .object({
      accountId: accountIdSchema,
      fallbackEnabled: z.boolean().optional(),
      /** Pass null (or empty string) to clear the account's note/tag. */
      note: accountNoteSchema.nullable().optional(),
      /** Pass null to inherit the global Orchestrator setting, or `{ planner, executor }` to override. */
      orchestratorOverride: orchestratorChoiceSchema.nullable().optional(),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Clears active fallback cooldowns on an account (or all accounts when omitted). */
export const clearCooldownRpc = defineRpc({
  name: "accounts.clear-cooldown",
  input: z.object({ accountId: accountIdSchema.optional() }).strict(),
  output: accountsStateSchema,
});

/** The folder in the daemon user's home that receives a removed account's saved files. */
export const RECOVERY_FOLDER_NAME = "Antigravity Console";

/** Files agents saved in a profile account's home folder, and where removing or recovering puts them. */
export const savedFilesSchema = z.object({
  /** Files and folders, relative to the account's home folder. */
  items: z.array(z.string()),
  /** The folder they are (or would be) moved or copied to, with the home folder written as `~`. */
  folder: z.string(),
  /** Subset of `items` that were copied instead of moved (originals left in place, e.g. across volumes). */
  copied: z.array(z.string()).optional(),
});
export type SavedFiles = z.infer<typeof savedFilesSchema>;

/** Lists what removing or recovering a profile account would move out of its home folder. */
export const savedFilesRpc = defineRpc({
  name: "accounts.saved-files",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: savedFilesSchema,
});

/** Moves saved files out of a profile account's home folder without removing the account. */
export const recoverSavedFilesRpc = defineRpc({
  name: "accounts.recover-files",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: z.object({ moved: savedFilesSchema.nullable() }),
});

export const accountRemovalPreviewSchema = z.object({
  activeAgents: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullable(),
      running: z.boolean(),
    }),
  ),
  pendingInboundAgents: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullable(),
    }),
  ),
  savedFiles: savedFilesSchema,
});
export type AccountRemovalPreview = z.infer<typeof accountRemovalPreviewSchema>;

/** Previews agents bound to an account and files that will be preserved before removal. */
export const accountRemovalPreviewRpc = defineRpc({
  name: "accounts.removal-preview",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: accountRemovalPreviewSchema,
});

/**
 * Deletes a profile account, its sign-in and agy's data for it. Files agents saved in its home
 * folder (including any non-symlink real conversation/brain directories) are moved to a folder
 * under ~/Antigravity Console first (`moved`, null when there were none). Shared symlinked
 * conversations are kept. Refuses removal while unarchived agents still use the account unless
 * `force: true` is passed. Fails for the system account.
 */
export const removeAccountRpc = defineRpc({
  name: "accounts.remove",
  input: z.object({ accountId: accountIdSchema, force: z.boolean().optional() }).strict(),
  output: z.object({ state: accountsStateSchema, moved: savedFilesSchema.nullable() }),
});

/** Deletes a profile account's stored sign-in but keeps the account. Fails for the system account. */
export const signOutAccountRpc = defineRpc({
  name: "accounts.sign-out",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: accountsStateSchema,
});

export const signInPhaseSchema = z.enum([
  "starting",
  "waiting",
  "submitting",
  "scanning",
  "probing",
  "done",
  "failed",
  "cancelled",
]);
export type SignInPhase = z.infer<typeof signInPhaseSchema>;

export const signInStatusSchema = z.object({
  loginId: z.string(),
  accountId: accountIdSchema,
  phase: signInPhaseSchema,
  url: z.string().url().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  error: z.string().nullable(),
  retryable: z.boolean(),
});
export type SignInStatus = z.infer<typeof signInStatusSchema>;

/**
 * Starts Google sign-in for a profile account. Returns the Google URL to open in a browser.
 * Google then shows a code (or lands on a page whose URL can be pasted); pass it to signIn.submit.
 * A pending sign-in expires after 10 minutes. Starting again cancels the previous one for that account.
 */
export const startSignInRpc = defineRpc({
  name: "sign-in.start",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: z.object({
    loginId: z.string(),
    url: z.string().url(),
    expiresAt: z.string(),
  }),
});

/**
 * Starts Google sign-in asynchronously and returns the operation id before queueing behind
 * per-account auth locks or CLI startup, preventing 30s daemon RPC timeouts on slow hosts.
 */
export const startSignInAsyncRpc = defineRpc({
  name: "sign-in.start-async",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: signInStatusSchema,
});

/** Sends the pasted code or landing-page URL. Resolves with the refreshed state once agy confirms. */
export const submitSignInRpc = defineRpc({
  name: "sign-in.submit",
  input: z
    .object({
      loginId: z.string().min(1),
      code: z.string().trim().min(1, "Paste the code").max(16384),
    })
    .strict(),
  output: accountsStateSchema,
});

/**
 * Starts asynchronous sign-in verification so slow OAuth/probe flows never trip Paseo's 30s RPC
 * timeout. Validates pasted input synchronously (throwing retryable errors immediately), then
 * progresses through submitting → scanning → probing → done/failed.
 */
export const submitSignInAsyncRpc = defineRpc({
  name: "sign-in.submit-async",
  input: z
    .object({
      loginId: z.string().min(1),
      code: z.string().trim().min(1, "Paste the code").max(16384),
    })
    .strict(),
  output: signInStatusSchema,
});

/** Polls the live stage of an asynchronous sign-in submission. */
export const getSignInStatusRpc = defineRpc({
  name: "sign-in.status",
  input: z.object({ loginId: z.string().min(1) }).strict(),
  output: signInStatusSchema.nullable(),
});

export const cancelSignInRpc = defineRpc({
  name: "sign-in.cancel",
  input: z.object({ loginId: z.string().min(1) }).strict(),
  output: empty,
});

/**
 * Moves an Antigravity agent to another account and keeps its conversation.
 * "now" with confirmInterrupt permits interrupting a running turn.
 * "after-turn" stores the pending choice so it takes effect on the next session open (or fallback).
 */
export const switchAgentAccountRpc = defineRpc({
  name: "agents.switch-account",
  input: z
    .object({
      agentId: z.string().min(1),
      accountId: accountIdSchema,
      when: z.enum(["now", "after-turn"]).default("after-turn"),
      confirmInterrupt: z.boolean().optional(),
      expectedTurnId: z.string().min(1).nullable().optional(),
    })
    .strict(),
  output: z.object({
    result: z.enum(["switched", "scheduled", "unchanged", "busy"]),
    accountLabel: z.string(),
  }),
});

/** Clears a queued pending account switch on an Antigravity agent. */
export const cancelPendingSwitchRpc = defineRpc({
  name: "agents.cancel-pending-switch",
  input: z.object({ agentId: z.string().min(1) }).strict(),
  output: z.object({ cancelled: z.boolean() }),
});

/** Moves multiple Antigravity agents from one account to another. */
export const migrateAccountAgentsRpc = defineRpc({
  name: "agents.migrate-account",
  input: z
    .object({
      fromAccountId: accountIdSchema,
      toAccountId: accountIdSchema,
      mode: z.enum(["idle-only", "after-turn", "now"]).default("after-turn"),
      confirmInterrupt: z.boolean().optional(),
    })
    .strict(),
  output: z.object({
    switched: z.number().int().nonnegative(),
    scheduled: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failed: z.array(z.object({ agentId: z.string(), title: z.string().nullable(), error: z.string() })),
    targetLabel: z.string(),
  }),
});

/** Pushes `{ revision }` whenever the account list, a status, cooldown, or a default changes. */
export const watchAccountsSubscription = defineSubscription({
  name: "accounts.watch",
  input: empty,
  event: z.object({ revision: z.number().int().nonnegative() }),
});

export const statsRangeSchema = z.enum(["weekly", "24h", "7d", "30d"]);
export type StatsRange = z.infer<typeof statsRangeSchema>;

/** Usage identity for attribution: a normalized Google email, or an existing account/profile id. */
const usageIdentitySchema = z.string().trim().min(1).max(254);

/** State of the weekly quota window agy reports for one account. */
const weeklyStateSchema = z.enum(["active", "unstarted", "expired", "unavailable"]);

/** Weekly quota window and its per-pool breakdown, shared by server stats and the client usage screen. */
export const weeklyWindowSchema = z.object({
  accountId: usageIdentitySchema.nullable(),
  status: weeklyStateSchema,
  windowStart: z.number(),
  windowEnd: z.number(),
  resetAt: z.number().nullable(),
  pools: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      status: weeklyStateSchema,
      start: z.number(),
      resetAt: z.number().nullable(),
    }),
  ),
});
export type WeeklyWindow = z.infer<typeof weeklyWindowSchema>;

export const estimateConfidenceSchema = z.enum(["high", "medium", "low", "insufficient"]);
export type EstimateConfidence = z.infer<typeof estimateConfidenceSchema>;

export const estimateSourceSchema = z.enum(["current", "historical", "none"]);
export type EstimateSource = z.infer<typeof estimateSourceSchema>;

export const usageOriginSummarySchema = z.object({
  requests: z.number().int().nonnegative(),
  tokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type UsageOriginSummary = z.infer<typeof usageOriginSummarySchema>;

export const weeklyPoolEstimateSchema = z.object({
  pool: z.string(),
  label: z.string(),
  status: weeklyStateSchema,
  start: z.number(),
  resetAt: z.number().nullable(),
  remainingFraction: z.number().min(0).max(1).nullable(),
  observedAt: z.number().nullable(),
  estimatedLimitUsd: z.number().positive().nullable(),
  remainingUsd: z.number().nonnegative().nullable(),
  estimatedLimitTokens: z.number().nonnegative().nullable(),
  remainingTokens: z.number().nonnegative().nullable(),
  confidence: estimateConfidenceSchema,
  source: estimateSourceSchema,
  sampledFractionDelta: z.number().nonnegative(),
  sampledRequests: z.number().int().nonnegative(),
  sampledCostUsd: z.number().nonnegative(),
  excludedExternalFraction: z.number().nonnegative(),
  blockedByUnpriced: z.boolean().optional(),
  origins: z.object({
    cli: usageOriginSummarySchema,
    ide: usageOriginSummarySchema,
  }),
});
export type WeeklyPoolEstimate = z.infer<typeof weeklyPoolEstimateSchema>;

export const statsScopeSchema = z.enum(["all", "main", "subagent"]);
export type StatsScope = z.infer<typeof statsScopeSchema>;

/** Token, timing, and estimated API cost sums for a set of model calls; ratios are derived by the client. */
export const usageTotalsSchema = z.object({
  requests: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /** Seconds spent streaming output (TPS = output / generationSeconds). */
  generationSeconds: z.number().nonnegative(),
  /** Seconds from request to first token, summed. */
  firstTokenSeconds: z.number().nonnegative(),
  /** Estimated API cost in USD across priced requests. */
  cost: z.number().nonnegative(),
  /** Number of requests that matched an official or custom price entry. */
  pricedRequests: z.number().int().nonnegative(),
});

export type UsageTotals = z.infer<typeof usageTotalsSchema>;

export const usageAccountBreakdownSchema = usageTotalsSchema.extend({
  accountId: z.string(),
  label: z.string(),
  conversations: z.number().int().nonnegative(),
});
export type UsageAccountBreakdown = z.infer<typeof usageAccountBreakdownSchema>;

export const usageStatsSchema = z.object({
  range: statsRangeSchema,
  /** Nominal bin duration in ms (DST days may be 23h or 25h; each bin carries its exact start/end). */
  binMs: z.number().int().positive(),
  /** IANA timezone identifier of the daemon that generated the calendar bins (e.g. "America/New_York"). */
  timeZone: z.string().optional(),
  bins: z.array(usageTotalsSchema.extend({ start: z.number(), end: z.number(), dayKey: z.string().optional() })),
  totals: usageTotalsSchema,
  /** Split between main conversations and subagent conversations in the selected range/account. */
  breakdown: z.object({
    main: usageTotalsSchema,
    subagent: usageTotalsSchema,
  }),
  /** Per model label as agy shows it, most requests first. */
  models: z.array(usageTotalsSchema.extend({ label: z.string(), pricingKey: z.string() })),
  /** Filter choices cover all known identities, including requests outside the selected range. */
  availableAccounts: z.array(z.object({ accountId: z.string(), label: z.string() })).optional(),
  /** Google email agy is currently signed in with, when known. */
  activeEmail: z.string().nullable().optional(),
  /** Weekly quota window for the reported usage identity, when the caller asked for `weekly`. */
  weeklyWindow: weeklyWindowSchema.nullable().optional(),
  /** Per attributed account (only conversations launched while this plugin observed them carry an account id). */
  accounts: z.array(usageAccountBreakdownSchema),
  conversations: z.number().int().nonnegative(),
  /** True when at least one custom price override is currently configured. */
  hasCustomPricing: z.boolean(),
  generatedAt: z.string(),
});

export type UsageStats = z.infer<typeof usageStatsSchema>;

export const REQUEST_FLAGS = ["compaction", "error", "retried", "cache-drop", "model-changed"] as const;
export const requestFlagSchema = z.enum(REQUEST_FLAGS);
export type RequestFlag = z.infer<typeof requestFlagSchema>;

export const MAX_RECENT_CALLS = 20;

/**
 * Shared speed formula across speed popover, briefs, model health, and conversation audit:
 * `output / (firstTokenSeconds + generationSeconds)`; returns null when timing is incomplete
 * (either duration missing) or total elapsed time is non-positive.
 */
export function computeTps(
  output: number,
  firstTokenSeconds: number | null,
  generationSeconds: number | null,
  compactionOutput = 0,
): number | null {
  if (firstTokenSeconds === null || generationSeconds === null) return null;
  const totalSeconds = firstTokenSeconds + generationSeconds;
  if (!(totalSeconds > 0)) return null;
  const effectiveOutput = Math.max(0, output - compactionOutput);
  return effectiveOutput / totalSeconds;
}

/**
 * Aggregates speed over request rows using only ordinary `"call"` rows that carry complete
 * timing evidence (`firstTokenSeconds !== null && generationSeconds !== null` and sum > 0),
 * so untimed or single-sided-timing calls never distort numerator output or denominator time.
 */
export function computeAggregateTps(
  rows: readonly {
    kind?: "call" | "compaction";
    output: number;
    firstTokenSeconds: number | null;
    generationSeconds: number | null;
  }[],
): number | null {
  let output = 0;
  let elapsed = 0;
  for (const row of rows) {
    if (row.kind === "compaction") continue;
    if (row.firstTokenSeconds === null || row.generationSeconds === null) continue;
    const total = row.firstTokenSeconds + row.generationSeconds;
    if (!(total > 0)) continue;
    output += Math.max(0, row.output);
    elapsed += total;
  }
  return elapsed > 0 ? output / elapsed : null;
}

export const callSampleSchema = z.object({
  at: z.number(),
  model: z.string().nullable(),
  label: z.string(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  thinking: z.number().nonnegative(),
  firstTokenSeconds: z.number().nonnegative(),
  generationSeconds: z.number().nonnegative(),
  /** Speed: output / (firstTokenSeconds + generationSeconds); null when total time is 0. */
  tps: z.number().nonnegative().nullable(),
  /** cached / (input + cached), 0..1; null when both are 0. */
  cacheHit: z.number().min(0).max(1).nullable(),
  error: z.boolean().optional(),
  retries: z.number().int().nonnegative().optional(),
});
export type CallSample = z.infer<typeof callSampleSchema>;

export const sessionTelemetryUsageSchema = z.object({
  requests: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  thinking: z.number().nonnegative(),
  cost: z.number().nonnegative(),
  pricedRequests: z.number().int().nonnegative(),
  compactions: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  timedRequests: z.number().int().nonnegative(),
  firstTokenSeconds: z.number().nonnegative(),
  generationSeconds: z.number().nonnegative(),
});
export type SessionTelemetryUsage = z.infer<typeof sessionTelemetryUsageSchema>;

export const agentSpeedBriefSchema = z.object({
  conversationId: z.string(),
  tps: z.number().nonnegative().nullable(),
  cacheHit: z.number().min(0).max(1).nullable(),
  at: z.number(),
  endAt: z.number(),
  requests: z.number().int().nonnegative(),
});
export type AgentSpeedBrief = z.infer<typeof agentSpeedBriefSchema>;

export const agentSpeedBriefsRpc = defineRpc({
  name: "telemetry.briefs",
  input: z.object({ agentIds: z.array(z.string().min(1)).max(100) }).strict(),
  output: z.object({ briefs: z.record(z.string(), agentSpeedBriefSchema) }),
});

export const agentTelemetrySchema = z.object({
  conversationId: z.string(),
  updatedAt: z.string().nullable(),
  recent: z.array(callSampleSchema).max(MAX_RECENT_CALLS),
  averages: z.object({
    tps: z.number().nonnegative().nullable(),
    recentTps: z.number().nonnegative().nullable(),
    peakTps: z.number().nonnegative().nullable(),
    firstTokenSeconds: z.number().nonnegative().nullable(),
    cacheHit: z.number().min(0).max(1).nullable(),
  }),
  session: sessionTelemetryUsageSchema,
  byModel: z.array(
    z.object({
      model: z.string().nullable(),
      label: z.string(),
      requests: z.number().int().nonnegative(),
      tokens: z.number().nonnegative(),
      cost: z.number().nonnegative(),
      pricedRequests: z.number().int().nonnegative(),
    }),
  ),
  time: z.object({
    modelSeconds: z.number().nonnegative(),
    toolSeconds: z.number().nonnegative().nullable(),
    toolSteps: z.number().int().nonnegative(),
  }),
  compactions: z.object({
    count: z.number().int().nonnegative(),
    lastAt: z.number().nonnegative().nullable(),
    lastAfterRequests: z.number().int().nonnegative().nullable(),
  }),
  subagents: z
    .object({
      conversations: z.number().int().nonnegative(),
      requests: z.number().int().nonnegative(),
      tokens: z.number().nonnegative(),
      cost: z.number().nonnegative(),
      pricedRequests: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type AgentTelemetry = z.infer<typeof agentTelemetrySchema>;

export const agentTelemetryRpc = defineRpc({
  name: "telemetry.agent",
  input: z.object({ agentId: z.string().min(1) }).strict(),
  output: agentTelemetrySchema.nullable(),
});

export const modelHealthStateSchema = z.enum(["low-sample", "errors", "retries", "healthy"]);
export type ModelHealthState = z.infer<typeof modelHealthStateSchema>;

export const modelHealthRowSchema = z.object({
  label: z.string(),
  pricingKey: z.string(),
  requests: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  timedRequests: z.number().int().nonnegative(),
  firstTokenSeconds: z.number().nonnegative(),
  generationSeconds: z.number().nonnegative(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  compactions: z.number().int().nonnegative(),
  compactionOutput: z.number().nonnegative(),
  successRate: z.number().min(0).max(1).nullable(),
  avgFirstTokenSeconds: z.number().nonnegative().nullable(),
  tps: z.number().nonnegative().nullable(),
  cacheHit: z.number().min(0).max(1).nullable(),
  state: modelHealthStateSchema,
});
export type ModelHealthRow = z.infer<typeof modelHealthRowSchema>;

export const modelHealthRpc = defineRpc({
  name: "stats.model-health",
  input: z
    .object({
      range: z.enum(["today", "24h", "7d", "30d", "weekly"]),
      scope: statsScopeSchema.optional(),
      accountId: usageIdentitySchema.optional(),
    })
    .strict(),
  output: z.object({
    models: z.array(modelHealthRowSchema),
    generatedAt: z.string(),
  }),
});

export const conversationRequestRowSchema = z.object({
  timestamp: z.number(),
  model: z.string(),
  pricingKey: z.string(),
  accountId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cost: z.number().nonnegative().nullable(),
  priced: z.boolean(),
  longContext: z.boolean(),
  kind: z.enum(["call", "compaction"]),
  responseModel: z.string().nullable(),
  thinking: z.number().nonnegative(),
  firstTokenSeconds: z.number().nonnegative().nullable(),
  generationSeconds: z.number().nonnegative().nullable(),
  retries: z.number().int().nonnegative(),
  error: z.boolean(),
  gapSeconds: z.number().nonnegative().nullable(),
  flags: z.array(requestFlagSchema),
});
export type ConversationRequestRow = z.infer<typeof conversationRequestRowSchema>;

export const conversationUsageDetailSchema = z.object({
  conversationId: z.string(),
  title: z.string().nullable(),
  workspaceName: z.string().nullable(),
  timeZone: z.string(),
  totals: usageTotalsSchema.extend({
    compactions: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    retries: z.number().int().nonnegative(),
    timedRequests: z.number().int().nonnegative(),
    compactionOutput: z.number().nonnegative(),
  }),
  unpricedRequests: z.number().int().nonnegative(),
  requests: z.array(conversationRequestRowSchema),
});
export type ConversationUsageDetail = z.infer<typeof conversationUsageDetailSchema>;

/** Per-request usage & pricing audit breakdown for a single conversation or subagent. */
export const conversationUsageDetailRpc = defineRpc({
  name: "stats.conversation-detail",
  input: z
    .object({
      conversationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      accountId: usageIdentitySchema.optional(),
      range: statsRangeSchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: conversationUsageDetailSchema,
});

/** Usage of Antigravity conversations on this host, filterable by scope, account, and model. */
export const usageStatsRpc = defineRpc({
  name: "stats.usage",
  input: z
    .object({
      range: statsRangeSchema,
      scope: statsScopeSchema.optional(),
      accountId: usageIdentitySchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: usageStatsSchema,
});

/** Local calendar days the activity calendar covers: 53 weeks, so any week start fits a full year. */
export const DAILY_HISTORY_DAYS = 371;

const dayKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const usageDaySchema = usageTotalsSchema.extend({ date: dayKeySchema });
export type UsageDay = z.infer<typeof usageDaySchema>;

export const usageDailySchema = z.object({
  /** Today in the daemon's local calendar; the activity calendar ends on this day. */
  today: dayKeySchema,
  /** Days with at least one request in the last DAILY_HISTORY_DAYS days, oldest first. */
  days: z.array(usageDaySchema),
  generatedAt: z.string(),
});
export type UsageDaily = z.infer<typeof usageDailySchema>;

/** Daily totals for the activity calendar. Filters match stats.usage; the window is always a year. */
export const usageDailyRpc = defineRpc({
  name: "stats.daily",
  input: z
    .object({
      scope: statsScopeSchema.optional(),
      accountId: usageIdentitySchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: usageDailySchema,
});

export const quotaKeepalivePatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    pools: z.array(keepalivePoolSchema).optional(),
    autoClean: z.boolean().optional(),
    stagger: keepaliveStaggerModeSchema.optional(),
  })
  .strict();

export const fallbackPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    retries: z.number().int().min(0).max(3).optional(),
    strategy: fallbackStrategySchema.optional(),
    preemptiveThreshold: z.number().min(0).max(0.5).optional(),
  })
  .strict();

export const setFallbackRpc = defineRpc({
  name: "accounts.set-fallback",
  input: fallbackPatchSchema,
  output: accountsStateSchema,
});

export const setBackgroundRefreshRpc = defineRpc({
  name: "accounts.set-background-refresh",
  input: z.object({ mode: backgroundRefreshModeSchema }).strict(),
  output: accountsStateSchema,
});

export const setQuotaKeepaliveRpc = defineRpc({
  name: "accounts.set-quota-keepalive",
  input: quotaKeepalivePatchSchema,
  output: accountsStateSchema,
});

export const runQuotaKeepaliveRpc = defineRpc({
  name: "accounts.run-quota-keepalive",
  input: z
    .object({
      accountId: accountIdSchema.optional(),
      pool: keepalivePoolSchema.optional(),
      ignoreStagger: z.boolean().optional(),
    })
    .strict(),
  output: z.object({
    triggered: z.number().int().nonnegative(),
    attempts: z.array(keepaliveAttemptSchema),
    state: accountsStateSchema,
  }),
});

/** Timeline row the plugin appends when it retries or moves an agent to another account. */
export const FALLBACK_TIMELINE_KIND = "antigravity-fallback";

export const routingExclusionReasonSchema = z.enum([
  "eligible",
  "current",
  "tried",
  "fallback-disabled",
  "unusable",
  "signed-out",
  "cooldown",
  "unsupported-model",
  "same-email",
  "exhausted",
  "unknown-quota",
  "low-score",
  "probe-timeout",
]);
export type RoutingExclusionReason = z.infer<typeof routingExclusionReasonSchema>;

export const routingCandidateSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  score: z.number().nullable(),
  checkedAt: z.string().nullable(),
  reason: routingExclusionReasonSchema,
});
export type RoutingCandidate = z.infer<typeof routingCandidateSchema>;

export const routingDecisionSchema = z.object({
  model: z.string().nullable(),
  pool: quotaPoolSchema,
  strategy: fallbackStrategySchema,
  chosenId: accountIdSchema.nullable(),
  chosenLabel: z.string().nullable(),
  timedOut: z.boolean(),
  candidates: z.array(routingCandidateSchema),
});
export type RoutingDecision = z.infer<typeof routingDecisionSchema>;

/** Explains why Auto / fallback routing picks or excludes each account for a given model. */
export const routingPreviewRpc = defineRpc({
  name: "routing.preview",
  input: z
    .object({
      model: z.string().max(120).nullable().optional(),
      workspaceId: z.string().max(200).nullable().optional(),
    })
    .strict(),
  output: routingDecisionSchema,
});

export const fallbackEventSchema = z.object({
  event: z.enum(["retry", "switch", "exhausted"]),
  /** quota: limit reached; auth: sign-in rejected; transient: may pass; error: anything else. */
  reason: failureReasonSchema,
  from: z.string(),
  to: z.string().nullable(),
  attempt: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  message: z.string().max(400),
  /** True when stopping early because a fallback probe also hit a non-account error. */
  sessionFailure: z.boolean().optional(),
  /** True when candidate selection ran out of probe budget rather than exhausting all known accounts. */
  probeTimedOut: z.boolean().optional(),
  /** Structured explanation of candidate scores and exclusion reasons for this decision. */
  decision: routingDecisionSchema.optional(),
});

export type FallbackEvent = z.infer<typeof fallbackEventSchema>;

// ---- Orchestrator --------------------------------------------------------------------------

/** Antigravity model ids that run the Orchestrator (a planner that hands work to an executor). */
export function isOrchestratorModel(model: string | null | undefined): boolean {
  if (typeof model !== "string") return false;
  return model.trim().toLowerCase().replace(/^antigravity\//, "").startsWith("gemini-pro-orchestrator");
}

export const modelVariantSchema = z.object({
  /** agy model id, for example `gemini-4-carbon-high`. */
  id: z.string(),
  /** agy model label, the value saved in settings.json, for example `Gemini 4 Carbon (High)`. */
  label: z.string(),
  /** Effort part of the label, for example `High`. */
  effort: z.string(),
});

export const modelFamilySchema = z.object({
  /** Model id without the effort suffix, for example `gemini-4-carbon`. */
  id: z.string(),
  /** Label without the effort, for example `Gemini 4 Carbon`. */
  label: z.string(),
  variants: z.array(modelVariantSchema),
  /** Accounts that can run this family. */
  accounts: z.array(z.string()),
});
export type ModelFamily = z.infer<typeof modelFamilySchema>;

export const orchestratorStateSchema = z.object({
  /** Saved global planner label, or null for agy's default. */
  planner: z.string().nullable(),
  executor: z.string().nullable(),
  /** Per-account overrides keyed by accountId (only profile accounts with an explicit override). */
  overrides: z.record(z.string(), orchestratorChoiceSchema),
  planners: z.array(modelFamilySchema),
  executors: z.array(modelFamilySchema),
  /** Exact variant labels supported by each cached account (keyed by accountId). */
  accountVariants: z.record(z.string(), z.array(z.string())).optional(),
  /** Why the model lists could not be read, when they could not. */
  error: z.string().nullable(),
});
export type OrchestratorState = z.infer<typeof orchestratorStateSchema>;

export const getOrchestratorRpc = defineRpc({
  name: "orchestrator.get",
  input: z
    .object({
      refresh: z.boolean().optional(),
      /** True for automatic background syncs so active/manual refresh modes avoid probing idle backups. */
      background: z.boolean().optional(),
      /** When set, ensures this specific account's catalog is queried without sweeping unrelated backups. */
      accountId: accountIdSchema.optional(),
    })
    .strict(),
  output: orchestratorStateSchema,
});

export const setOrchestratorRpc = defineRpc({
  name: "orchestrator.set",
  input: z
    .object({
      planner: z.string().min(1).max(80).nullable().optional(),
      executor: z.string().min(1).max(80).nullable().optional(),
      /** When set to a profile account id, saves an override for that account instead of global settings.json. */
      accountId: accountIdSchema.optional(),
      /** When true with accountId, clears that account's override so it inherits the global choice. */
      inheritGlobal: z.boolean().optional(),
      /** When true with accountId, replaces the full override object so omitted roles revert to inheriting global. */
      replaceOverride: z.boolean().optional(),
      /** Agent to reopen with the new choice: now when idle, after its turn when running. */
      applyTo: z.string().min(1).max(200).optional(),
    })
    .strict(),
  output: z.object({
    state: orchestratorStateSchema,
    applied: z.enum(["now", "after-turn", "none"]),
  }),
});

// ---- Subagents -----------------------------------------------------------------------------

export const subagentStateSchema = z.enum(["running", "done", "stopped", "failed", "idle"]);
export type SubagentState = z.infer<typeof subagentStateSchema>;

export const subagentOriginSchema = z.enum(["subagent", "swarm"]);
export type SubagentOrigin = z.infer<typeof subagentOriginSchema>;

export const subagentSummarySchema = z.object({
  /** agy conversation id of the subagent. */
  id: z.string(),
  /** Parent conversation id; the agent's own conversation for direct children. */
  parentId: z.string(),
  depth: z.number().int().min(1),
  role: z.string().nullable(),
  /** Human-friendly display name (e.g. Chinese role title from swarm brief or plan.json), when available. */
  displayName: z.string().nullable().optional(),
  type: z.string().nullable(),
  /** Whether this child came from a regular subagent or an Antigravity `/swarm` worker. */
  origin: subagentOriginSchema.optional(),
  /** Start of the task the parent gave it. */
  task: z.string(),
  state: subagentStateSchema,
  /** While running: thinking about the next step, or running a tool. */
  phase: z.enum(["thinking", "tool"]).nullable(),
  /** Its latest tool call. */
  activity: z.string().nullable(),
  steps: z.number().int().nonnegative(),
  tools: z.number().int().nonnegative(),
  model: z.string().nullable(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cachedTokens: z.number().nonnegative(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  /** Set when it reported back to its parent. */
  reportedAt: z.string().nullable(),
  /** Server-calculated per-request API cost (honoring long-context tiers and scheduled rates). */
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  pricedRequests: z.number().int().nonnegative().optional(),
  unpricedRequests: z.number().int().nonnegative().optional(),
});
export type SubagentSummary = z.infer<typeof subagentSummarySchema>;

export const subagentListSchema = z.object({
  conversationId: z.string().nullable(),
  swarmTitle: z.string().nullable().optional(),
  subagents: z.array(subagentSummarySchema),
});
export type SubagentList = z.infer<typeof subagentListSchema>;

export const listSubagentsRpc = defineRpc({
  name: "subagents.list",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      /** Defaults to `"swarm"` for the Swarm pill/panel; `"all"` is used by timeline cards for native subagents. */
      origin: z.enum(["swarm", "all"]).optional(),
    })
    .strict(),
  output: subagentListSchema,
});

export const subagentCountsRpc = defineRpc({
  name: "subagents.counts",
  input: z.object({ agentIds: z.array(z.string().min(1).max(200)).max(200) }).strict(),
  output: z.object({
    counts: z.record(
      z.string(),
      z.object({
        total: z.number().int(),
        running: z.number().int(),
        failed: z.number().int().default(0),
        settledIds: z.array(z.string()).optional(),
        failedIds: z.array(z.string()).optional(),
      }),
    ),
  }),
});

export const transcriptToolSchema = z.object({
  name: z.string(),
  /** One-line description of the call. */
  summary: z.string(),
  /** Start of the tool's output, when it finished. */
  output: z.string().nullable(),
  failed: z.boolean(),
});

export const transcriptEntrySchema = z.object({
  index: z.number().int(),
  kind: z.enum(["task", "message", "response", "error"]),
  at: z.string().nullable(),
  text: z.string().nullable(),
  thinking: z.string().nullable(),
  tools: z.array(transcriptToolSchema),
  model: z.string().nullable(),
});
export type TranscriptEntry = z.infer<typeof transcriptEntrySchema>;

export const subagentArtifactInfoSchema = z.object({
  /** Relative path under the subagent's brain directory. */
  path: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  updatedAt: z.string(),
  isMarkdown: z.boolean(),
});
export type SubagentArtifactInfo = z.infer<typeof subagentArtifactInfoSchema>;

export const subagentDetailSchema = z.object({
  summary: subagentSummarySchema.nullable(),
  entries: z.array(transcriptEntrySchema),
  /** The report it sent to its parent, in full. */
  report: z.string().nullable(),
  /** Artifacts written by the subagent inside its brain directory. */
  artifacts: z.array(subagentArtifactInfoSchema),
  /** True when older entries were left out. */
  truncated: z.boolean(),
  /** Total transcript entries before truncation. */
  totalEntries: z.number().int().nonnegative().optional(),
});
export type SubagentDetail = z.infer<typeof subagentDetailSchema>;

export const subagentDetailRpc = defineRpc({
  name: "subagents.detail",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      subagentId: z.string().regex(/^[0-9a-f-]{36}$/i),
      /** When true, returns the full transcript without the 300-entry preview cap for export. */
      full: z.boolean().optional(),
      origin: z.enum(["swarm", "all"]).optional(),
    })
    .strict(),
  output: subagentDetailSchema,
});

export const subagentArtifactRpc = defineRpc({
  name: "subagents.artifact",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      subagentId: z.string().regex(/^[0-9a-f-]{36}$/i),
      path: z.string().min(1).max(300),
    })
    .strict(),
  output: z.object({
    path: z.string(),
    content: z.string(),
    truncated: z.boolean(),
    isMarkdown: z.boolean(),
    kind: z.enum(["markdown", "image", "code", "text", "binary"]).optional(),
    size: z.number().int().nonnegative().optional(),
    dataUri: z.string().nullable().optional(),
    tooLarge: z.boolean().optional(),
  }),
});

export const toolSummariesSchema = z.object({
  byCommand: z.record(z.string(), z.string()),
  prefixes: z.array(z.object({ prefix: z.string(), summary: z.string() })),
});
export type ToolSummaries = z.infer<typeof toolSummariesSchema>;

export const toolSummariesRpc = defineRpc({
  name: "antigravity.tool_summaries",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
    })
    .strict(),
  output: toolSummariesSchema,
});

export const backgroundTaskProgressSchema = z.object({
  passed: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  percent: z.number().min(0).max(100).optional(),
  label: z.string().optional(),
});
export type BackgroundTaskProgress = z.infer<typeof backgroundTaskProgressSchema>;

export const backgroundTaskItemSchema = z.object({
  taskId: z.string(),
  command: z.string(),
  summary: z.string().nullable(),
  startedAt: z.string().nullable(),
  updatedAtMs: z.number().nonnegative().nullable(),
  logBytes: z.number().int().nonnegative(),
  latestLine: z.string().nullable(),
  tail: z.string(),
  progress: backgroundTaskProgressSchema.nullable(),
});
export type BackgroundTaskItem = z.infer<typeof backgroundTaskItemSchema>;

export const backgroundTaskOutcomeSchema = z.object({
  taskId: z.string(),
  outcome: z.enum(["completed", "failed", "canceled"]),
  finishedAt: z.string().nullable(),
});
export type BackgroundTaskOutcome = z.infer<typeof backgroundTaskOutcomeSchema>;

export const backgroundTasksSnapshotSchema = z.object({
  conversationId: z.string().nullable(),
  tasks: z.array(backgroundTaskItemSchema),
  recentOutcomes: z.array(backgroundTaskOutcomeSchema).optional(),
});
export type BackgroundTasksSnapshot = z.infer<typeof backgroundTasksSnapshotSchema>;

export const backgroundTasksRpc = defineRpc({
  name: "antigravity.background_tasks",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
    })
    .strict(),
  output: backgroundTasksSnapshotSchema,
});

/** Collapses whitespace so transcript CommandLine and ACP detail.command match reliably. */
export function normalizeCommandKey(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

/** Matches an Antigravity `run_command` headline against cached `toolSummary` entries. */
export function matchAntigravityCommandSummary(summaries: ToolSummaries | undefined, command: string): string {
  if (!summaries) return "";
  const norm = normalizeCommandKey(command);
  if (!norm) return "";
  if (Object.prototype.hasOwnProperty.call(summaries.byCommand, norm)) {
    return summaries.byCommand[norm] ?? "";
  }
  let best = "";
  let bestLen = 0;
  for (const entry of summaries.prefixes) {
    const p = entry.prefix;
    if (p.length < 16) continue;
    if (norm.startsWith(p) && p.length > bestLen) {
      best = entry.summary;
      bestLen = p.length;
    }
  }
  return best;
}

export const SUBAGENT_TIMELINE_KIND = "antigravity-subagent";
export const SUBAGENT_LIST_TIMELINE_KIND = "antigravity-subagents-check";

export const subagentCardSchema = z.object({
  id: z.string(),
  role: z.string().nullable().optional(),
  type: z.string().nullable(),
  origin: subagentOriginSchema.optional(),
  task: z.string(),
  /** Failure reason when `status === "failed"` (raw provider text). */
  error: z.string().nullable().optional(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type SubagentCard = z.infer<typeof subagentCardSchema>;

export const subagentCheckSchema = z.object({
  action: z.string(),
  /** States reported by that check, keyed by subagent id. */
  states: z.array(z.object({ id: z.string(), role: z.string().nullable(), state: z.string() })),
  title: z.string().nullable().optional(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type SubagentCheck = z.infer<typeof subagentCheckSchema>;

const CJK_RE = /[\u4e00-\u9fff]/;
const SWARM_EXPLICIT_ROLE_RE =
  /(?:你是(?:本?蜂群的?|负责)?|角色\s*[：:]\s*)[「『【"']([^」』】"'\n]{2,40})[」』】"']/;
const TRAILING_PARENS_RE = /\s*[（(][^）)\n]{1,32}[）)]\s*$/;

/**
 * Extracts a short human-readable Chinese role title (e.g. `Antigravity 服务端审查员`) from a
 * swarm worker's brief when the coordinator declares it via `你是「...」` or `角色：「...」`.
 */
export function extractSwarmBriefLabel(brief: string | null | undefined): string | null {
  if (typeof brief !== "string" || !brief) return null;
  const head = brief.replace(/^@[a-z0-9_-]+\s+/i, "").trim().slice(0, 220);
  if (!head) return null;
  const match = SWARM_EXPLICIT_ROLE_RE.exec(head);
  if (!match?.[1]) return null;
  const cleaned = match[1].replace(TRAILING_PARENS_RE, "").trim();
  if (cleaned.length < 2 || cleaned.length > 32) return null;
  return CJK_RE.test(cleaned) ? cleaned : null;
}

/**
 * Normalizes a task title from `.system_generated/swarm/plan.json` into a concise Chinese label.
 */
export function cleanSwarmPlanLabel(task: string | null | undefined): string | null {
  if (typeof task !== "string" || !task) return null;
  const trimmed = task.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(TRAILING_PARENS_RE, "").trim();
  if (cleaned.length < 2 || !CJK_RE.test(cleaned)) return null;
  return cleaned.length > 28 ? `${cleaned.slice(0, 27)}…` : cleaned;
}

// ---- Artifacts & Composer Attachments ------------------------------------------------------

export const artifactKindSchema = z.enum(["markdown", "image", "code", "text", "binary"]);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

export const agentArtifactInfoSchema = z.object({
  conversationId: z.string(),
  owner: z.enum(["main", "subagent"]),
  ownerLabel: z.string().nullable(),
  /** Relative path inside the conversation's brain directory. */
  path: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  updatedAt: z.string(),
  kind: artifactKindSchema,
  displayPath: z.string(),
});
export type AgentArtifactInfo = z.infer<typeof agentArtifactInfoSchema>;

export const listAgentArtifactsRpc = defineRpc({
  name: "artifacts.list",
  input: z.object({ agentId: z.string().min(1).max(200) }).strict(),
  output: z.object({
    conversationId: z.string().nullable(),
    items: z.array(agentArtifactInfoSchema),
    /** True when the listing hit per-scan limits or capped subagents and omitted older entries. */
    partial: z.boolean().optional(),
  }),
});

export const artifactPathSchema = z.string().min(1).max(1024);

export const readAgentArtifactRpc = defineRpc({
  name: "artifacts.read",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      conversationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      path: artifactPathSchema,
    })
    .strict(),
  output: z.object({
    path: z.string(),
    displayPath: z.string(),
    kind: artifactKindSchema,
    size: z.number().int().nonnegative(),
    content: z.string().nullable(),
    dataUri: z.string().nullable(),
    truncated: z.boolean(),
    tooLarge: z.boolean(),
  }),
});

export const attachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().url(),
  text: z.string(),
  resourceType: z.string(),
});

export const searchArtifactsAttachmentRpc = defineRpc({
  name: "artifacts.search",
  input: z.object({
    query: z.string(),
    /** Optional active conversation IDs to prioritize (e.g. current workspace agents). */
    conversationIds: z.array(z.string()).max(200).optional(),
  }),
  output: z.object({
    items: z.array(attachmentItemSchema),
  }),
});

// ---- Native Compact Tool Cards -------------------------------------------------------------

export const COMPACT_TOOL_TIMELINE_KIND = "antigravity-compact-tool";

export const compactToolCardSchema = z.object({
  tool: z.enum(["schedule", "run_workflow", "send_message"]),
  variant: z.enum(["cron", "timer", "default"]).optional(),
  expr: z.string().nullable().optional(),
  target: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  title: z.string().optional(),
  subtitle: z.string().nullable(),
  detail: z.string().nullable(),
  output: z.string().nullable(),
  /** Failure reason when `status === "failed"` (raw provider text). */
  error: z.string().nullable().optional(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type CompactToolCard = z.infer<typeof compactToolCardSchema>;
/** True when an account's latest runtime probe ended in a timeout error. */
export function isProbeTimedOut(
  status: { status: AccountSummary["status"]; statusDetail: string | null } | null | undefined,
): boolean {
  return status?.status === "error" && /did not answer within|timed? ?out/i.test(status.statusDetail ?? "");
}
