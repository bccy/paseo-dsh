import type {
  PluginHandlerContext,
  PluginHookRequests,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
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
  configuredAccountIdFromMetadata,
  isAntigravityProvider,
  isUnsupportedBackgroundFilterError,
  pendingAccountIdFromMetadata,
  pendingSwitchFromMetadata,
  unconfirmedSwitchFromMetadata,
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
    Boolean(agent.activeTurn) ||
    agent.status === "running" ||
    agent.status === "initializing"
  );
}

interface QueuedSwitch {
  accountId: string;
  requestId?: string;
  expectedCurrentAccountId?: string;
  expectedModel?: string | null;
  turnId?: string | null;
}

type AccountMetadata = Readonly<Record<string, unknown>> | null | undefined;

interface OpenAccount {
  source: string;
  target: string;
  writeId?: string;
  confirmation?: { accountId: string; forAccount: string; confirmedAt: number; consumedRequestId?: string };
}

/** Agents that switch account once their running turn ends, plus in-flight manual/controlled switches. */
export class PendingSwitches {
  private readonly pending = new Map<string, QueuedSwitch>();
  private readonly executing = new Set<string>();
  private readonly deferredTurns = new Map<string, { turnId: string | null; at: number }>();
  private readonly manualCounts = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly turnGuards = new Map<string, symbol>();
  /** Agents whose manual/ad-hoc switch to `accountId` is being applied right now. */
  private readonly switching = new Map<string, string>();
  private readonly opened = new Map<string, OpenAccount>();
  private readonly reloading = new Map<string, string>();

  async reloadSwitch<T>(agentId: string, writeId: string, reload: () => Promise<T>, onSuccess: () => void): Promise<T> {
    this.reloading.set(agentId, writeId);
    try {
      const result = await reload();
      if (result !== null && this.isReloading(agentId, writeId)) onSuccess();
      return result;
    } finally {
      this.reloading.delete(agentId);
    }
  }

  isReloading(agentId: string, writeId: string): boolean {
    return this.reloading.get(agentId) === writeId;
  }

  recordOpen(agentId: string, source: string, target: string, writeId?: string): void {
    this.clearOpen(agentId);
    if (source !== target) this.opened.set(agentId, { source, target, writeId });
  }

  recordReload(agentId: string, source: string, target: string, writeId: string, consumedRequestId?: string): void {
    this.opened.set(agentId, {
      source, target, writeId,
      confirmation: {
        accountId: target, forAccount: target, confirmedAt: Date.now(),
        ...(consumedRequestId ? { consumedRequestId } : {}),
      },
    });
  }

  clearOpen(agentId: string): void {
    this.reloading.delete(agentId);
    this.opened.delete(agentId);
  }

  hasOpenRedirect(agentId: string): boolean {
    const opened = this.opened.get(agentId);
    return Boolean(opened && !opened.confirmation);
  }

  private matchingOpen(agentId: string, metadata: AccountMetadata): OpenAccount | undefined {
    const opened = this.opened.get(agentId);
    if (!opened || opened.source !== accountIdFromMetadata(metadata) ||
        opened.writeId !== unconfirmedSwitchFromMetadata(metadata)?.writeId) return undefined;
    return opened;
  }

  effectiveAccountId(agentId: string, metadata: AccountMetadata, _paseo?: PaseoApi): string {
    return this.matchingOpen(agentId, metadata)?.target ?? accountIdFromMetadata(metadata);
  }

  async confirmReload(paseo: PaseoApi, agentId: string, metadata: AccountMetadata): Promise<boolean> {
    const opened = this.matchingOpen(agentId, metadata);
    if (!opened?.confirmation) return false;
    await paseo.agents.ref(agentId).setMetadata({ [RUNTIME_ACCOUNT_METADATA_KEY]: opened.confirmation });
    if (this.opened.get(agentId) === opened) this.opened.delete(agentId);
    return true;
  }

  async retryConfirmation(paseo: PaseoApi, agentId: string, metadata: AccountMetadata): Promise<void> {
    const opened = this.matchingOpen(agentId, metadata);
    if (!opened?.confirmation) return;
    await this.withAgentLock(agentId, async () => {
      if (this.opened.get(agentId) !== opened) return;
      const latest = await paseo.agents.ref(agentId).refresh();
      if (!latest || latest.agent.id !== agentId || latest.agent.archivedAt || !isAntigravityProvider(latest.agent.provider) ||
          this.matchingOpen(agentId, latest.agent.metadata) !== opened) return;
      await this.confirmReload(paseo, agentId, latest.agent.metadata);
    });
  }

  protectsAccount(agent: AgentSnapshot, accountId: string): boolean {
    const unconfirmed = unconfirmedSwitchFromMetadata(agent.metadata);
    return this.effectiveAccountId(agent.id, agent.metadata) === accountId ||
      unconfirmed?.sourceAccountId === accountId || unconfirmed?.targetAccountId === accountId;
  }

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
        this.turnGuards.delete(agentId);
      }
    }
  }

  set(agentId: string, accountId: string, conditions?: Omit<QueuedSwitch, "accountId">): void {
    this.pending.set(agentId, { accountId, ...conditions });
  }

  has(agentId: string): boolean {
    return this.pending.has(agentId);
  }

  hasPendingOrActive(agentId: string): boolean {
    return this.pending.has(agentId) || this.executing.has(agentId);
  }

  queued(agentId: string): QueuedSwitch | undefined {
    return this.pending.get(agentId);
  }

  take(agentId: string): string | undefined {
    const value = this.queued(agentId);
    this.delete(agentId);
    return value?.accountId;
  }

  beginTurn(agentId: string, turnId: string | null): void {
    this.turnGuards.delete(agentId);
    const queued = this.pending.get(agentId);
    if (queued) this.pending.set(agentId, { ...queued, turnId });
  }

  guardUntilNextTurn(agentId: string): () => boolean {
    const guard = this.turnGuards.get(agentId) ?? Symbol();
    this.turnGuards.set(agentId, guard);
    return () => this.turnGuards.get(agentId) !== guard;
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
    return this.pending.get(agentId)?.accountId ?? null;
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
      if (target.accountId === accountId) ids.add(agentId);
    }
    for (const [agentId, target] of this.switching) {
      if (target === accountId) ids.add(agentId);
    }
    for (const [agentId, opened] of this.opened) {
      if (opened.target === accountId) ids.add(agentId);
    }
    return [...ids];
  }

  cancel(agentId: string): string | null {
    const target = this.targetOf(agentId);
    this.pending.delete(agentId);
    if (!this.executing.has(agentId)) this.deferredTurns.delete(agentId);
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
  confirmInterrupt?: boolean;
  expectedTurnId?: string | null;
  /** True when the user explicitly chose the account (bypasses automatic open redirect). */
  manual?: boolean;
  /**
   * Optional CAS guard for automatic fallback: abort with `"unchanged"` if the agent has
   * already moved away from this account (e.g. the user manually switched it meanwhile).
   */
  expectedCurrentAccountId?: string;
  expectedModel?: string | null;
  expectedRequestId?: string;
  expectedPending?: ReturnType<typeof pendingSwitchFromMetadata>;
  requireNotRunning?: boolean;
  shouldAbort?: () => boolean;
}

export interface SwitchOutcome {
  result: "switched" | "scheduled" | "unchanged" | "busy";
  accountLabel: string;
}

/** Max cache age for post-switch background quota refreshes (2 min) to keep the pill fresh without over-probing. */
const POST_SWITCH_QUOTA_MAX_AGE_MS = 2 * 60_000;

function refreshAccountQuotaInBackground(
  service: Pick<AccountService, "quotaFor">,
  accountId: string | null | undefined,
): void {
  if (!accountId || accountId === AUTO_ACCOUNT_ID || typeof service.quotaFor !== "function") return;
  void Promise.resolve(service.quotaFor(accountId, POST_SWITCH_QUOTA_MAX_AGE_MS, { skipPlan: true })).catch(
    () => undefined,
  );
}

/** Moves an agent to another account. The conversation stays because the store is shared. */
export async function switchAgentAccount(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: SwitchInput,
): Promise<SwitchOutcome> {
  const isUserManual = input.manual === true && !input.shouldAbort && !input.expectedRequestId;
  const forceInterrupt = isUserManual && input.when === "now" && input.confirmInterrupt === true && !input.requireNotRunning;
  const turnStarted = pending.guardUntilNextTurn(input.agentId);
  const aborted = () => turnStarted() || input.shouldAbort?.() === true ||
    (!isUserManual && pending.isManual(input.agentId));
  const unchanged = (accountId = input.expectedCurrentAccountId ?? input.accountId): SwitchOutcome => ({
    result: isUserManual && input.expectedCurrentAccountId === undefined ? "busy" : "unchanged",
    accountLabel: service.labelOf(accountId),
  });
  if (isUserManual) pending.beginManual(input.agentId);
  try {
    return await pending.withAgentLock(input.agentId, async () => {
      if (aborted()) return unchanged();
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
          const known = typeof service.knownStatus === "function" ? service.knownStatus(input.accountId) : "unknown";
          if (known !== "signed-in") {
            const status = await service.quotaFor(input.accountId, 5 * 60_000);
            if (aborted()) return unchanged();
            if (status.status === "signed-out") {
              throw new Error(`Sign in to "${accountLabel}" in Antigravity accounts before moving an agent to it.`);
            }
          }
        }
        const handle = paseo.agents.ref(input.agentId);
        const refreshed = await handle.refresh();
        if (aborted()) return unchanged();
        if (!refreshed) throw new Error("That agent no longer exists.");
        const agent = refreshed.agent;
        const current = pending.effectiveAccountId(agent.id, agent.metadata);
        if (!isAntigravityProvider(agent.provider)) {
          if (input.requireNotRunning || input.expectedCurrentAccountId !== undefined) {
            if (input.expectedRequestId) pending.delete(input.agentId);
            return unchanged(current);
          }
          throw new Error("Only Antigravity agents can switch Google accounts.");
        }
        if (agent.archivedAt) {
          if (input.expectedCurrentAccountId !== undefined) return unchanged(current);
          throw new Error("That agent is archived.");
        }
        const queued = pendingSwitchFromMetadata(agent.metadata);
        const ticket = pending.queued(input.agentId);
        if (input.expectedPending !== undefined && (
          input.expectedPending?.requestId !== queued?.requestId || input.expectedPending?.accountId !== queued?.accountId ||
          (ticket && (ticket.requestId !== queued?.requestId || ticket.accountId !== queued?.accountId))
        )) return unchanged(current);
        if (
          (input.expectedCurrentAccountId !== undefined && input.expectedCurrentAccountId !== current) ||
          (input.expectedModel !== undefined && input.expectedModel !== (agent.model ?? null)) ||
          (input.expectedRequestId !== undefined &&
            (queued?.requestId !== input.expectedRequestId || queued.accountId !== input.accountId))
        ) {
          if (input.expectedRequestId) {
            pending.delete(input.agentId);
            if (queued?.requestId === input.expectedRequestId) {
              await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null });
            }
          }
          return unchanged(current);
        }
        if (input.requireNotRunning && turnInProgress(agent)) return unchanged(current);
        const staged = unconfirmedSwitchFromMetadata(agent.metadata);
        if (current === input.accountId && (!staged || await pending.confirmReload(paseo, agent.id, agent.metadata))) {
          if (queued) await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null });
          pending.delete(input.agentId);
          return { result: "unchanged", accountLabel };
        }
        const canInterrupt = forceInterrupt && turnInProgress(agent) &&
          (input.expectedTurnId === undefined || input.expectedTurnId === (agent.activeTurn?.turnId ?? null));
        const runningAccount = current !== accountIdFromMetadata(agent.metadata)
          ? { accountId: current, forAccount: configuredAccountIdFromMetadata(agent.metadata), confirmedAt: Date.now() }
          : undefined;
        if (!canInterrupt && turnInProgress(agent)) {
          const requestId = randomUUID();
          pending.set(input.agentId, input.accountId, {
            requestId,
            expectedCurrentAccountId: current,
            expectedModel: agent.model ?? null,
            turnId: agent.activeTurn?.turnId,
          });
          try {
            await handle.setMetadata({
              ...(runningAccount ? { [RUNTIME_ACCOUNT_METADATA_KEY]: runningAccount } : {}),
              [PENDING_ACCOUNT_METADATA_KEY]: {
                accountId: input.accountId,
                requestId,
                source: isUserManual ? "user" : "fallback",
              },
            });
          } catch (error) {
            pending.delete(input.agentId);
            throw error;
          }
          return { result: "scheduled", accountLabel };
        }
        const previous = {
          [ACCOUNT_METADATA_KEY]: agent.metadata?.[ACCOUNT_METADATA_KEY] ?? null,
          [PENDING_ACCOUNT_METADATA_KEY]: agent.metadata?.[PENDING_ACCOUNT_METADATA_KEY] ?? null,
          [RUNTIME_ACCOUNT_METADATA_KEY]: runningAccount ?? agent.metadata?.[RUNTIME_ACCOUNT_METADATA_KEY] ?? null,
        };
        const writeId = randomUUID();
        const { provider, model } = agent;
        const originalTurn = agent.activeTurn?.turnId;
        const ownsWrite = (snapshot: AgentSnapshot) => {
          const record = snapshot.metadata?.[RUNTIME_ACCOUNT_METADATA_KEY];
          return snapshot.id === input.agentId && snapshot.metadata?.[ACCOUNT_METADATA_KEY] === input.accountId &&
            snapshot.metadata[PENDING_ACCOUNT_METADATA_KEY] == null && typeof record === "object" && record !== null &&
            "writeId" in record && record.writeId === writeId && "unconfirmed" in record && record.unconfirmed === true;
        };
        const matchesAgent = (snapshot: AgentSnapshot) => snapshot.id === input.agentId &&
          snapshot.provider === provider && !snapshot.archivedAt && (snapshot.model ?? null) === (model ?? null);
        const readSnapshot = async () => {
          try {
            return (await handle.refresh())?.agent;
          } catch {
            return undefined;
          }
        };
        const refreshWrite = async () => {
          const latest = await readSnapshot();
          if (latest) return latest;
          const retry = await readSnapshot();
          if (retry && ownsWrite(retry)) await handle.setMetadata(previous);
          throw new Error(`Could not verify the account switch to "${accountLabel}". The switch is unconfirmed.`);
        };
        if (aborted()) return unchanged(current);
        await handle.setMetadata({
          [ACCOUNT_METADATA_KEY]: input.accountId,
          [PENDING_ACCOUNT_METADATA_KEY]: null,
          [RUNTIME_ACCOUNT_METADATA_KEY]: {
            writeId, unconfirmed: true, sourceAccountId: current, targetAccountId: input.accountId,
          },
        });
        const latest = await refreshWrite();
        const owned = ownsWrite(latest);
        const configuredOnly = !isUserManual && !input.expectedRequestId && previous[RUNTIME_ACCOUNT_METADATA_KEY] == null &&
          latest.metadata?.[ACCOUNT_METADATA_KEY] === input.accountId && latest.metadata[RUNTIME_ACCOUNT_METADATA_KEY] == null &&
          latest.metadata[PENDING_ACCOUNT_METADATA_KEY] == null;
        if (!owned && !configuredOnly) return unchanged(current);
        if (aborted() || !matchesAgent(latest) ||
          (turnInProgress(latest) && (!canInterrupt || latest.activeTurn?.turnId !== originalTurn))) {
          if (owned) await handle.setMetadata(previous);
          return unchanged(current);
        }
        pending.beginManual(input.agentId);
        let reopened;
        try {
          reopened = await pending.reloadSwitch(input.agentId, writeId, () => handle.reload(), () => {
            pending.recordReload(input.agentId, current, input.accountId, writeId, input.expectedRequestId);
          });
          pending.delete(input.agentId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const latest = await refreshWrite();
          if (!ownsWrite(latest)) throw error;
          await handle.setMetadata({ ...previous, [PENDING_ACCOUNT_METADATA_KEY]: null });
          const rollback = await handle.refresh();
          const restored = rollback && matchesAgent(rollback.agent) && !turnInProgress(rollback.agent) &&
            !turnStarted() && !input.shouldAbort?.() && !pendingSwitchFromMetadata(rollback.agent.metadata) &&
            pending.effectiveAccountId(input.agentId, rollback.agent.metadata) === current &&
            await handle.reload().then(() => true, () => false);
          pending.delete(input.agentId);
          throw new Error(
            `"${accountLabel}" could not open this agent: ${reason}` +
              (restored ? ` The agent stays on "${service.labelOf(current)}".` : ""),
          );
        } finally {
          pending.endManual(input.agentId);
        }
        const opened = reopened === null ? null : reopened?.agent ?? await readSnapshot();
        if (!opened) throw new Error(`The account switch to "${accountLabel}" is unconfirmed.`);
        if (!matchesAgent(opened)) return unchanged(current);
        if (ownsWrite(opened)) {
          if (!await pending.confirmReload(paseo, input.agentId, opened.metadata)) return unchanged(current);
        } else if (isUserManual) {
          return unchanged(current);
        }
        refreshAccountQuotaInBackground(service, input.accountId);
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
  confirmInterrupt?: boolean;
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
  const candidates = (await listAllAgents(paseo))
    .filter(({ agent }) => !agent.archivedAt && isAntigravityProvider(agent.provider) &&
      pending.effectiveAccountId(agent.id, agent.metadata) === input.fromAccountId)
    .map(({ agent }) => ({
      id: agent.id, title: agent.title ?? null, running: turnInProgress(agent),
      expectedTurnId: agent.activeTurn?.turnId ?? null,
      expectedPending: pendingSwitchFromMetadata(agent.metadata),
      expectedModel: agent.model ?? null,
    }));
  let switched = 0;
  let scheduled = 0;
  let skipped = 0;
  const failed: MigrateOutcome["failed"] = [];

  for (const { id, title, running, expectedTurnId, expectedPending, expectedModel } of candidates) {
    if (running && input.mode === "idle-only") {
      skipped += 1;
      continue;
    }
    try {
      onBeforeSwitch?.(id);
      const outcome = await switchAgentAccount(paseo, service, pending, {
        agentId: id,
        accountId: input.toAccountId,
        when: input.mode === "now" ? "now" : "after-turn",
        confirmInterrupt: running && input.confirmInterrupt,
        expectedTurnId,
        expectedCurrentAccountId: input.fromAccountId,
        expectedPending,
        expectedModel,
        requireNotRunning: input.mode === "idle-only",
        manual: true,
      });
      if (outcome.result === "switched") switched += 1;
      else if (outcome.result === "scheduled") scheduled += 1;
      else skipped += 1;
    } catch (error) {
      failed.push({
        agentId: id,
        title,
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
  const ticket = pending.queued(agentId);
  pending.beginManual(agentId);
  try {
    return await pending.withAgentLock(agentId, async () => {
      const handle = paseo.agents.ref(agentId);
      const snapshot = await handle.refresh().catch(() => null);
      if (!snapshot || snapshot.agent.archivedAt || !isAntigravityProvider(snapshot.agent.provider)) {
        return { cancelled: false };
      }
      const queued = pendingSwitchFromMetadata(snapshot.agent.metadata);
      if (ticket?.requestId !== pending.queued(agentId)?.requestId ||
          (ticket?.requestId && queued && queued.requestId !== ticket.requestId) ||
          (!queued && !pending.has(agentId))) return { cancelled: false };
      await handle.setMetadata({ [PENDING_ACCOUNT_METADATA_KEY]: null });
      pending.cancel(agentId);
      return { cancelled: true };
    });
  } finally {
    pending.endManual(agentId);
  }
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
    if (pending.protectsAccount(agent, accountId)) {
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
    if (pending.protectsAccount(agent, accountId)) {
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
  cancelAgent?(agentId: string): void;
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
  /** Optional agent-create transformer merged inside the existing `agent.create.before` hook. */
  applyAgentCreate?: (
    request: PluginHookRequests["agent.create.before"],
  ) => Promise<PluginHookRequests["agent.create.before"] | undefined>;
  /** Optional session-open transformer merged inside the gated Antigravity `agent.open.before` hook. */
  applySessionOpen?: (request: PluginSessionOpenRequest) => Promise<PluginSessionOpenRequest>;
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

const NO_HEALTHY_ACCOUNT = "No healthy account is available for this agent. Retry after account availability changes.";

async function resolveInitialAccount(
  service: AccountService,
  fallback: OpenFallback | undefined,
  creating: boolean,
  model: string | null,
  explicit: string | null,
  workspaceDefault: string | null = null,
): Promise<{ accountId: string; autoCreated: boolean }> {
  const state = await service.state();
  // A per-workspace default outranks the global default for both create and mid-chat provider switches.
  const effectiveDefault = workspaceDefault ?? state.defaultAccountId;
  if (explicit === AUTO_ACCOUNT_ID || effectiveDefault === AUTO_ACCOUNT_ID) {
    let picked = fallback?.pickBest ? await fallback.pickBest(model) : state.resolvedDefaultAccountId;
    if (creating && !picked) throw new Error(NO_HEALTHY_ACCOUNT);
    if (picked && model && service.fallbackSettings().enabled && fallback?.lowQuotaTarget) {
      const preemptive = await fallback.lowQuotaTarget(picked, model);
      if (preemptive) picked = preemptive;
    }
    return { accountId: picked ?? state.resolvedDefaultAccountId ?? SYSTEM_ACCOUNT_ID, autoCreated: true };
  }
  let chosen: string = effectiveDefault;
  const fallbackSettings = service.fallbackSettings();
  if (fallbackSettings.enabled && fallback) {
    const problem = await fallback.healthOf(chosen, model);
    if (problem) {
      const better = await fallback.pickNext(chosen, new Set([chosen]), model);
      if (better) chosen = better;
      else if (creating) throw new Error(NO_HEALTHY_ACCOUNT);
    } else if (model && fallback.lowQuotaTarget) {
      const preemptive = await fallback.lowQuotaTarget(chosen, model);
      if (preemptive) chosen = preemptive;
    }
  }
  if (chosen === SYSTEM_ACCOUNT_ID) {
    return { accountId: SYSTEM_ACCOUNT_ID, autoCreated: false };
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
    if (creating) throw new Error(NO_HEALTHY_ACCOUNT);
    console.warn(
      `dsh-paseo/antigravity: default account ${chosen} cannot run; agent stays on the system sign-in`,
    );
    return { accountId: SYSTEM_ACCOUNT_ID, autoCreated: false };
  }
  return { accountId: chosen, autoCreated: false };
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
  // Also hosts the merged GenUI `applyAgentCreate` step (opt-out metadata tagging + non-DSH/non-AGY prompt injection)
  // so zero additional lifecycle hooks are registered.
  removers.push(
    server.addHook("agent.create.before", async ({ request }, ctx) => {
      observers?.onContext?.(ctx);
      const transformed = observers?.applyAgentCreate ? await observers.applyAgentCreate(request) : undefined;
      const effective = transformed ?? request;
      const mutated = transformed !== undefined;
      if (!isAntigravityProvider(effective.config.provider)) {
        return mutated ? effective : undefined;
      }
      await service.init();
      const model = effective.config.model?.trim() || null;
      const requestMetadata = effective.metadata ?? {};
      const baseMetadata = {
        ...requestMetadata,
        ...(model ? { [CREATED_MODEL_METADATA_KEY]: model } : {}),
      };
      const selected = requestMetadata[ACCOUNT_METADATA_KEY];
      const explicit = typeof selected === "string" && selected.length > 0 ? selected : null;
      const workspaceId = effective.workspaceId ?? null;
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
        return mutated || model || hasStaleDefaultSource ? { ...effective, metadata } : undefined;
      }
      if (deferWorkspaceDefault) {
        return {
          ...effective,
          metadata: { ...baseMetadata, [CREATED_DEFAULT_SOURCE_METADATA_KEY]: "global" },
        };
      }
      const workspaceDefault = serviceWorkspaceDefault(service, workspaceId);
      const resolved = await resolveInitialAccount(service, fallback, true, model, explicit, workspaceDefault);
      return {
        ...effective,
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
        if (request.purpose === "interactive" && !pending.isManual(request.agentId) && pending.hasOpenRedirect(request.agentId)) {
          fallback?.cancelAgent?.(request.agentId);
        }
        if (!isAntigravityProvider(request.provider)) {
          if (request.purpose === "interactive") pending.clearOpen(request.agentId);
          return undefined;
        }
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
        const creating = request.purpose !== "history" &&
          (request.reason === "create" || (request.reason == null && needsDefaultAssignment));
        const staged = unconfirmedSwitchFromMetadata(request.metadata);
        const reloading = staged && request.purpose === "interactive" && pending.isReloading(request.agentId, staged.writeId);
        let accountId = reloading ? staged.targetAccountId : accountIdFromMetadata(request.metadata);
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
          const resolved = await resolveInitialAccount(service, fallback, creating, model, null, workspaceDefault);
          accountId = resolved.accountId;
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
          let picked = await fallback?.pickBest?.(model);
          if (!picked && creating) throw new Error(NO_HEALTHY_ACCOUNT);
          if (picked && model && service.fallbackSettings().enabled && fallback?.lowQuotaTarget) {
            const preemptive = await fallback.lowQuotaTarget(picked, model);
            if (preemptive) picked = preemptive;
          }
          accountId = picked ?? SYSTEM_ACCOUNT_ID;
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({
              [RUNTIME_ACCOUNT_METADATA_KEY]: {
                accountId,
                forAccount: AUTO_ACCOUNT_ID,
                updatedAt: new Date().toISOString(),
              },
              ...(hasDefaultSourceMarker ? { [CREATED_DEFAULT_SOURCE_METADATA_KEY]: null } : {}),
            })
            .catch(() => undefined);
        }
        // Fallback / low-quota preemptive switch: an account known to be unable to serve or below
        // the configured low-quota threshold gives way to a healthier account, unless manual switch.
        const beforeRedirect = accountId;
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
            else if (blocksOpenWithoutHealthyAccount(request.reason, reason)) throw new Error(NO_HEALTHY_ACCOUNT);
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
        if (request.purpose !== "history" && accountId !== beforeRedirect) {
          refreshAccountQuotaInBackground(service, accountId);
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
        const env = { ...request.env, ...sessionEnv(accountId, request.env) };
        if (request.purpose === "interactive" && !reloading) {
          pending.recordOpen(request.agentId, beforeRedirect, accountId, staged?.writeId);
        }
        const nextRequest: PluginSessionOpenRequest = {
          ...request,
          ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
          env,
        };
        return observers.applySessionOpen ? await observers.applySessionOpen(nextRequest) : nextRequest;
      }),
    );
  }

  // Record account attribution right as a turn starts so span-based attribution splits accurately by timestamp.
  removers.push(
    server.addHook("agent.turn.before", async ({ agent, turnId }, ctx) => {
      observers?.onContext?.(ctx);
      pending.beginTurn(agent.id, turnId);
      if (!isAntigravityProvider(agent.provider)) {
        pending.delete(agent.id);
        pending.clearOpen(agent.id);
        return;
      }
      const at = Date.now();
      // Sample usage identity even when attribution is not registered; awaiting it before the
      // attribution callback keeps the account span in place before the turn is recorded.
      const identity = observers?.onTurnStart?.(at)?.catch(() => undefined);
      if (!observers?.onConversationAccount) return;
      const accountId = pending.effectiveAccountId(agent.id, agent.metadata);
      await service.init();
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
      const accountId = pending.effectiveAccountId(agent.id, agent.metadata);
      const runPostTurn = async () => {
        await pending.retryConfirmation(paseo, agent.id, agent.metadata).catch(report);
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
      const ticket = pending.queued(agent.id);
      if (!ticket || !isAntigravityProvider(agent.provider) || (ticket.turnId && ticket.turnId !== turnId)) return;
      const shouldAbort = () => pending.queued(agent.id) !== ticket;
      pending.beginDeferred(agent.id);
      pending.markDeferredTurn(agent.id, turnId);
      try {
        await service.init();
        if (shouldAbort()) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (shouldAbort()) return;
        await switchAgentAccount(paseo, service, pending, {
          agentId: agent.id,
          accountId: ticket.accountId,
          when: "now",
          expectedCurrentAccountId: ticket.expectedCurrentAccountId ?? pending.effectiveAccountId(agent.id, agent.metadata),
          expectedRequestId: ticket.requestId,
          expectedModel: ticket.expectedModel,
          requireNotRunning: true,
          shouldAbort,
        });
      } catch (error) {
        console.error(`dsh-paseo/antigravity: deferred switch of ${agent.id} failed`, error);
      } finally {
        pending.endDeferred(agent.id);
      }
    }),
  );

  removers.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      if (pending.hasOpenRedirect(agent.id)) fallback?.cancelAgent?.(agent.id);
      pending.clearOpen(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }, ctx) => {
      observers?.onContext?.(ctx);
      pending.delete(agent.id);
      pending.clearOpen(agent.id);
      pending.clearDeferredTurn(agent.id);
      observers?.onAgentArchived?.(agent.id);
    }),
  );

  return removers;
}
