import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { useToast, type ToastApi, type ToastOptions } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, type ComponentType } from "react";
import {
  RUNTIME_ACCOUNT_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  agentSpeedBriefsRpc,
  agentTelemetryRpc,
  cancelPendingSwitchRpc,
  getOrchestratorRpc,
  isAntigravityProvider,
  isOrchestratorModel,
  listAccountsRpc,
  pendingAccountIdFromMetadata,
  setOrchestratorRpc,
  subagentCountsRpc,
  switchAgentAccountRpc,
  watchAccountsSubscription,
  type AccountsState,
  type AccountSummary,
  type AgentSpeedBrief,
  type ModelFamily,
  type OrchestratorState,
  type StepEntry,
} from "../../shared/antigravity/contracts";
import { STEPS_SEEN_METADATA_KEY, SUBAGENTS_ARCHIVED_METADATA_KEY } from "../../shared/pill-metadata";
import { isAppActiveNow, subscribeAppActive } from "../app-active";
import { CornerRingIcon } from "../corner-ring";
import { subscribeLocale } from "../locale";
import { createSeenMetadataStore } from "../seen-metadata";
import { makeAccountPopover } from "./accountPopover";
import { displayLabel } from "./labels";
import { errorMessage, translateAntigravity } from "./messages";
import { resolvePresets, shortModelLabel } from "./orchestrator";
import {
  extractStepsFromTimelineEntries,
  stepsAllDoneSignature,
  summarizeSteps,
  type StepsPillIconState,
  type StepsStore,
} from "./stepsModel";
import {
  createSubagentsArchiveStore,
  effectiveSubagentCount,
  type RawSubagentCount,
  type SubagentsArchiveStore,
} from "./subagentsArchive";

type AgentRow = {
  id: string;
  workspaceId?: string | null;
  archivedAt?: unknown;
  metadata?: Readonly<Record<string, unknown>> | null;
  provider: string;
  model?: string | null;
  title?: string | null;
  status: string;
  activeTurn?: { turnId?: string | null } | null;
};

export interface ObservedAgent {
  id: string;
  workspace: string | null;
  account: string;
  accountUnconfirmed?: boolean;
  pendingAccount?: string | null;
  running: boolean;
  turnId?: string | null;
  model: string | null;
  title: string | null;
}

function accountUnconfirmed(metadata: AgentRow["metadata"]): boolean {
  const record = metadata?.[RUNTIME_ACCOUNT_METADATA_KEY];
  return Boolean(record && typeof record === "object" && "unconfirmed" in record && record.unconfirmed === true);
}

export interface ObserveAgentsNavigation {
  readonly consoleScreenId: string;
  readonly onOpenAntigravityTab?: () => void;
  readonly onOpenUsageConversation?: (conversationId: string) => void;
}

type OpenSubagents = (agentId: string, workspaceId: string | null | undefined, subagentId?: string) => void;
type MakeSubagentPopover = (
  agentId: string,
  workspaceId: string | null | undefined,
) => ComponentType<PluginButtonContentProps>;
type MakeStepsPopover = (
  agentId: string,
  onClosed: (steps: readonly StepEntry[] | null) => void,
  onOpen?: () => void,
) => ComponentType<PluginButtonContentProps>;

export interface ObserveAgentsSteps {
  readonly store: StepsStore;
  readonly makePopover: MakeStepsPopover;
}

type AccountPillIconState = "switching" | "healthy" | "signedOut" | "speed";
type SubagentPillIconState = "running" | "failed" | "idle";
type SubagentCount = RawSubagentCount;

/** How long the unified account pill flashes the latest generation speed after a turn settles. */
const SPEED_FLASH_DURATION_MS = 20_000;

interface AccountPillEntry {
  readonly registration: PluginButtonRegistration<PluginText>;
  iconState: AccountPillIconState;
  label: string;
  title: string;
}

export interface ActiveAccountSwitch {
  readonly fromLabel: string;
  readonly toAccountId: string;
  readonly toLabel: string;
  readonly token: number;
}

interface SubagentPillEntry {
  readonly registration: PluginButtonRegistration<PluginText>;
  iconState: SubagentPillIconState;
  label: string;
  title: string;
}

interface StepsPillEntry {
  readonly registration: PluginButtonRegistration<PluginText>;
  iconState: StepsPillIconState;
  label: string;
  title: string;
}

/**
 * Stable module-level icon components, one per pill state, matching `team-pill.tsx`
 * so `pill.update()` swaps a stable component identity and never restarts the
 * corner ring animation unnecessarily.
 */
function AccountSwitchingIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "UserRound",
    size,
    color: theme.colors.foregroundMuted,
    running: true,
    theme,
  });
}

const ACCOUNT_PILL_ICONS: Record<AccountPillIconState, PluginButton<PluginText>["icon"]> = {
  switching: AccountSwitchingIcon,
  healthy: "UserRound",
  signedOut: "UserX",
  speed: "Gauge",
};

function SubagentRunningIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "Bot",
    size,
    color: theme.colors.foregroundMuted,
    running: true,
    theme,
  });
}

function SubagentFailedIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "Bot",
    size,
    color: theme.colors.statusDanger,
    running: false,
    theme,
  });
}

function SubagentIdleIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "Bot",
    size,
    color: theme.colors.foregroundMuted,
    running: false,
    theme,
  });
}

const SUBAGENT_PILL_ICONS: Record<SubagentPillIconState, ComponentType<PluginButtonIconProps>> = {
  running: SubagentRunningIcon,
  failed: SubagentFailedIcon,
  idle: SubagentIdleIcon,
};

function StepsRunningIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "ListChecks",
    size,
    color: theme.colors.foregroundMuted,
    running: true,
    theme,
  });
}

function StepsFailedIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "ListChecks",
    size,
    color: theme.colors.statusDanger,
    running: false,
    theme,
  });
}

function StepsCompleteIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "CircleCheck",
    size,
    color: theme.colors.statusSuccess,
    running: false,
    theme,
  });
}

function StepsIdleIcon({ size, theme }: PluginButtonIconProps) {
  return createElement(CornerRingIcon, {
    name: "ListChecks",
    size,
    color: theme.colors.foregroundMuted,
    running: false,
    theme,
  });
}

const STEPS_PILL_ICONS: Record<StepsPillIconState, ComponentType<PluginButtonIconProps>> = {
  running: StepsRunningIcon,
  failed: StepsFailedIcon,
  complete: StepsCompleteIcon,
  idle: StepsIdleIcon,
};

/** An empty icon that keeps menu labels aligned with the checked one. */
const BLANK_ICON = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M0 0h24v24H0z" fill="none"/></svg>',
};

type Counts = ReadonlyMap<string, number>;
type WorkspaceSubagents = ReadonlyMap<string, number>;
type Timer = ReturnType<typeof setTimeout>;

const SUBAGENT_POLL_MS = 5000;
const IDLE_POLL_MS = 30_000;
const POLL_BATCH_SIZE = 100;
/** Debounce for status-change driven refreshes; failure backoff can push it out. */
const SOON_POLL_MS = 800;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export function observeAgents(
  client: PluginClientContext,
  openSubagents: OpenSubagents,
  makeSubagentPopover?: MakeSubagentPopover,
  navigation?: ObserveAgentsNavigation,
  steps?: ObserveAgentsSteps,
  subagentsArchive?: SubagentsArchiveStore,
) {
  const lifetime = new AbortController();
  const agents = new Map<string, ObservedAgent>();
  const accountPills = new Map<string, AccountPillEntry>();
  const subagentPills = new Map<string, SubagentPillEntry>();
  const stepsPills = new Map<string, StepsPillEntry>();
  const orchestratorPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const subagentCounts = new Map<string, SubagentCount>();
  const speedBriefs = new Map<string, AgentSpeedBrief>();
  const speedFlashUntil = new Map<string, number>();
  const speedFlashTimers = new Map<string, Timer>();
  const lastPolledAt = new Map<string, number>();

  function clearSpeedFlash(agentId: string) {
    const prev = speedFlashTimers.get(agentId);
    if (prev) clearTimeout(prev);
    speedFlashTimers.delete(agentId);
    speedFlashUntil.delete(agentId);
  }

  function armSpeedFlash(agentId: string) {
    clearSpeedFlash(agentId);
    speedFlashUntil.set(agentId, Date.now() + SPEED_FLASH_DURATION_MS);
    const timer = setTimeout(() => {
      speedFlashTimers.delete(agentId);
      speedFlashUntil.delete(agentId);
      if (lifetime.signal.aborted) return;
      const live = agents.get(agentId);
      if (live) renderAccountPill(live);
    }, SPEED_FLASH_DURATION_MS);
    speedFlashTimers.set(agentId, timer);
  }
  const archiveStore =
    subagentsArchive ??
    createSubagentsArchiveStore({
      write: (agentId, raw) =>
        client.paseo.agents.ref(agentId).setMetadata({ [SUBAGENTS_ARCHIVED_METADATA_KEY]: raw }),
      onError: (message, error) => {
        console.warn(`[dsh-paseo:antigravity] ${message}: ${error instanceof Error ? error.message : String(error)}`);
      },
    });
  const stepsSeen = createSeenMetadataStore(
    {
      write: (agentId, signature) =>
        client.paseo.agents.ref(agentId).setMetadata({ [STEPS_SEEN_METADATA_KEY]: signature }),
      onError: (message, error) => {
        console.warn(`[dsh-paseo:antigravity] ${message}: ${error instanceof Error ? error.message : String(error)}`);
      },
    },
    STEPS_SEEN_METADATA_KEY,
  );
  let orchestrator: OrchestratorState | undefined;
  // Polling timers are created/cleared by the foreground gate below.
  let orchestratorTimer: ReturnType<typeof setInterval> | null = null;
  let subagentTimer: ReturnType<typeof setTimeout> | null = null;
  let subagentTimerDueAt = 0;
  let subagentPollFailures = 0;
  let subagentRetryAfterAt = 0;
  /** Bumped on every foreground transition so stale in-flight responses drop. */
  let visibilityGeneration = 0;
  const listeners = new Set<() => void>();
  const presenters = new Map<symbol, ToastApi>();
  type PendingNotice = { message: string; options?: ToastOptions; isError?: boolean };
  let pendingNotice: PendingNotice | undefined;
  let counts: Counts | null = null;
  let memberSnapshot: readonly ObservedAgent[] = [];
  let workspaceSubagents: WorkspaceSubagents = new Map();
  let accounts: AccountsState | undefined;
  let accountSignature = "";
  let modelCatalogSignature = "";

  const openAntigravityConsole = () => {
    navigation?.onOpenAntigravityTab?.();
    client.openScreen({
      screenId: navigation?.consoleScreenId ?? "dsh-console",
      params: { tab: "antigravity" },
    });
  };

  const openUsageConversation = (conversationId: string) => {
    navigation?.onOpenUsageConversation?.(conversationId);
    client.openScreen({
      screenId: navigation?.consoleScreenId ?? "dsh-console",
      params: { tab: "usage", conversation: conversationId },
    });
  };

  // Commands have no toast API of their own; mounted plugin surfaces lend theirs.
  function notify(
    message: string,
    opts?: { toast?: ToastApi; options?: ToastOptions; isError?: boolean },
  ) {
    if (lifetime.signal.aborted) return;
    const presenter = opts?.toast ?? presenters.values().next().value;
    if (presenter) {
      if (opts?.isError) presenter.error(message);
      else presenter.show(message, opts?.options);
    } else {
      pendingNotice = { message, options: opts?.options, isError: opts?.isError };
    }
  }

  function useNotifications() {
    const toast = useToast();
    useEffect(() => {
      const key = Symbol();
      presenters.set(key, toast);
      if (pendingNotice) {
        const queued = pendingNotice;
        pendingNotice = undefined;
        notify(queued.message, { toast, options: queued.options, isError: queued.isError });
      }
      return () => {
        presenters.delete(key);
      };
    }, [toast]);
  }

  const nameOf = (label: string, kind?: AccountSummary["kind"]) =>
    displayLabel(label, (key) => translateAntigravity(key), kind);

  function emit() {
    listeners.forEach((listener) => listener());
  }

  function publishWorkspaceSubagents() {
    const next = new Map<string, number>();
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const running = subagentCounts.get(agent.id)?.running ?? 0;
      if (running > 0) next.set(agent.workspace, (next.get(agent.workspace) ?? 0) + running);
    }
    if (
      workspaceSubagents.size === next.size &&
      [...next].every(([ws, n]) => workspaceSubagents.get(ws) === n)
    ) {
      return;
    }
    workspaceSubagents = next;
    emit();
  }

  async function switchTo(
    agentId: string,
    account: AccountSummary,
    when: "now" | "after-turn",
    toast?: ToastApi,
    turnId?: string | null,
  ) {
    const trackedBefore = agents.get(agentId);
    const targetLabel = nameOf(account.label, account.kind);
    const alreadyCurrent = Boolean(
      trackedBefore && !trackedBefore.accountUnconfirmed && trackedBefore.account === account.id,
    );
    const expectImmediateSwitch = !alreadyCurrent && (when === "now" || !(trackedBefore?.running ?? false));
    let switchToken: number | null = null;
    if (expectImmediateSwitch) {
      const existingSwitch = switchingTargets.get(agentId);
      const currentAccount = trackedBefore
        ? (accounts?.accounts ?? []).find((entry) => entry.id === trackedBefore.account)
        : undefined;
      const fromLabel =
        existingSwitch?.fromLabel ??
        (trackedBefore
          ? currentAccount
            ? nameOf(currentAccount.label, currentAccount.kind)
            : trackedBefore.account
          : "");
      switchToken = ++switchSeq;
      switchingTargets.set(agentId, {
        fromLabel,
        toAccountId: account.id,
        toLabel: targetLabel,
        token: switchToken,
      });
      if (trackedBefore) renderAccountPill(trackedBefore);
      emit();
      if (typeof client.addChatFooterItem !== "function") {
        notify(translateAntigravity("switchingNow", { label: targetLabel }), {
          toast,
          options: { durationMs: 10_000 },
        });
      }
    }
    const clearSwitching = () => {
      if (switchToken !== null && switchingTargets.get(agentId)?.token === switchToken) {
        switchingTargets.delete(agentId);
      }
    };
    try {
      const result = await client.rpc(switchAgentAccountRpc, {
        agentId, accountId: account.id, when,
        ...(when === "now" ? { confirmInterrupt: true, expectedTurnId: turnId ?? null } : {}),
      });
      clearSwitching();
      if (result.result === "busy") {
        const tracked = agents.get(agentId);
        if (tracked) renderAccountPill(tracked);
        notify(translateAntigravity("busy"), { toast, isError: true });
        return;
      }
      if (result.result === "scheduled") scheduledSwitches.set(agentId, account.id);
      else scheduledSwitches.delete(agentId);
      const tracked = agents.get(agentId);
      if (tracked) renderAccountPill(tracked);
      notify(translateAntigravity(result.result, { label: nameOf(result.accountLabel, account.kind) }), {
        toast,
        options: { variant: "success" },
      });
    } catch (error) {
      clearSwitching();
      const tracked = agents.get(agentId);
      if (tracked) renderAccountPill(tracked);
      notify(errorMessage(error), { toast, isError: true });
    } finally {
      if (switchToken !== null && switchingTargets.get(agentId)?.token === switchToken) {
        switchingTargets.delete(agentId);
        const tracked = agents.get(agentId);
        if (tracked) renderAccountPill(tracked);
      }
      if (switchToken !== null) emit();
    }
  }

  async function cancelScheduledSwitch(agentId: string, toast?: ToastApi) {
    try {
      const result = await client.rpc(cancelPendingSwitchRpc, { agentId });
      scheduledSwitches.delete(agentId);
      const tracked = agents.get(agentId);
      if (tracked) {
        tracked.pendingAccount = null;
        renderAccountPill(tracked);
      }
      if (result.cancelled) {
        notify(translateAntigravity("pendingSwitchCancelled"), { toast, options: { variant: "success" } });
      }
      emit();
    } catch (error) {
      notify(errorMessage(error), { toast, isError: true });
    }
  }

  const scheduledSwitches = new Map<string, string>();
  const switchingTargets = new Map<string, ActiveAccountSwitch>();
  let switchSeq = 0;
  const seenRecoveries = new Set<string>();
  const lastRecoveryToastByAccount = new Map<string, number>();
  let seededRecoveries = false;

  // ---- Account pill -------------------------------------------------------------------------

  function renderAccountPill(agent: ObservedAgent) {
    if (!agent.workspace) return;
    const list = accounts?.accounts ?? [];
    const current = list.find((account) => account.id === agent.account);
    const healthy = !current || (current.usable && current.status !== "signed-out");
    const switching = switchingTargets.get(agent.id);
    const scheduledTarget = agent.pendingAccount ?? scheduledSwitches.get(agent.id) ?? null;
    const scheduledAccount = scheduledTarget ? list.find((account) => account.id === scheduledTarget) : undefined;
    const accountLabel = current ? nameOf(current.label, current.kind) : agent.account;
    const baseLabel = agent.accountUnconfirmed ? `${accountLabel} ?` : accountLabel;
    const speedBrief = speedBriefs.get(agent.id);
    const showPostTurnSpeed = Boolean(
      !switching &&
        healthy &&
        !agent.accountUnconfirmed &&
        !(scheduledTarget && scheduledTarget !== agent.account) &&
        !agent.running &&
        (speedFlashUntil.get(agent.id) ?? 0) > Date.now() &&
        speedBrief &&
        speedBrief.tps !== null,
    );
    const iconState: AccountPillIconState = switching
      ? "switching"
      : !healthy
        ? "signedOut"
        : showPostTurnSpeed
          ? "speed"
          : "healthy";
    const title = switching
      ? translateAntigravity("switchingNow", { label: switching.toLabel })
      : !healthy
        ? translateAntigravity("pillSignedOut")
        : showPostTurnSpeed
          ? translateAntigravity("speed.pillTitle")
          : translateAntigravity("pill");
    const label = switching
      ? switching.fromLabel && switching.fromLabel !== switching.toLabel
        ? `${switching.fromLabel} → ${switching.toLabel}`
        : switching.toLabel
      : scheduledTarget && scheduledTarget !== agent.account
        ? `${baseLabel} → ${scheduledAccount ? nameOf(scheduledAccount.label, scheduledAccount.kind) : scheduledTarget}`
        : showPostTurnSpeed && speedBrief && speedBrief.tps !== null
          ? `${Math.round(speedBrief.tps)} tok/s`
          : baseLabel;
    const entry = accountPills.get(agent.id);
    if (entry) {
      if (entry.iconState === iconState && entry.title === title && entry.label === label) {
        return;
      }
      const patch: Partial<PluginButton<PluginText>> = { title, label };
      if (entry.iconState !== iconState) patch.icon = ACCOUNT_PILL_ICONS[iconState];
      entry.registration.update(patch);
      entry.iconState = iconState;
      entry.title = title;
      entry.label = label;
      return;
    }
    const agentId = agent.id;
    const registration = client.addComposerPill({
      id: "account",
      agentId,
      workspaceId: agent.workspace,
      button: {
        icon: ACCOUNT_PILL_ICONS[iconState],
        title,
        label,
        behavior: {
          kind: "popover",
          Content: makeAccountPopover({
            agentId,
            read: () => {
              const live = agents.get(agentId);
              return {
                accounts: accounts?.accounts ?? [],
                currentAccountId: (live ?? agent).accountUnconfirmed ? "" : (live ?? agent).account,
                pendingAccountId: live?.pendingAccount ?? scheduledSwitches.get(agentId) ?? null,
                running: live?.running ?? false,
                turnId: live?.turnId,
              };
            },
            subscribe: (listener) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
            onSwitch: (targetAccount, when, toast, turnId) => {
              void switchTo(agentId, targetAccount, when, toast, turnId);
            },
            onCancelPending: (toast) => {
              void cancelScheduledSwitch(agentId, toast);
            },
            onManage: openAntigravityConsole,
            onOpen: () => {
              void readAccounts();
            },
            speed: {
              agentId,
              readBrief: () => speedBriefs.get(agentId) ?? null,
              fetchTelemetry: () => client.rpc(agentTelemetryRpc, { agentId }),
              onOpenBill: openUsageConversation,
            },
          }),
        },
      },
    });
    accountPills.set(agent.id, { registration, iconState, title, label });
  }

  // ---- Subagent pill ------------------------------------------------------------------------

  function renderSubagentPill(agent: ObservedAgent) {
    const count = effectiveSubagentCount(subagentCounts.get(agent.id), archiveStore.get(agent.id));
    if (!agent.workspace || !count.total) {
      subagentPills.get(agent.id)?.registration.remove();
      subagentPills.delete(agent.id);
      return;
    }
    const iconState: SubagentPillIconState =
      count.running > 0 ? "running" : count.failed > 0 ? "failed" : "idle";
    const label = translateAntigravity("subagents.pill");
    const title = label;
    const entry = subagentPills.get(agent.id);
    if (entry) {
      if (entry.iconState === iconState && entry.label === label && entry.title === title) {
        return;
      }
      entry.registration.update({
        icon: SUBAGENT_PILL_ICONS[iconState],
        label,
        title,
      });
      entry.iconState = iconState;
      entry.label = label;
      entry.title = title;
      return;
    }
    const workspace = agent.workspace;
    const registration = client.addComposerPill({
      id: "subagents",
      agentId: agent.id,
      workspaceId: workspace,
      button: {
        icon: SUBAGENT_PILL_ICONS[iconState],
        title,
        label,
        behavior: makeSubagentPopover
          ? { kind: "popover", Content: makeSubagentPopover(agent.id, workspace) }
          : { kind: "action", onPress: () => openSubagents(agent.id, workspace) },
      },
    });
    subagentPills.set(agent.id, { registration, iconState, label, title });
  }

  // ---- Tasks (`update_steps`) pill ----------------------------------------------------------

  const syncingSteps = new Set<string>();
  async function syncStepsFromTimeline(agentId: string) {
    if (!steps || lifetime.signal.aborted || syncingSteps.has(agentId)) return;
    const agentsApi = client.paseo?.agents;
    if (!agentsApi || typeof agentsApi.ref !== "function") return;
    syncingSteps.add(agentId);
    try {
      const result = await agentsApi.ref(agentId).timeline.refetch({ direction: "tail", limit: 80 });
      if (lifetime.signal.aborted || !Array.isArray(result?.entries)) return;
      const found = extractStepsFromTimelineEntries(result.entries);
      for (const entry of found) {
        steps.store.observe(agentId, entry.callId, entry.steps, entry.timestampMs, entry.seq);
      }
    } catch {
      /* timeline refetch can fail while reconnecting or on older hosts; mounted rows still feed the store */
    } finally {
      syncingSteps.delete(agentId);
    }
  }

  function renderStepsPill(agent: ObservedAgent) {
    if (!steps || !agent.workspace) {
      stepsPills.get(agent.id)?.registration.remove();
      stepsPills.delete(agent.id);
      return;
    }
    const snapshot = steps.store.getLatest(agent.id);
    if (!snapshot || snapshot.steps.length === 0) {
      stepsPills.get(agent.id)?.registration.remove();
      stepsPills.delete(agent.id);
      return;
    }
    const summary = summarizeSteps(snapshot.steps);
    const doneSig = stepsAllDoneSignature(snapshot.steps);
    if (doneSig !== undefined && stepsSeen.get(agent.id) === doneSig) {
      stepsPills.get(agent.id)?.registration.remove();
      stepsPills.delete(agent.id);
      return;
    }
    const iconState = summary.pillState;
    const title = translateAntigravity("tasks.title");
    const label =
      summary.failed > 0
        ? translateAntigravity("tasks.pillFailed", {
            done: summary.done,
            total: summary.total,
            failed: summary.failed,
          })
        : translateAntigravity("tasks.pillProgress", {
            done: summary.done,
            total: summary.total,
          });
    const entry = stepsPills.get(agent.id);
    if (entry) {
      if (entry.iconState === iconState && entry.label === label && entry.title === title) {
        return;
      }
      const patch: Partial<PluginButton<PluginText>> = { label, title };
      if (entry.iconState !== iconState) patch.icon = STEPS_PILL_ICONS[iconState];
      entry.registration.update(patch);
      entry.iconState = iconState;
      entry.label = label;
      entry.title = title;
      return;
    }
    const registration = client.addComposerPill({
      id: "tasks",
      agentId: agent.id,
      workspaceId: agent.workspace,
      button: {
        icon: STEPS_PILL_ICONS[iconState],
        title,
        label,
        behavior: {
          kind: "popover",
          Content: steps.makePopover(
            agent.id,
            (closedSteps) => {
              if (stepsPills.get(agent.id)?.registration !== registration) return;
              if (!closedSteps) return;
              const closedSig = stepsAllDoneSignature(closedSteps);
              if (closedSig === undefined) return;
              stepsSeen.remember(agent.id, closedSig);
              const latestAgent = agents.get(agent.id);
              if (latestAgent) renderStepsPill(latestAgent);
            },
            () => {
              void syncStepsFromTimeline(agent.id);
            },
          ),
        },
      },
    });
    stepsPills.set(agent.id, { registration, iconState, label, title });
  }

  const unsubscribeSteps = steps?.store.subscribe((agentId) => {
    if (lifetime.signal.aborted) return;
    const agent = agents.get(agentId);
    if (agent) renderStepsPill(agent);
  });

  // ---- Orchestrator pill --------------------------------------------------------------------

  function accountCatalogKnown(accountId: string, state: OrchestratorState): boolean {
    if (state.accountVariants?.[accountId]) return true;
    if (
      state.planners.some((family) => family.accounts.includes(accountId)) ||
      state.executors.some((family) => family.accounts.includes(accountId))
    ) {
      return true;
    }
    const summary = accounts?.accounts.find((entry) => entry.id === accountId);
    return Boolean(summary && summary.supportedModels !== null);
  }

  function effectiveOrchestrator(agent: ObservedAgent, state: OrchestratorState) {
    const override = agent.account !== SYSTEM_ACCOUNT_ID ? state.overrides[agent.account] : undefined;
    const savedPlanner: string | null =
      override && override.planner !== undefined ? override.planner : state.planner;
    const savedExecutor: string | null =
      override && override.executor !== undefined ? override.executor : state.executor;
    const catalogKnown = accountCatalogKnown(agent.account, state);
    const exactVariants = state.accountVariants?.[agent.account];
    const supportsLabel = (label: string | null, families: readonly ModelFamily[]) => {
      if (!label) return false;
      if (!catalogKnown) return true;
      if (exactVariants) return exactVariants.includes(label);
      const family = families.find((entry) => entry.variants.some((variant) => variant.label === label));
      return Boolean(family?.accounts.includes(agent.account));
    };
    return {
      isOverride: Boolean(override),
      catalogKnown,
      exactVariants,
      savedPlanner,
      savedExecutor,
      effectivePlanner: supportsLabel(savedPlanner, state.planners) ? savedPlanner : null,
      effectiveExecutor: supportsLabel(savedExecutor, state.executors) ? savedExecutor : null,
    };
  }

  async function chooseOrchestrator(
    agent: ObservedAgent,
    patch: { planner?: string | null; executor?: string | null; accountId?: string; inheritGlobal?: boolean },
  ) {
    try {
      const { state, applied } = await client.rpc(setOrchestratorRpc, { ...patch, applyTo: agent.id });
      orchestrator = state;
      agents.forEach(renderOrchestratorPill);
      notify(translateAntigravity(`orchestrator.applied.${applied}`));
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  function roleMenu(
    agent: ObservedAgent,
    role: "planner" | "executor",
    families: readonly ModelFamily[],
    saved: string | null,
    catalogKnown: boolean,
    exactVariants: readonly string[] | undefined,
    overrideAccountId?: string,
  ): PluginButtonMenuEntry<PluginText>[] {
    const scope = overrideAccountId ? { accountId: overrideAccountId } : {};
    const entries: PluginButtonMenuEntry<PluginText>[] = families.map((family) => {
      const choose = (label: string) => ({
        kind: "action" as const,
        onPress: () => chooseOrchestrator(agent, { ...scope, [role]: label }),
      });
      const chosen = family.variants.some((variant) => variant.label === saved);
      const allowedVariants = exactVariants
        ? family.variants.filter((variant) => exactVariants.includes(variant.label))
        : family.variants;
      const missing = catalogKnown && (!family.accounts.includes(agent.account) || allowedVariants.length === 0);
      if (family.variants.length === 1) {
        const only = family.variants[0]!;
        return {
          kind: "item",
          id: family.id,
          title: only.label,
          icon: chosen ? "Check" : BLANK_ICON,
          disabled: missing,
          behavior: choose(only.label),
        };
      }
      return {
        kind: "item",
        id: family.id,
        title: family.label,
        icon: chosen ? "Check" : BLANK_ICON,
        disabled: missing,
        behavior: {
          kind: "menu",
          items: (allowedVariants.length ? allowedVariants : family.variants).map((variant) => ({
            kind: "item" as const,
            id: variant.id,
            title: variant.effort || variant.label,
            icon: variant.label === saved ? "Check" : BLANK_ICON,
            disabled: Boolean(exactVariants && !exactVariants.includes(variant.label)),
            behavior: choose(variant.label),
          })),
        },
      };
    });
    entries.push({ kind: "separator", id: `${role}-separator` });
    entries.push({
      kind: "item",
      id: `${role}-default`,
      title: translateAntigravity("orchestrator.default"),
      icon: saved ? BLANK_ICON : "Check",
      behavior: { kind: "action", onPress: () => chooseOrchestrator(agent, { ...scope, [role]: null }) },
    });
    return entries;
  }

  function renderOrchestratorPill(agent: ObservedAgent) {
    if (!agent.workspace || !isOrchestratorModel(agent.model) || !orchestrator) {
      orchestratorPills.get(agent.id)?.remove();
      orchestratorPills.delete(agent.id);
      return;
    }
    const state = orchestrator;
    const { isOverride, catalogKnown, exactVariants, savedPlanner, savedExecutor, effectivePlanner, effectiveExecutor } =
      effectiveOrchestrator(agent, state);
    const overrideAccountId = isOverride ? agent.account : undefined;
    let label: PluginText;
    if (effectivePlanner && effectiveExecutor) {
      label = `${shortModelLabel(effectivePlanner)} / ${shortModelLabel(effectiveExecutor)}`;
    } else if (effectivePlanner) {
      label = shortModelLabel(effectivePlanner);
    } else if (effectiveExecutor) {
      label = `${translateAntigravity("orchestrator.pillDefault")} / ${shortModelLabel(effectiveExecutor)}`;
    } else {
      label = translateAntigravity("orchestrator.pillDefault");
    }

    const menuItems: PluginButtonMenuEntry<PluginText>[] = [
      {
        kind: "item",
        id: "planner",
        title: translateAntigravity("orchestrator.planner"),
        icon: "Sparkles",
        behavior: {
          kind: "menu",
          items: roleMenu(agent, "planner", state.planners, savedPlanner, catalogKnown, exactVariants, overrideAccountId),
        },
      },
      {
        kind: "item",
        id: "executor",
        title: translateAntigravity("orchestrator.executor"),
        icon: "Cpu",
        behavior: {
          kind: "menu",
          items: roleMenu(agent, "executor", state.executors, savedExecutor, catalogKnown, exactVariants, overrideAccountId),
        },
      },
      { kind: "separator", id: "separator" },
      {
        kind: "item",
        id: "manage",
        title: translateAntigravity("orchestrator.manage"),
        icon: "Settings2",
        behavior: { kind: "action", onPress: openAntigravityConsole },
      },
    ];

    const button: PluginButton<PluginText> = {
      icon: "Workflow",
      title: isOverride ? translateAntigravity("orchestrator.pillOverride") : translateAntigravity("orchestrator.pillTitle"),
      label,
      behavior: { kind: "menu", items: menuItems },
    };
    const pill = orchestratorPills.get(agent.id);
    if (pill) pill.update(button);
    else {
      orchestratorPills.set(
        agent.id,
        client.addComposerPill({ id: "orchestrator", agentId: agent.id, workspaceId: agent.workspace, button }),
      );
    }
  }

  async function readOrchestrator(refresh = false, background = false) {
    const generation = visibilityGeneration;
    try {
      const next = await client.rpc(getOrchestratorRpc, { refresh, background });
      // A response that started before the app went to the background must not
      // overwrite state when it lands after the resume refresh.
      if (generation !== visibilityGeneration || lifetime.signal.aborted) return;
      orchestrator = next;
      agents.forEach(renderOrchestratorPill);
    } catch (error) {
      if (!lifetime.signal.aborted) console.warn("[dsh-paseo:antigravity] orchestrator settings unavailable", error);
    }
  }
  void readOrchestrator(false, true);
  const startOrchestratorTimer = () => {
    if (orchestratorTimer !== null) return;
    orchestratorTimer = setInterval(() => void readOrchestrator(false, true), 10 * 60_000);
  };
  // A cold start while already backgrounded must not arm the 10-minute poll
  // until the foreground gate below starts the timers.
  if (isAppActiveNow()) startOrchestratorTimer();

  function computeNextSubagentPollDelayMs(now: number): number | null {
    let minDelay: number | null = null;
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const prev = lastPolledAt.get(agent.id) ?? 0;
      const hasRunningSubagents = (subagentCounts.get(agent.id)?.running ?? 0) > 0;
      const interval = agent.running || hasRunningSubagents ? SUBAGENT_POLL_MS : IDLE_POLL_MS;
      const delay = prev === 0 ? SUBAGENT_POLL_MS : Math.max(500, prev + interval - now);
      if (minDelay === null || delay < minDelay) minDelay = delay;
    }
    if (minDelay === null) return null;
    if (subagentRetryAfterAt > now) {
      return Math.max(minDelay, subagentRetryAfterAt - now);
    }
    return minDelay;
  }

  const clearSubagentTimer = () => {
    if (subagentTimer !== null) {
      clearTimeout(subagentTimer);
      subagentTimer = null;
    }
    subagentTimerDueAt = 0;
  };

  const scheduleSubagentPoll = (onlyIfEarlier = false) => {
    if (lifetime.signal.aborted || !isAppActiveNow()) {
      clearSubagentTimer();
      return;
    }
    const now = Date.now();
    const delay = computeNextSubagentPollDelayMs(now);
    if (delay === null) {
      clearSubagentTimer();
      return;
    }
    const nextDueAt = now + delay;
    if (onlyIfEarlier && subagentTimer !== null && subagentTimerDueAt > now && subagentTimerDueAt <= nextDueAt) {
      return;
    }
    clearSubagentTimer();
    subagentTimerDueAt = nextDueAt;
    subagentTimer = setTimeout(() => {
      subagentTimer = null;
      subagentTimerDueAt = 0;
      void pollSubagents();
    }, delay);
  };

  let polling = false;
  /**
   * A forced refresh (manual button, foreground resume) requested while a poll
   * is in flight. OR-merged so a burst of requests runs exactly one more poll
   * after the in-flight one settles instead of being dropped or fanned out.
   */
  let pendingForceAll = false;
  async function pollSubagents(forceAll = false) {
    // Nothing to refresh for while the app is away; the resume path calls this
    // again as soon as it is active.
    if (!isAppActiveNow()) return;
    if (polling || lifetime.signal.aborted) {
      if (forceAll) pendingForceAll = true;
      return;
    }
    const generation = visibilityGeneration;
    const now = Date.now();
    const due: string[] = [];
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const prev = lastPolledAt.get(agent.id) ?? 0;
      if (forceAll) {
        due.push(agent.id);
        continue;
      }
      // Automatic polling is due-time driven per agent: a status-change burst
      // must not drag every running agent into every poll.
      const hasRunningSubagents = (subagentCounts.get(agent.id)?.running ?? 0) > 0;
      const interval = agent.running || hasRunningSubagents ? SUBAGENT_POLL_MS : IDLE_POLL_MS;
      if (prev === 0 || now - prev >= interval) due.push(agent.id);
    }
    if (due.length === 0) {
      scheduleSubagentPoll();
      return;
    }
    polling = true;
    try {
      for (const batch of chunk(due, POLL_BATCH_SIZE)) {
        if (lifetime.signal.aborted) break;
        const [subagentRes, briefsRes] = await Promise.all([
          client.rpc(subagentCountsRpc, { agentIds: batch }),
          client.rpc(agentSpeedBriefsRpc, { agentIds: batch }).catch(() => null),
        ]);
        // A response started before the last background/foreground transition
        // is stale: drop it without touching state, backoff, or scheduling.
        if (generation !== visibilityGeneration || lifetime.signal.aborted) return;
        const briefs =
          briefsRes && typeof briefsRes === "object" && "briefs" in briefsRes && briefsRes.briefs
            ? briefsRes.briefs
            : null;
        for (const id of batch) {
          lastPolledAt.set(id, Date.now());
          const found = subagentRes.counts[id];
          if (found) {
            subagentCounts.set(id, {
              total: found.total,
              running: found.running,
              failed: (found as { failed?: number }).failed ?? 0,
              settledIds: found.settledIds,
              failedIds: found.failedIds,
            });
          } else {
            subagentCounts.delete(id);
          }
          if (briefs !== null) {
            const prevBrief = speedBriefs.get(id);
            const brief = briefs[id];
            if (brief) {
              speedBriefs.set(id, brief);
              // If a fresh turn sample just landed during the post-turn flash window, reset the 20s timer.
              if ((speedFlashUntil.get(id) ?? 0) > Date.now() && (!prevBrief || brief.at !== prevBrief.at)) {
                armSpeedFlash(id);
              }
            } else {
              speedBriefs.delete(id);
            }
          }
          const agent = agents.get(id);
          if (agent) {
            renderSubagentPill(agent);
            if (briefs !== null) renderAccountPill(agent);
          }
        }
      }
      subagentPollFailures = 0;
      subagentRetryAfterAt = 0;
      publishWorkspaceSubagents();
    } catch (error) {
      // Stale failures must not poison the new generation's backoff window.
      if (generation !== visibilityGeneration || lifetime.signal.aborted) return;
      subagentPollFailures = Math.min(subagentPollFailures + 1, 4);
      const backoffMs = Math.min(IDLE_POLL_MS, SUBAGENT_POLL_MS * 2 ** (subagentPollFailures - 1));
      subagentRetryAfterAt = Date.now() + backoffMs;
      if (!lifetime.signal.aborted) console.warn("[dsh-paseo:antigravity] subagent count refresh failed", error);
    } finally {
      polling = false;
      if (pendingForceAll) {
        pendingForceAll = false;
        void pollSubagents(true);
      } else if (generation === visibilityGeneration && !lifetime.signal.aborted) {
        scheduleSubagentPoll();
      }
    }
  }

  let soon: Timer | undefined;
  function pollSoon(forceAll = false) {
    clearTimeout(soon);
    const backoffMs = Math.max(0, subagentRetryAfterAt - Date.now());
    soon = setTimeout(() => {
      soon = undefined;
      if (!isAppActiveNow()) return;
      // The backoff may have been extended after this timer was armed (another
      // failure); re-arm instead of bypassing the fresher window.
      if (!forceAll && subagentRetryAfterAt > Date.now()) {
        pollSoon(forceAll);
        return;
      }
      // A non-forced refresh requested during an in-flight poll waits for it to
      // settle instead of racing a second sweep against the same agents.
      if (!forceAll && polling) {
        pollSoon(forceAll);
        return;
      }
      void pollSubagents(forceAll);
    }, Math.max(SOON_POLL_MS, backoffMs));
  }
  const startSubagentTimer = () => {
    scheduleSubagentPoll();
  };
  if (isAppActiveNow()) startSubagentTimer();

  // Foreground gating for every background poll: the app being away is when the
  // phone should not be woken by this plugin at all. Coming back refreshes once
  // immediately, and the generation counter drops responses that were started
  // before backgrounding.
  const stopVisibilityTimers = () => {
    if (orchestratorTimer !== null) {
      clearInterval(orchestratorTimer);
      orchestratorTimer = null;
    }
    clearSubagentTimer();
    if (soon !== undefined) {
      clearTimeout(soon);
      soon = undefined;
    }
  };
  const startVisibilityTimers = () => {
    startOrchestratorTimer();
    startSubagentTimer();
  };
  const unsubscribeAppActive = subscribeAppActive((active) => {
    if (lifetime.signal.aborted) return;
    visibilityGeneration += 1;
    if (!active) {
      stopVisibilityTimers();
      return;
    }
    startVisibilityTimers();
    // Refresh once on resume: counts, accounts, and orchestrator settings may be stale.
    // `pollSubagents` merges a forced request into `pendingForceAll` when a
    // pre-background poll is still in flight, so the refresh is never dropped.
    void readAccounts();
    void pollSubagents(true);
    void readOrchestrator(false, true);
  });

  // ---- Accounts -----------------------------------------------------------------------------

  function applyAccounts(next: AccountsState) {
    if (lifetime.signal.aborted || (accounts && accounts.revision > next.revision)) return;
    accounts = next;
    for (const [agentId, targetId] of scheduledSwitches) {
      const target = next.accounts.find((entry) => entry.id === targetId);
      if (!target || !target.usable || target.status === "signed-out") scheduledSwitches.delete(agentId);
    }
    const recoveries = next.recentRecoveries ?? [];
    if (!seededRecoveries) {
      seededRecoveries = true;
      for (const item of recoveries) seenRecoveries.add(`${item.accountId}:${item.pool}:${item.recoveredAt}`);
    } else {
      for (const item of recoveries) {
        const recKey = `${item.accountId}:${item.pool}:${item.recoveredAt}`;
        if (seenRecoveries.has(recKey)) continue;
        seenRecoveries.add(recKey);
        const nowMs = Date.now();
        const dedupeKey = `${item.accountId}:${item.pool === "argon" ? "gemini" : item.pool}`;
        const prevToast = lastRecoveryToastByAccount.get(dedupeKey) ?? 0;
        if (nowMs - prevToast < 60_000) continue;
        lastRecoveryToastByAccount.set(dedupeKey, nowMs);
        const account = next.accounts.find((entry) => entry.id === item.accountId);
        notify(
          translateAntigravity("quotaRecovered", {
            label: nameOf(item.label, account?.kind),
            pool: translateAntigravity(`cooldownPool.${item.pool}`),
          }),
          { options: { variant: "success" } },
        );
      }
    }
    agents.forEach(renderAccountPill);
    agents.forEach(renderOrchestratorPill);
    emit();
    // Refresh Orchestrator model lists whenever account membership, sign-in state, or overrides change.
    const nextSignature = next.accounts
      .map((a) => `${a.id}:${a.status}:${a.email ?? ""}:${JSON.stringify(a.orchestratorOverride)}`)
      .join("|");
    const nextModelCatalogSig = next.accounts
      .map((a) => `${a.id}:${a.supportedModels ? a.supportedModels.length : "null"}`)
      .join("|");
    if (accountSignature && nextSignature !== accountSignature) {
      void readOrchestrator(true, true);
    } else if (modelCatalogSignature && nextModelCatalogSig !== modelCatalogSignature) {
      void readOrchestrator(false, true);
    }
    accountSignature = nextSignature;
    modelCatalogSignature = nextModelCatalogSig;
  }

  let retry: Timer | undefined;
  async function readAccounts() {
    try {
      applyAccounts(await client.rpc(listAccountsRpc, {}));
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn("[dsh-paseo:antigravity] account list unavailable", error);
      clearTimeout(retry);
      retry = setTimeout(readAccounts, 5000);
    }
  }

  const watch = client.subscribe(
    watchAccountsSubscription,
    {},
    ({ revision }) => {
      if (revision > (accounts?.revision ?? -1)) void readAccounts();
    },
    { signal: lifetime.signal },
  );
  void watch.ready.catch((error: unknown) => {
    if (!lifetime.signal.aborted) console.warn("[dsh-paseo:antigravity] account watch unavailable", error);
  });
  void readAccounts();

  // ---- Agents -------------------------------------------------------------------------------

  function publishAgents() {
    const nextCounts = new Map<string, number>();
    const nextMembers: ObservedAgent[] = [];
    for (const member of agents.values()) {
      nextMembers.push(member);
      nextCounts.set(member.account, (nextCounts.get(member.account) ?? 0) + 1);
    }
    const sameCounts =
      counts !== null &&
      counts.size === nextCounts.size &&
      [...nextCounts].every(([accountId, count]) => counts!.get(accountId) === count);
    if (!sameCounts) counts = nextCounts;
    memberSnapshot = nextMembers;
    publishWorkspaceSubagents();
    emit();
  }

  function remove(id: string) {
    accountPills.get(id)?.registration.remove();
    accountPills.delete(id);
    subagentPills.get(id)?.registration.remove();
    subagentPills.delete(id);
    stepsPills.get(id)?.registration.remove();
    stepsPills.delete(id);
    orchestratorPills.get(id)?.remove();
    orchestratorPills.delete(id);
    subagentCounts.delete(id);
    speedBriefs.delete(id);
    clearSpeedFlash(id);
    scheduledSwitches.delete(id);
    switchingTargets.delete(id);
    lastPolledAt.delete(id);
    steps?.store.deleteAgent(id);
    archiveStore.deleteAgent(id);
    agents.delete(id);
  }

  function upsert(row: AgentRow) {
    if (row.archivedAt || !isAntigravityProvider(row.provider)) return remove(row.id);
    const seenChanged = stepsSeen.observe({ id: row.id, metadata: row.metadata ?? undefined });
    const archiveChanged = archiveStore.observe(row.id, row.metadata);
    const member: ObservedAgent = {
      id: row.id,
      workspace: row.workspaceId ?? null,
      account: accountIdFromMetadata(row.metadata),
      accountUnconfirmed: accountUnconfirmed(row.metadata),
      pendingAccount: pendingAccountIdFromMetadata(row.metadata),
      running: Boolean(row.activeTurn) || row.status === "running" || row.status === "initializing",
      turnId: row.activeTurn?.turnId ?? null,
      model: row.model ?? null,
      title: row.title ?? null,
    };
    if (!member.pendingAccount || member.pendingAccount === member.account) {
      scheduledSwitches.delete(row.id);
    }
    const old = agents.get(row.id);
    // A status change usually means a turn started or ended: subagent counts and task checklists may change then.
    if (!old || old.running !== member.running) {
      if (old?.running && !member.running) {
        armSpeedFlash(row.id);
      } else if (member.running) {
        clearSpeedFlash(row.id);
      }
      lastPolledAt.delete(row.id);
      pollSoon();
      void syncStepsFromTimeline(row.id);
    }
    if (
      old &&
      old.workspace === member.workspace &&
      old.account === member.account &&
      old.accountUnconfirmed === member.accountUnconfirmed &&
      old.pendingAccount === member.pendingAccount &&
      old.running === member.running &&
      old.turnId === member.turnId &&
      old.model === member.model &&
      old.title === member.title
    ) {
      if (seenChanged) renderStepsPill(member);
      if (archiveChanged) renderSubagentPill(member);
      return;
    }
    if (old && old.workspace !== member.workspace) remove(row.id);
    agents.set(row.id, member);
    renderAccountPill(member);
    renderSubagentPill(member);
    renderStepsPill(member);
    renderOrchestratorPill(member);
  }

  let reconnect: Timer | undefined;
  async function observe() {
    try {
      const { subscription } = await client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal });
      if (lifetime.signal.aborted) return;
      subscription.subscribe({
        snapshot({ entries }) {
          if (lifetime.signal.aborted) return;
          const ids = new Set(entries.map(({ agent }) => agent.id));
          for (const id of agents.keys()) if (!ids.has(id)) remove(id);
          entries.forEach(({ agent }) => upsert(agent));
          publishAgents();
          scheduleSubagentPoll(true);
        },
        update(message) {
          if (lifetime.signal.aborted || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") remove(update.agentId);
          else upsert(update.agent);
          publishAgents();
          scheduleSubagentPoll(true);
        },
      });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn("[dsh-paseo:antigravity] agent observation unavailable", error);
      reconnect = setTimeout(observe, 5000);
    }
  }
  void observe();

  // ---- /account & /orchestrator -------------------------------------------------------------

  const registerSlashAccount = () =>
    client.addSlashCommand({
      name: "account",
      context: "agent",
      description: translateAntigravity("slash"),
      argumentHint: translateAntigravity("hint"),
      async onSubmit({ agent, args }) {
        if (!isAntigravityProvider(agent.provider)) return notify(translateAntigravity("only"));
        try {
          const state = await client.rpc(listAccountsRpc, {});
          applyAccounts(state);
          const list = state.accounts;
          const current = accountIdFromMetadata(agent.metadata);
          const input = args.trim().toLowerCase();
          if (!input) {
            const curAccount = list.find((account) => account.id === current);
            return notify(
              translateAntigravity("choices", {
                label: accountUnconfirmed(agent.metadata) ? translateAntigravity("status.unknown") :
                  curAccount ? nameOf(curAccount.label, curAccount.kind) : current,
                list: list.map((account, index) => `${index + 1}. ${nameOf(account.label, account.kind)}`).join("\n"),
              }),
            );
          }
          const named = (account: AccountSummary) => nameOf(account.label, account.kind).toLowerCase();
          let matches = list.filter((account) => named(account) === input || account.label.toLowerCase() === input);
          if (/^\d+$/.test(input)) matches = list.slice(Number(input) - 1, Number(input));
          else if (!matches.length) matches = list.filter((account) => named(account).startsWith(input));
          if (matches.length !== 1) return notify(translateAntigravity(matches.length ? "ambiguous" : "noMatch"));
          const target = matches[0]!;
          if (!target.usable || target.status === "signed-out") {
            return notify(target.statusDetail || translateAntigravity("unusable"));
          }
          await switchTo(agent.id, target, "after-turn");
        } catch (error) {
          notify(errorMessage(error));
        }
      },
    });

  const registerSlashOrchestrator = () =>
    client.addSlashCommand({
      name: "orchestrator",
      context: "agent",
      description: translateAntigravity("orchestrator.slash"),
      argumentHint: translateAntigravity("orchestrator.slashHint"),
      async onSubmit({ agent, args }) {
        if (!isAntigravityProvider(agent.provider)) return notify(translateAntigravity("only"));
        try {
          const member = agents.get(agent.id) ?? {
            id: agent.id,
            workspace: agent.workspaceId ?? null,
            account: accountIdFromMetadata(agent.metadata),
            running: agent.status === "running" || agent.status === "initializing",
            model: agent.model ?? null,
            title: agent.title ?? null,
          };
          const state = await client.rpc(getOrchestratorRpc, { accountId: member.account });
          orchestrator = state;
          agents.forEach(renderOrchestratorPill);
          const eff = effectiveOrchestrator(member, state);
          const scope = eff.isOverride ? { accountId: member.account } : {};
          const input = args.trim();
          if (!input) {
            return notify(
              translateAntigravity("orchestrator.slashCurrent", {
                planner: eff.savedPlanner ?? translateAntigravity("orchestrator.default"),
                executor: eff.savedExecutor ?? translateAntigravity("orchestrator.default"),
              }),
            );
          }
          const lower = input.toLowerCase();
          const presets = resolvePresets(state);
          const preset = presets.find((p) => p.id === lower);
          if (preset) {
            await chooseOrchestrator(member, { ...scope, planner: preset.planner, executor: preset.executor });
            return;
          }
          const [first, ...rest] = input.split(/\s+/);
          const role = first?.toLowerCase() === "planner" || first?.toLowerCase() === "executor" ? (first.toLowerCase() as "planner" | "executor") : null;
          const query = (role ? rest.join(" ") : input).trim().toLowerCase();
          const findVariant = (families: readonly ModelFamily[]) => {
            if (!query) return undefined;
            if (query === "default" || query === "reset") return null;
            for (const family of families) {
              for (const variant of family.variants) {
                if (
                  variant.label.toLowerCase() === query ||
                  variant.id.toLowerCase() === query ||
                  shortModelLabel(variant.label).toLowerCase() === query
                ) {
                  return variant.label;
                }
              }
            }
            for (const family of families) {
              for (const variant of family.variants) {
                if (variant.label.toLowerCase().includes(query) || variant.id.toLowerCase().includes(query)) {
                  return variant.label;
                }
              }
            }
            return undefined;
          };
          if (role) {
            const picked = findVariant(role === "planner" ? state.planners : state.executors);
            if (picked === undefined) return notify(translateAntigravity("orchestrator.slashNoMatch"));
            await chooseOrchestrator(member, { ...scope, [role]: picked });
            return;
          }
          const asPlanner = findVariant(state.planners);
          if (asPlanner !== undefined) {
            await chooseOrchestrator(member, { ...scope, planner: asPlanner });
            return;
          }
          const asExecutor = findVariant(state.executors);
          if (asExecutor !== undefined) {
            await chooseOrchestrator(member, { ...scope, executor: asExecutor });
            return;
          }
          notify(translateAntigravity("orchestrator.slashNoMatch"));
        } catch (error) {
          notify(errorMessage(error));
        }
      },
    });

  let slashAccount = registerSlashAccount();
  let slashOrchestrator = registerSlashOrchestrator();

  const unsubscribeLocale = subscribeLocale(() => {
    if (lifetime.signal.aborted) return;
    agents.forEach((agent) => {
      renderAccountPill(agent);
      renderSubagentPill(agent);
      renderStepsPill(agent);
      renderOrchestratorPill(agent);
    });
    const prevAccount = slashAccount;
    const prevOrchestrator = slashOrchestrator;
    slashAccount = () => {};
    slashOrchestrator = () => {};
    void prevAccount();
    void prevOrchestrator();
    slashAccount = registerSlashAccount();
    slashOrchestrator = registerSlashOrchestrator();
  });

  const unsubscribeArchive = archiveStore.subscribe(() => {
    if (lifetime.signal.aborted) return;
    agents.forEach(renderSubagentPill);
  });

  return {
    useNotifications,
    notify,
    counts: () => counts,
    members: () => memberSnapshot,
    switchingFor: (agentId: string): ActiveAccountSwitch | null => switchingTargets.get(agentId) ?? null,
    workspaceRunningSubagents: () => workspaceSubagents,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshSubagents: () => pollSubagents(true),
    /** Settings changed elsewhere (the console screen): redraw the Orchestrator pills. */
    setOrchestrator(state: OrchestratorState) {
      orchestrator = state;
      agents.forEach(renderOrchestratorPill);
    },
    stop() {
      lifetime.abort();
      unsubscribeLocale();
      unsubscribeSteps?.();
      unsubscribeArchive();
      clearTimeout(retry);
      clearTimeout(reconnect);
      unsubscribeAppActive();
      stopVisibilityTimers();
      void slashAccount();
      void slashOrchestrator();
      accountPills.forEach((entry) => entry.registration.remove());
      subagentPills.forEach((entry) => entry.registration.remove());
      stepsPills.forEach((entry) => entry.registration.remove());
      orchestratorPills.forEach((pill) => pill.remove());
      accountPills.clear();
      subagentPills.clear();
      stepsPills.clear();
      orchestratorPills.clear();
      subagentCounts.clear();
      speedBriefs.clear();
      speedFlashTimers.forEach((timer) => clearTimeout(timer));
      speedFlashTimers.clear();
      speedFlashUntil.clear();
      scheduledSwitches.clear();
      switchingTargets.clear();
      lastPolledAt.clear();
      agents.clear();
      listeners.clear();
      presenters.clear();
      pendingNotice = undefined;
    },
  };
}

export type AgentObservation = ReturnType<typeof observeAgents>;
