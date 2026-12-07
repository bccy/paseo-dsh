import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import {
  ACCOUNT_METADATA_KEY,
  AUTO_ACCOUNT_ID,
  CREATED_AUTO_METADATA_KEY,
  CREATED_DEFAULT_SOURCE_METADATA_KEY,
  CREATED_MODEL_METADATA_KEY,
  PENDING_ACCOUNT_METADATA_KEY,
  RUNTIME_ACCOUNT_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  isAntigravityProvider,
  isUnsupportedBackgroundFilterError,
  pendingAccountIdFromMetadata,
  pendingSwitchFromMetadata,
  type AccountRemovalPreview,
  type FallbackEvent,
} from "../../shared/antigravity/contracts";
import type { AccountService } from "./accounts";
import { sessionEnv } from "./agy";
import { conversationIdFrom } from "./context";
import type { PaseoApi } from "./types";

const DEFERRED_TURN_WINDOW_MS = 10_000;

/**
 * Appended to Antigravity interactive sessions so native Paseo question cards display
 * a localized Chinese prefix ("（推荐）") instead of the raw English "(Recommended)"
 * when conversing in Chinese, matching `tool-call-data.ts` option parsing.
 */
export const QUESTION_RECOMMENDED_PROMPT =
  "When calling `ask_question` while communicating in Chinese, put the recommended option first and prefix it with `（推荐）` instead of `(Recommended)` (e.g., `（推荐）方案 A`). Do not include the English `(Recommended)` text in Chinese options.";

type AgentSnapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];

/**
 * v0.4.0 added account-state predicates to AccountService. Duck-typed service stubs in older
 * callers (and tests) do not implement them, so hooks probe defensively instead of assuming.
 */
function serviceIsRemoving(service: AccountService, accountId: string): boolean {
  return typeof service.isRemoving === "function" && service.isRemoving(accountId);
}

function serviceIsUnsafe(service: AccountService, accountId: string): boolean {
  return typeof service.isUnsafe === "function" && service.isUnsafe(accountId);
}

function serviceWorkspaceDefault(service: AccountService, workspaceId: string | null): string | null {
  return typeof service.workspaceDefaultFor === "function" ? service.workspaceDefaultFor(workspaceId) : null;
}

/**
 * Extracts the model from a live agent snapshot only when it belongs to Antigravity (or omits
 * `provider`, for legacy/test stubs). During a mid-chat provider switch into Antigravity (Paseo
 * 0.19+), `agent.open.before` fires before `registerSession` updates the live agent, so
 * `current()` / `refresh()` still reports the previous provider and its model (e.g. `claude` or
 * `deepseek-harness-native`). Returning `null` explicitly signals a foreign provider so the caller
 * neither routes on the stale model nor persists it into `CREATED_MODEL_METADATA_KEY`.
 */
function modelFromAntigravitySnapshot(
  agent: { provider?: string | null; model?: string | null } | null | undefined,
): string | null | undefined {
  if (!agent) return undefined;
  if (typeof agent.provider === "string" && agent.provider.length > 0 && !isAntigravityProvider(agent.provider)) {
    return null;
  }
  const model = typeof agent.model === "string" ? agent.model.trim() : "";
  return model.length > 0 ? model : undefined;
}

/** True while an agent has a turn running (or a turn record that has not settled yet). */
function turnInProgress(agent: AgentSnapshot): boolean {
  return (
    Boolean((agent as { activeTurn?: unknown }).activeTurn) ||
    agent.status === "running" ||
    agent.status === "initializing"
  );
}

/** Agents that switch account once their running turn ends, plus in-flight manual/controlled switches. */
export class PendingSwitches {
  private readonly pending = new Map<string, string>();
  private readonly executing = new Set<string>();
  private readonly deferredTurns = new Map<string, { turnId: string | null; at: number }>();
  private readonly manualCounts = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Agents whose manual/ad-hoc switch to `accountId` is being applied right now. */
  private readonly switching = new Map<string, string>();

  /**
   * Serializes account switches on the same agent so refresh, CAS, metadata update,
   * and reload run atomically without interleaving manual switches and fallback.
   */
  async withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.locks.set(agentId, tail);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.locks.get(agentId) === tail) {
        this.locks.delete(agentId);
      }
    }
  }

  set(agentId: string, accountId: string): void {
    this.pending.set(agentId, accountId);
  }

  has(agentId: string): boolean {
    return this.pending.has(agentId);
  }

  hasPendingOrActive(agentId: string): boolean {
    return this.pending.has(agentId) || this.executing.has(agentId);
  }

  take(agentId: string): string | undefined {
    const value = this.pending.get(agentId);
    this.pending.delete(agentId);
    return value;
  }

  beginDeferred(agentId: string): void {
    this.executing.add(agentId);
  }

  endDeferred(agentId: string): void {
    this.executing.delete(agentId);
  }

  /**
   * Records that this agent's turn was claimed by a deferred manual switch.
   * Needed because Paseo dispatches `agent.turn.after` handlers serially: by the time
   * `FallbackController`'s handler runs, the deferred switch handler may have already finished.
   */
  markDeferredTurn(agentId: string, turnId?: string | null): void {
    this.deferredTurns.set(agentId, { turnId: turnId ?? null, at: Date.now() });
  }

  /**
   * True when `turnId` matches the turn claimed by a deferred manual switch, or within a short
   * fallback window when `turnId` is absent.
   */
  wasDeferredForTurn(agentId: string, turnId?: string | null): boolean {
    const record = this.deferredTurns.get(agentId);
    if (!record) return false;
    if (record.turnId && turnId) return record.turnId === turnId;
    if (Date.now() - record.at <= DEFERRED_TURN_WINDOW_MS) return true;
    this.deferredTurns.delete(agentId);
    return false;
  }

  clearDeferredTurn(agentId: string): void {
    this.deferredTurns.delete(agentId);
  }

  delete(agentId: string): void {
    this.pending.delete(agentId);
  }

  /** The account an agent is queued to switch to, or null when none is queued. */
  targetOf(agentId: string): string | null {
    return this.pending.get(agentId) ?? null;
  }

  /** Marks an agent as currently applying a switch to `accountId` (agent.open/unconfirmed window). */
  beginSwitch(agentId: string, accountId: string): void {
    this.switching.set(agentId, accountId);
  }

  endSwitch(agentId: string): void {
    this.switching.delete(agentId);
  }

  /**
   * Agents queued for or in-flight switching onto `accountId` (before the host confirms the new
   * session). Removal previews and active-agent guards use this so a switch raced by a removal is
   * never missed.
   */
  activeAgentIdsForAccount(accountId: string): string[] {
    const ids = new Set<string>();
    for (const [agentId, target] of this.pending) {
      if (target === accountId) ids.add(agentId);
    }
    for (const [agentId, target] of this.switching) {
      if (target === accountId) ids.add(agentId);
    }
    return [...ids];
  }

  /** Drops every queued target/deferred-turn record for an agent and returns the canceled target. */
  cancel(agentId: string): string | null {
    const target = this.pending.get(agentId) ?? null;
    this.pending.delete(agentId);
    this.deferredTurns.delete(agentId);
    return target;
  }

  beginManual(agentId: string): void {
    this.manualCounts.set(agentId, (this.manualCounts.get(agentId) ?? 0) + 1);
  }

  endManual(agentId: string): void {
    const next = (this.manualCounts.get(agentId) ?? 0) - 1;
    if (next <= 0) this.manualCounts.delete(agentId);
    else this.manualCounts.set(agentId, next);
  }

  isManual(agentId: string): boolean {
    return (this.manualCounts.get(agentId) ?? 0) > 0;
  }
}

export interface SwitchInput {
  agentId: string;
  accountId: string;
  when: "now" | "after-turn";
  /** True when the user explicitly chose the account (bypasses automatic open redirect). */
  manual?: boolean;
  /**
   * Optional CAS guard for automatic fallback: abort with `"unchanged"` if the agent has
   * already moved away from this account (e.g. the user manually switched it meanwhile).
   */
  expectedCurrentAccountId?: string;
}

export interface SwitchOutcome {
  result: "switched" | "scheduled" | "unchanged";
  accountLabel: string;
}

/** Moves an agent to another account. The conversation stays because the store is shared. */
export async function switchAgentAccount(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: SwitchInput,
): Promise<SwitchOutcome> {
  const isUserManual = input.manual === true && input.expectedCurrentAccountId === undefined;
  if (isUserManual) pending.beginManual(input.agentId);
  try {
    return await pending.withAgentLock(input.agentId, async () => {
      pending.beginSwitch(input.agentId, input.accountId);
      try {
        const target = service.requireAccount(input.accountId);
        if (target?.unsafeDetail) throw new Error(target.unsafeDetail);
        if (serviceIsRemoving(service, input.accountId)) throw new Error("That Antigravity account is being removed.");
        if (serviceIsUnsafe(service, input.accountId)) {
          throw new Error(target?.unsafeDetail ?? "That Antigravity account is disabled.");
        }
        const accountLabel = service.labelOf(input.accountId);
      if (target) {
        // Moving an agent onto an account that cannot run would strand it there.
        // Only block on a live probe when the account has never been checked or was
        // last seen signed-out/error; when already known signed-in, switch at once
        // and refresh stale quota in the background so failover/manual switches never
        // stall 10+ seconds waiting on `agy -p /usage`.
        const known = typeof service.knownStatus === "function" ? service.knownStatus(input.accountId) : "unknown";
        if (known === "signed-in") {
          void Promise.resolve(service.quotaFor(input.accountId, 5 * 60_000)).catch(() => undefined);
        } else {
          const status = await service.quotaFor(input.accountId, 5 * 60_000);
          if (status.status === "signed-out") {
            throw new Error(`Sign in to "${accountLabel}" in Antigravity accounts before moving an agent to it.`);
          }
        }
      }
      const handle = paseo.agents.ref(input.agentId);
      const refreshed = await handle.refresh();
      if (!refreshed) throw new Error("That agent no longer exists.");
      const agent = refreshed.agent;
      if (!isAntigravityProvider(agent.provider)) {
        throw new Error("Only Antigravity agents can switch Google accounts.");
      }
      if (agent.archivedAt) throw new Error("That agent is archived.");
      const current = accountIdFromMetadata(agent.metadata);
      if (
        input.expectedCurrentAccountId !== undefined &&
        (current !== input.expectedCurrentAccountId || pending.isManual(input.agentId))
      ) {
        return { result: "unchanged", accountLabel: service.labelOf(current) };
      }
      if (current === input.accountId) {
        pending.delete(input.agentId);
        if (agent.metadata?.[PENDING_ACCOUNT_METADATA_KEY]) {
          await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null }).catch(() => undefined);
        }
        return { result: "unchanged", accountLabel };
      }
      const running = agent.status === "running" || agent.status === "initializing";
      if (input.when === "after-turn" && running) {
        // Do not overwrite ACCOUNT_METADATA_KEY while the turn is still executing on `current`:
        // turn-after attribution and fallback must see the account that actually ran this turn.
        // Persist a pending switch record so UI pills show the queued target immediately.
        pending.set(input.agentId, input.accountId);
        await handle
          .setMetadata({
            [PENDING_ACCOUNT_METADATA_KEY]: {
              accountId: input.accountId,
              requestId: randomUUID(),
              source: isUserManual ? "user" : "fallback",
            },
          })
          .catch(() => undefined);
        return { result: "scheduled", accountLabel };
      }
      // An explicit "default" keeps the system choice even when another account is the default.
      await handle.setMetadata({
        [ACCOUNT_METADATA_KEY]: input.accountId,
        [PENDING_ACCOUNT_METADATA_KEY]: null,
        [RUNTIME_ACCOUNT_METADATA_KEY]: {
          accountId: input.accountId,
          forAccount: input.accountId,
          confirmedAt: Date.now(),
        },
      });
      pending.delete(input.agentId);
      // Protect both forward reload and failure rollback reload from re-entering `redirectForOpen`.
      pending.beginManual(input.agentId);
      try {
        await handle.reload();
      } catch (error) {
        // Put the agent back where it worked, then report why the new account failed.
        const reason = error instanceof Error ? error.message : String(error);
        await handle
          .setMetadata({
            [ACCOUNT_METADATA_KEY]: current,
            [PENDING_ACCOUNT_METADATA_KEY]: null,
            [RUNTIME_ACCOUNT_METADATA_KEY]: {
              accountId: current,
              forAccount: current,
              confirmedAt: Date.now(),
            },
          })
          .catch(() => undefined);
        const restored = await handle.reload().then(
          () => true,
          () => false,
        );
        throw new Error(
          `"${accountLabel}" could not open this agent: ${reason}` +
            (restored ? ` The agent stays on "${service.labelOf(current)}".` : ""),
        );
      } finally {
        pending.endManual(input.agentId);
      }
        return { result: "switched", accountLabel };
      } finally {
        pending.endSwitch(input.agentId);
      }
    });
  } finally {
    if (isUserManual) pending.endManual(input.agentId);
  }
}

export interface MigrateInput {
  fromAccountId: string;
  toAccountId: string;
  mode: "idle-only" | "after-turn" | "now";
}

export interface MigrateOutcome {
  switched: number;
  scheduled: number;
  skipped: number;
  failed: Array<{ agentId: string; title: string | null; error: string }>;
  targetLabel: string;
}

/** Lists all agents across pages (falling back cleanly on hosts without includeBackground). */
export async function listAllAgents(paseo: PaseoApi) {
  const entries: Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let includeBackground = true;
  for (;;) {
    const page = cursor ? { limit: 200, cursor } : { limit: 200 };
    let res;
    try {
      res = await paseo.agents.list({ page, ...(includeBackground ? { filter: { includeBackground: true } } : {}) });
    } catch (error) {
      if (!includeBackground || !isUnsupportedBackgroundFilterError(error)) throw error;
      includeBackground = false;
      continue;
    }
    entries.push(...res.entries);
    if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
    cursor = res.pageInfo.nextCursor;
    if (seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
  }
  return entries;
}

/** Moves all matching Antigravity agents from one account onto another. */
export async function migrateAccountAgents(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: MigrateInput,
  onBeforeSwitch?: (agentId: string) => void,
): Promise<MigrateOutcome> {
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("Choose a different target account.");
  }
  await service.init();
  service.requireAccount(input.fromAccountId);
  const target = service.requireAccount(input.toAccountId);
  if (target?.unsafeDetail) throw new Error(target.unsafeDetail);
  if (serviceIsRemoving(service, input.toAccountId)) throw new Error("That Antigravity account is being removed.");
  const targetLabel = service.labelOf(input.toAccountId);
  if (target) {
    const status = await service.quotaFor(input.toAccountId, 5 * 60_000);
    if (status.status === "signed-out") {
      throw new Error(`Sign in to "${targetLabel}" before migrating agents to it.`);
    }
  }
  const entries = await listAllAgents(paseo);
  let switched = 0;
  let scheduled = 0;
  let skipped = 0;
  const failed: MigrateOutcome["failed"] = [];

  for (const { agent } of entries) {
    if (agent.archivedAt || !isAntigravityProvider(agent.provider)) continue;
    if (accountIdFromMetadata(agent.metadata) !== input.fromAccountId) continue;
    const running = turnInProgress(agent);
    if (running && input.mode === "idle-only") {
      skipped += 1;
      continue;
    }
    try {
      onBeforeSwitch?.(agent.id);
      const outcome = await switchAgentAccount(paseo, service, pending, {
        agentId: agent.id,
        accountId: input.toAccountId,
        when: input.mode === "now" ? "now" : "after-turn",
        manual: true,
      });
      if (outcome.result === "switched") switched += 1;
      else if (outcome.result === "scheduled") scheduled += 1;
      else skipped += 1;
    } catch (error) {
      failed.push({
        agentId: agent.id,
        title: agent.title ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { switched, scheduled, skipped, failed, targetLabel };
}

/** Clears any queued pending account switch on an Antigravity agent. */
export async function cancelPendingSwitch(
  paseo: PaseoApi,
  pending: PendingSwitches,
  agentId: string,
): Promise<{ cancelled: boolean }> {
  const handle = paseo.agents.ref(agentId);
  const snapshot = await handle.refresh().catch(() => null);
  if (!snapshot || snapshot.agent.archivedAt || !isAntigravityProvider(snapshot.agent.provider)) {
    return { cancelled: false };
  }
  const metadata = snapshot.agent.metadata as Record<string, unknown>;
  const queued = pendingSwitchFromMetadata(metadata) ?? (pending.targetOf(agentId) ? { requestId: null } : null);
  if (!queued) return { cancelled: false };
  pending.cancel(agentId);
  await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null }).catch(() => undefined);
  return { cancelled: true };
}

/** Inspects unarchived Antigravity agents bound to or queued for `accountId` and files to preserve before removal. */
export async function previewAccountRemoval(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  accountId: string,
): Promise<AccountRemovalPreview> {
  await service.init();
  // Capture in-flight switch targets BEFORE host pagination so an agent that finishes registering
  // mid-pagination cannot slip between pages and disappear from the unconfirmed set.
  const inflightBefore = pending.activeAgentIdsForAccount(accountId);
  const [entries, savedFiles] = await Promise.all([
    listAllAgents(paseo),
    service.savedFiles(accountId, { forRemoval: true }),
  ]);
  const activeAgents: AccountRemovalPreview["activeAgents"] = [];
  const pendingInboundAgents: AccountRemovalPreview["pendingInboundAgents"] = [];
  const seenAgentIds = new Set<string>();
  const archivedAgentIds = new Set<string>();
  for (const { agent } of entries) {
    if (agent.archivedAt) {
      archivedAgentIds.add(agent.id);
      continue;
    }
    if (!isAntigravityProvider(agent.provider)) continue;
    const effective = accountIdFromMetadata(agent.metadata);
    if (effective === accountId) {
      seenAgentIds.add(agent.id);
      activeAgents.push({
        id: agent.id,
        title: agent.title ?? null,
        running: turnInProgress(agent),
      });
    } else if (pendingAccountIdFromMetadata(agent.metadata) === accountId) {
      pendingInboundAgents.push({
        id: agent.id,
        title: agent.title ?? null,
      });
    }
  }
  // Merge both pre-pagination and post-pagination in-flight switch targets.
  for (const agentId of new Set([...inflightBefore, ...pending.activeAgentIdsForAccount(accountId)])) {
    if (seenAgentIds.has(agentId) || archivedAgentIds.has(agentId)) continue;
    seenAgentIds.add(agentId);
    activeAgents.push({ id: agentId, title: null, running: true });
  }
  return { activeAgents, pendingInboundAgents, savedFiles };
}

/** Counts unarchived Antigravity agents currently using or launching on `accountId`. Fail-closed when agent enumeration fails. */
export async function countActiveAgentsOnAccount(
  paseo: PaseoApi,
  pending: PendingSwitches,
  accountId: string,
): Promise<number> {
  // Capture unconfirmed switch targets synchronously BEFORE the first await so an agent that
  // confirms mid-pagination is never dropped from the union.
  const inflightBefore = pending.activeAgentIdsForAccount(accountId);
  let entries: Awaited<ReturnType<typeof listAllAgents>>;
  try {
    entries = await listAllAgents(paseo);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not verify whether active agents are using this account (${detail}). Retry or confirm force removal.`,
    );
  }
  const activeIds = new Set<string>();
  const archivedIds = new Set<string>();
  for (const { agent } of entries) {
    if (agent.archivedAt) {
      archivedIds.add(agent.id);
      continue;
    }
    if (!isAntigravityProvider(agent.provider)) continue;
    if (accountIdFromMetadata(agent.metadata) === accountId) {
      activeIds.add(agent.id);
    }
  }
  // Merge both pre-pagination and post-pagination unconfirmed switch targets.
  for (const agentId of new Set([...inflightBefore, ...pending.activeAgentIdsForAccount(accountId)])) {
    if (!archivedIds.has(agentId)) activeIds.add(agentId);
  }
  return activeIds.size;
}

/** The fallback controller's part of the session-open path; kept as an interface to avoid an import cycle. */
export interface OpenFallback {
  healthOf(accountId: string, model?: string | null): Promise<FallbackEvent["reason"] | null>;
  redirectForOpen(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    reason: FallbackEvent["reason"],
    record: boolean,
    model?: string | null,
    explicitTarget?: string | null,
  ): Promise<string | null>;
  pickNext(current: string, tried: ReadonlySet<string>, model?: string | null): Promise<string | null>;
  pickBest?(model?: string | null): Promise<string | null>;
  lowQuotaTarget?(accountId: string, model?: string | null): Promise<string | null>;
  /** Runs async per-agent post-turn work in the fallback controller's FIFO queue. */
  enqueueAgentWork?(agentId: string, task: () => Promise<void>, onError?: (error: unknown) => void): void;
}

export interface HookObservers {
  /** Samples usage identity when a turn starts (before attribution), so spans see the account in use. */
  onTurnStart?: (at: number) => Promise<void>;
  onConversationAccount?: (conversationId: string, accountId: string, at?: number) => void;
  onAgentArchived?: (agentId: string) => void;
  /** Only register `agent.open.before` when true, preserving pure-DSH zero-invalidation guarantee. */
  registerOpenBefore: boolean;
  /** Optional callback invoked with the plugin handler context (e.g. to capture PaseoApi). */
  onContext?: (ctx: PluginHandlerContext) => void;
}

/**
 * Whether opening an agent must fail when its account is unhealthy and no other account can take
 * it. A new agent fails fast, and so does a signed-out or removed account. An existing agent whose
 * account is only out of quota or cooling down still opens there: Paseo opens agents to show the
 * chat and list commands, so failing would hide the conversation, while its next turn reports the
 * real error and fallback can still move it once another account recovers.
 */
export function blocksOpenWithoutHealthyAccount(
  reason: "create" | "resume" | "refresh" | "import",
  problem: FallbackEvent["reason"],
): boolean {
  return reason === "create" || problem === "auth";
}

async function resolveInitialAccount(
  service: AccountService,
  fallback: OpenFallback | undefined,
  model: string | null,
  explicit: string | null,
  workspaceDefault: string | null = null,
): Promise<{
  accountId: string;
  autoCreated: boolean;
  /** Why the resolved account cannot serve, from the one health probe this function runs. */
  healthProblem: FallbackEvent["reason"] | null;
  /** True when there is no healthy alternative to an unhealthy resolved account. */
  healthyAlternative: boolean;
}> {
  const state = await service.state();
  // A per-workspace default outranks the global default for both create and mid-chat provider switches.
  const effectiveDefault = workspaceDefault ?? state.defaultAccountId;
  if (explicit === AUTO_ACCOUNT_ID || effectiveDefault === AUTO_ACCOUNT_ID) {
    const picked = (await fallback?.pickBest?.(model)) ?? state.resolvedDefaultAccountId ?? SYSTEM_ACCOUNT_ID;
    return { accountId: picked, autoCreated: true, healthProblem: null, healthyAlternative: true };
  }
  let chosen: string = effectiveDefault;
  let healthProblem: FallbackEvent["reason"] | null = null;
  let healthyAlternative = true;
  const fallbackSettings = service.fallbackSettings();
  if (fallbackSettings.enabled && fallback) {
    const problem = await fallback.healthOf(chosen, model);
    if (problem) {
      const better = await fallback.pickNext(chosen, new Set([chosen]), model);
      if (better) chosen = better;
      else {
        healthProblem = problem;
        healthyAlternative = false;
      }
    } else if (model && fallback.lowQuotaTarget) {
      const preemptive = await fallback.lowQuotaTarget(chosen, model);
      if (preemptive) chosen = preemptive;
    }
  }
  if (chosen === SYSTEM_ACCOUNT_ID) {
    return { accountId: SYSTEM_ACCOUNT_ID, autoCreated: false, healthProblem, healthyAlternative };
  }
  const account = service.store.get(chosen);
  if (
    !account ||
    account.unsafeDetail ||
    serviceIsRemoving(service, chosen) ||
    serviceIsUnsafe(service, chosen) ||
    service.knownStatus(account.id) === "signed-out" ||
    (typeof service.hasSignInFile === "function" && !(await service.hasSignInFile(account.id)))
  ) {
    console.warn(
      `dsh-paseo/antigravity: default account ${chosen} cannot run; agent stays on the system sign-in`,
    );
    // The system sign-in is not the account probed above, so its health is unknown here: do not
    // carry the abandoned account's problem over to a usable system sign-in.
    return { accountId: SYSTEM_ACCOUNT_ID, autoCreated: false, healthProblem: null, healthyAlternative: true };
  }
  return { accountId: chosen, autoCreated: false, healthProblem, healthyAlternative };
}

export function registerHooks(
  server: PluginServerContext,
  service: AccountService,
  pending: PendingSwitches,
  fallback?: OpenFallback,
  observers?: HookObservers,
): Array<() => void> {
  const removers: Array<() => void> = [];

  // New Antigravity agents get the default account (or Auto smart routing / best fallback / preemptive low-quota switch).
  removers.push(
    server.addHook("agent.create.before", async ({ request }, ctx) => {
      observers?.onContext?.(ctx);
      if (!isAntigravityProvider(request.config.provider)) return undefined;
      await service.init();
      const model = request.config.model?.trim() || null;
      const requestMetadata = request.metadata ?? {};
      const baseMetadata = {
        ...requestMetadata,
        ...(model ? { [CREATED_MODEL_METADATA_KEY]: model } : {}),
      };
      const selected = requestMetadata[ACCOUNT_METADATA_KEY];
      const explicit = typeof selected === "string" && selected.length > 0 ? selected : null;
      const workspaceId = request.workspaceId ?? null;
      const hasStaleDefaultSource = requestMetadata[CREATED_DEFAULT_SOURCE_METADATA_KEY] != null;
      // Older Paseo hosts omit workspaceId from agent.create.before, so a per-workspace default cannot
      // be resolved yet. Mark the creation and let the immediately following agent.open.before (which
      // carries the workspaceId) own the assignment instead of hard-coding the global default.
      const deferWorkspaceDefault =
        !explicit &&
        !workspaceId &&
        typeof service.hasWorkspaceDefaults === "function" &&
        service.hasWorkspaceDefaults();
      if (explicit && explicit !== AUTO_ACCOUNT_ID) {
        const metadata = hasStaleDefaultSource
          ? { ...baseMetadata, [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null }
          : baseMetadata;
        return model || hasStaleDefaultSource ? { ...request, metadata } : undefined;
      }
      if (deferWorkspaceDefault) {
        return {
          ...request,
          metadata: { ...baseMetadata, [CREATED_DEFAULT_SOURCE_METADATA_KEY]: "global" },
        };
      }
      const workspaceDefault = serviceWorkspaceDefault(service, workspaceId);
      const resolved = await resolveInitialAccount(service, fallback, model, explicit, workspaceDefault);
      return {
        ...request,
        metadata: {
          ...baseMetadata,
          [ACCOUNT_METADATA_KEY]: resolved.accountId,
          ...(resolved.autoCreated ? { [CREATED_AUTO_METADATA_KEY]: true } : {}),
          ...(hasStaleDefaultSource ? { [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null } : {}),
        },
      };
    }),
  );

  // Conditionally register `agent.open.before` ONLY when Antigravity CLI or profile accounts exist.
  // Paseo calls `invalidatePluginSessions()` on start/stop for plugins that register `agent.open.before`;
  // skipping it on pure-DSH machines guarantees zero agent reloads on plugin restarts.
  if (observers?.registerOpenBefore) {
    removers.push(
      server.addHook("agent.open.before", async ({ request }, ctx) => {
        observers.onContext?.(ctx);
        const { paseo } = ctx;
        if (!isAntigravityProvider(request.provider)) return undefined;
        await service.init();
        const rawSelected = request.metadata?.[ACCOUNT_METADATA_KEY];
        const hasAssignedAccount = typeof rawSelected === "string" && rawSelected.length > 0;
        const createdModel =
          typeof request.metadata?.[CREATED_MODEL_METADATA_KEY] === "string"
            ? (request.metadata[CREATED_MODEL_METADATA_KEY] as string)
            : null;
        const workspaceId = request.workspaceId ?? null;
        const hasDefaultSourceMarker = request.metadata?.[CREATED_DEFAULT_SOURCE_METADATA_KEY] != null;
        const workspaceDefault = serviceWorkspaceDefault(service, workspaceId);
        // Mid-chat provider switches (Paseo 0.19+) enter `agent.open.before` without firing
        // `agent.create.before`, leaving both ACCOUNT_METADATA_KEY and CREATED_MODEL_METADATA_KEY unset.
        // A `createdDefaultSource` marker means a host without workspaceId deferred the default here.
        const needsDefaultAssignment =
          !hasAssignedAccount &&
          (!createdModel || hasDefaultSourceMarker) &&
          request.purpose !== "history" &&
          typeof service.state === "function";
        let accountId = accountIdFromMetadata(request.metadata);
        const needsAuto = !needsDefaultAssignment && accountId === AUTO_ACCOUNT_ID;
        const needsFallback =
          !needsDefaultAssignment &&
          request.purpose !== "history" &&
          service.fallbackSettings().enabled &&
          Boolean(fallback) &&
          !pending.isManual(request.agentId);
        let model = createdModel;
        if (needsDefaultAssignment || needsAuto || needsFallback) {
          const ref = paseo.agents.ref(request.agentId);
          const current = typeof ref.current === "function" ? ref.current() : undefined;
          const currentModel = modelFromAntigravitySnapshot(current);
          if (typeof currentModel === "string") {
            model = currentModel;
          } else if (currentModel === undefined) {
            const snapshot = await ref.refresh().catch(() => null);
            const refreshedModel = modelFromAntigravitySnapshot(snapshot?.agent);
            if (typeof refreshedModel === "string") {
              model = refreshedModel;
            }
          }
        }
        if (needsDefaultAssignment) {
          const resolved = await resolveInitialAccount(service, fallback, model, null, workspaceDefault);
          accountId = resolved.accountId;
          // v0.4.1: a brand-new agent must not open on an unhealthy account that has no alternative.
          // Reuse the health probe `resolveInitialAccount` just ran instead of probing again, so the
          // open never pays a second fallback-probe budget. This gate is limited to the create path:
          // an existing agent (`needsFallback` below) whose account is only out of quota/cooling down
          // keeps opening so its chat stays visible, and its next turn reports the real error.
          if (
            resolved.healthProblem &&
            !resolved.healthyAlternative &&
            blocksOpenWithoutHealthyAccount("create", resolved.healthProblem)
          ) {
            throw new Error(
              "No healthy account is available for this agent. Retry after account availability changes.",
            );
          }
          const ref = paseo.agents.ref(request.agentId);
          if (typeof ref.setMetadata === "function") {
            const assignedPatch: Record<string, string | boolean | null> = {
              [ACCOUNT_METADATA_KEY]: accountId,
              ...(resolved.autoCreated ? { [CREATED_AUTO_METADATA_KEY]: true } : {}),
              ...(model ? { [CREATED_MODEL_METADATA_KEY]: model } : {}),
              ...(hasDefaultSourceMarker ? { [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null } : {}),
            };
            void ref.setMetadata(assignedPatch).catch(() => undefined);
          }
        } else if (hasDefaultSourceMarker) {
          // Stale marker on an agent that already has an account: clear it without touching the account.
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({ [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null })
            .catch(() => undefined);
        }
        if (needsAuto) {
          const picked = (await fallback?.pickBest?.(model)) ?? SYSTEM_ACCOUNT_ID;
          accountId = picked;
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({
              [RUNTIME_ACCOUNT_METADATA_KEY]: {
                accountId: picked,
                forAccount: AUTO_ACCOUNT_ID,
                updatedAt: new Date().toISOString(),
              },
              ...(hasDefaultSourceMarker ? { [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null } : {}),
            })
            .catch(() => undefined);
        }
        // Fallback / low-quota preemptive switch: an account known to be unable to serve or below
        // the configured low-quota threshold gives way to a healthier account, unless manual switch.
        if (needsFallback && fallback) {
          const reason = await fallback.healthOf(accountId, model);
          if (reason) {
            const next = await fallback.redirectForOpen(
              paseo,
              request.agentId,
              accountId,
              reason,
              request.purpose === "interactive",
              model,
            );
            if (next) accountId = next;
          } else if (request.purpose === "interactive" && model && fallback.lowQuotaTarget) {
            const preemptive = await fallback.lowQuotaTarget(accountId, model);
            if (preemptive) {
              const next = await fallback.redirectForOpen(
                paseo,
                request.agentId,
                accountId,
                "low-quota",
                true,
                model,
                preemptive,
              );
              if (next) accountId = next;
            }
          }
        }
        const account = accountId === SYSTEM_ACCOUNT_ID ? null : service.store.get(accountId);
        if (accountId !== SYSTEM_ACCOUNT_ID) {
          const hasToken =
            typeof service.hasSignInFile === "function" ? await service.hasSignInFile(accountId) : true;
          const removing = serviceIsRemoving(service, accountId);
          const unsafe = serviceIsUnsafe(service, accountId);
          const problem = !account || removing
            ? "The Antigravity account this agent was using has been removed."
            : account.unsafeDetail ??
              (unsafe ? "This Antigravity account is disabled." : null) ??
              (!hasToken ? "This Antigravity account has no independent sign-in." : null);
          if (problem) {
            if (request.purpose === "history") accountId = SYSTEM_ACCOUNT_ID;
            else {
              throw new Error(
                `${problem} Switch the agent to another account with the account pill above the composer.`,
              );
            }
          }
        }
        if (accountId !== SYSTEM_ACCOUNT_ID) await service.ensureAccountProfile(accountId);
        const existingPrompt = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
        const appendSystemPrompt =
          request.purpose !== "history" && !existingPrompt.includes(QUESTION_RECOMMENDED_PROMPT)
            ? [...existingPrompt, QUESTION_RECOMMENDED_PROMPT]
            : request.appendSystemPrompt;
        return {
          ...request,
          ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
          env: { ...request.env, ...sessionEnv(accountId, request.env) },
        };
      }),
    );
  }

  // Record account attribution right as a turn starts so span-based attribution splits accurately by timestamp.
  removers.push(
    server.addHook("agent.turn.before", async ({ agent }, ctx) => {
      observers?.onContext?.(ctx);
      if (!isAntigravityProvider(agent.provider)) return;
      const at = Date.now();
      // Sample usage identity even when attribution is not registered; awaiting it before the
      // attribution callback keeps the account span in place before the turn is recorded.
      const identity = observers?.onTurnStart?.(at)?.catch(() => undefined);
      if (!observers?.onConversationAccount) return;
      await service.init();
      const accountId = accountIdFromMetadata(agent.metadata);
      if (accountId === AUTO_ACCOUNT_ID) return;
      const conversation = ctx.paseo.agents.ref(agent.id).refresh().catch(() => null);
      void Promise.all([conversation, identity])
        .then(([snapshot]) => {
          const conversationId = conversationIdFrom(snapshot?.agent.persistence);
          if (conversationId) observers.onConversationAccount?.(conversationId, accountId, at);
        })
        .catch(() => undefined);
    }),
  );

  // A finished turn used quota: capture turn-boundary state synchronously, then confirm attribution and
  // schedule the quota refresh on the fallback controller's per-agent FIFO queue so turn.after returns
  // immediately and never interleaves with failure handling for the same agent.
  const quotaRefresh = new Map<string, NodeJS.Timeout>();
  removers.push(
    server.addHook("agent.turn.after", async ({ agent, turnId }, ctx) => {
      observers?.onContext?.(ctx);
      const { paseo } = ctx;
      if (!isAntigravityProvider(agent.provider)) return;
      const finishedAt = Date.now();
      const accountId = accountIdFromMetadata(agent.metadata);
      const runPostTurn = async () => {
        if (observers?.onConversationAccount && accountId !== AUTO_ACCOUNT_ID) {
          const snapshot = await Promise.resolve(paseo.agents.ref(agent.id).refresh()).catch(() => null);
          const conversationId = conversationIdFrom(snapshot?.agent.persistence);
          if (conversationId) observers.onConversationAccount?.(conversationId, accountId, finishedAt);
        }
        if (accountId === AUTO_ACCOUNT_ID) return;
        clearTimeout(quotaRefresh.get(accountId));
        quotaRefresh.set(
          accountId,
          setTimeout(() => {
            quotaRefresh.delete(accountId);
            void service.refreshOne(accountId).catch(() => undefined);
          }, 15_000),
        );
      };
      const report = (error: unknown) => {
        console.error(`dsh-paseo/antigravity: post-turn attribution for ${agent.id} failed`, error);
      };
      if (fallback?.enqueueAgentWork) fallback.enqueueAgentWork(agent.id, runPostTurn, report);
      else void runPostTurn().catch(report);
    }),
  );
  removers.push(() => {
    for (const timer of quotaRefresh.values()) clearTimeout(timer);
    quotaRefresh.clear();
  });

  // Deferred switches run as soon as the agent's turn ends.
  removers.push(
    server.addHook("agent.turn.after", async ({ agent, turnId }, ctx) => {
      observers?.onContext?.(ctx);
      const { paseo } = ctx;
      const target = pending.take(agent.id);
      if (!target) return;
      pending.beginDeferred(agent.id);
      pending.markDeferredTurn(agent.id, turnId);
      try {
        await service.init();
        if (target !== SYSTEM_ACCOUNT_ID) {
          const account = service.store.get(target);
          if (!account || account.unsafeDetail) return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        await pending.withAgentLock(agent.id, async () => {
          const handle = paseo.agents.ref(agent.id);
          const snapshot = await handle.refresh().catch(() => null);
          if (!snapshot || snapshot.agent.archivedAt) return;
          const previous = accountIdFromMetadata(snapshot.agent.metadata);
          if (previous === target) {
            await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null }).catch(() => undefined);
            return;
          }
          pending.beginManual(agent.id);
          try {
            await handle.setMetadata({
              [ACCOUNT_METADATA_KEY]: target,
              [PENDING_ACCOUNT_METADATA_KEY]: null,
              [RUNTIME_ACCOUNT_METADATA_KEY]: {
                accountId: target,
                forAccount: target,
                confirmedAt: Date.now(),
              },
            });
            try {
              await handle.reload();
            } catch (reloadError) {
              await handle
                .setMetadata({
                  [ACCOUNT_METADATA_KEY]: previous,
                  [PENDING_ACCOUNT_METADATA_KEY]: null,
                  [RUNTIME_ACCOUNT_METADATA_KEY]: {
                    accountId: previous,
                    forAccount: previous,
                    confirmedAt: Date.now(),
                  },
                })
                .catch(() => undefined);
              await handle.reload().catch(() => undefined);
              throw reloadError;
            }
          } catch (error) {
            console.error(`dsh-paseo/antigravity: deferred switch of ${agent.id} failed`, error);
          } finally {
            pending.endManual(agent.id);
          }
        });
      } finally {
        pending.markDeferredTurn(agent.id, turnId);
        pending.endDeferred(agent.id);
      }
    }),
  );

  removers.push(
    server.addHook("agent.archive.after", async ({ agent }, ctx) => {
      observers?.onContext?.(ctx);
      pending.delete(agent.id);
      pending.clearDeferredTurn(agent.id);
      observers?.onAgentArchived?.(agent.id);
    }),
  );

  return removers;
}
