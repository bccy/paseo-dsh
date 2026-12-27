/**
 * Bridges Paseo's live agent lifecycle & timeline stream into `client/newest`
 * so timeline row shimmer reflects true session activity rather than a fixed
 * fallback timer:
 *
 * - While an agent's lifecycle is `running` or `initializing`, the newest live
 *   tool or thinking row keeps shimmering continuously (no 6s cutoff).
 * - The instant a live non-pulsing row arrives below it (`assistant_message`,
 *   `user_message`, `stream-stats`, `error`, `notification`, etc.),
 *   `yieldRowPulse(agentId)` hands off and stops the row above immediately.
 * - The instant the turn completes, cancels, errors, or the agent becomes
 *   `idle` / `error` / `closed`, `setAgentRunningState(agentId, false)` stops
 *   the shimmer immediately (and releases the per-agent timeline watch so idle
 *   agents keep zero timeline subscriptions).
 * - When the directory feed is unavailable or disconnected, state is cleared
 *   so `newest.ts` degrades cleanly to its bounded `PULSE_MS` fallback.
 *
 * @module dsh-paseo/client/agent-activity-monitor
 */
import type {
  PaseoAgentTimelineEvent,
  PaseoAgentTimelineSubscription,
  PaseoApi,
} from "@getpaseo/client";
import {
  clearAllAgentRunningStates,
  clearAgentRunningState,
  getAgentRunningState,
  isAgentLifecycleRunning,
  pulseDemandedAgentIds,
  setAgentRunningState,
  subscribePulseDemand,
  yieldRowPulse,
} from "./newest";
import { markAgentLiveActivity } from "./row-cascade";
import {
  notifyAntigravityReplyActivity,
  notifyAntigravityToolActivity,
} from "./antigravity/background-tasks";
import { observeAgentDirectory } from "./agent-directory";
import { recordAgentWorkspace, removeAgentWorkspace } from "./agent-visibility";

/** Cap on concurrent live timeline watches for visible running agents. */
const MAX_WATCHED_RUNNING_AGENTS = 24;
/** Backoff before retrying an initial directory observation failure. */
const RETRY_DELAY_MS = 5000;
/**
 * Short grace window before releasing a timeline watch after demand drops to 0.
 * Swallows React effect re-runs and row-to-row handovers in the same commit so
 * we never tear down and re-subscribe mid-turn, while still releasing promptly
 * when the user navigates away from the chat screen.
 */
const DEFAULT_UNWATCH_GRACE_MS = 100;

interface MonitorEntry {
  id: string;
  status?: string;
  workspaceId?: string | null;
}

export interface AgentActivityMonitorOptions {
  onError?: (message: string, error?: unknown) => void;
  retryDelayMs?: number;
  unwatchGraceMs?: number;
}

/**
 * Decide whether a live timeline item arriving on `agentId` should yield
 * pulse ownership from the pulsing tool/thinking row above it.
 *
 * `tool_call` and `reasoning` rows manage their own pulse ownership inside
 * React (`useRowPulse` / `useIsPulseOwner`); yielding here on them would kill
 * their own shimmer on incremental streaming or status updates. Every other
 * live row (`assistant_message`, `user_message`, `stream-stats`, `error`,
 * `notification`, `compaction`, etc.) sits below the previous row and does not
 * claim `seq` itself, so it yields immediately.
 */
export function handleLiveTimelineEvent(agentId: string, message: PaseoAgentTimelineEvent): void {
  const event = message.event;
  if (event.type === "turn_started") {
    setAgentRunningState(agentId, true);
    markAgentLiveActivity(agentId);
    return;
  }
  if (
    event.type === "turn_completed" ||
    event.type === "turn_canceled" ||
    event.type === "turn_failed"
  ) {
    setAgentRunningState(agentId, false);
    return;
  }
  if (event.type !== "timeline") return;
  const item = event.item;
  if (item.type === "tool_call" || item.type === "reasoning") {
    markAgentLiveActivity(agentId);
    if (item.type === "tool_call" && item.status === "running") {
      notifyAntigravityToolActivity(agentId, item.callId);
    } else if (item.type === "reasoning") {
      notifyAntigravityReplyActivity(agentId);
    }
    return;
  }
  if (item.type === "plugin" && (item.kind === "dsh-tool" || item.kind === "dsh-thinking")) {
    markAgentLiveActivity(agentId);
    if (item.kind === "dsh-thinking") {
      notifyAntigravityReplyActivity(agentId);
    }
    return;
  }
  if (item.type === "assistant_message") {
    markAgentLiveActivity(agentId);
    notifyAntigravityReplyActivity(agentId);
  }
  yieldRowPulse(agentId);
}

/**
 * Start observing Paseo's agent directory and live timelines for running agents.
 *
 * Safe on minimal/mock hosts that omit `paseo.agents.list`: returns a no-op
 * cleanup without throwing so headless tests keep working unchanged.
 */
export function startAgentActivityMonitor(
  paseo: Pick<PaseoApi, "agents"> | undefined,
  options: AgentActivityMonitorOptions = {},
): () => void {
  if (typeof paseo?.agents?.list !== "function") {
    return () => {};
  }
  const onError = options.onError ?? (() => {});
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  const unwatchGraceMs = options.unwatchGraceMs ?? DEFAULT_UNWATCH_GRACE_MS;
  const watches = new Map<string, () => void>();
  const pendingUnwatch = new Map<string, ReturnType<typeof setTimeout>>();
  const demanded = new Set<string>(pulseDemandedAgentIds());
  const activity = new Map<string, boolean>();
  const observedTurns = new Set<string>();
  let disposed = false;

  const cancelPendingUnwatch = (agentId: string): void => {
    const timer = pendingUnwatch.get(agentId);
    if (timer === undefined) return;
    pendingUnwatch.delete(agentId);
    if (typeof clearTimeout === "function") clearTimeout(timer);
  };

  const unwatch = (agentId: string): void => {
    cancelPendingUnwatch(agentId);
    const release = watches.get(agentId);
    if (release === undefined) return;
    watches.delete(agentId);
    try {
      release();
    } catch {
      /* best-effort cleanup */
    }
  };

  const scheduleUnwatch = (agentId: string): void => {
    if (!watches.has(agentId) || pendingUnwatch.has(agentId)) return;
    if (unwatchGraceMs <= 0 || typeof setTimeout !== "function") {
      unwatch(agentId);
      return;
    }
    const timer = setTimeout(() => {
      pendingUnwatch.delete(agentId);
      if (disposed || !demanded.has(agentId)) {
        unwatch(agentId);
      }
    }, unwatchGraceMs);
    pendingUnwatch.set(agentId, timer);
  };

  const unwatchAll = (): void => {
    for (const agentId of Array.from(pendingUnwatch.keys())) {
      cancelPendingUnwatch(agentId);
    }
    for (const agentId of Array.from(watches.keys())) {
      unwatch(agentId);
    }
  };

  const watch = (agentId: string): void => {
    cancelPendingUnwatch(agentId);
    if (disposed || agentId === "" || !demanded.has(agentId) || watches.has(agentId)) return;
    if (typeof paseo.agents.ref !== "function") return;
    if (watches.size >= MAX_WATCHED_RUNNING_AGENTS) {
      const oldest = watches.keys().next().value;
      if (oldest !== undefined) unwatch(oldest);
    }
    let subscription: PaseoAgentTimelineSubscription;
    try {
      const handle = paseo.agents.ref(agentId);
      if (typeof handle?.timeline?.subscribe !== "function") return;
      subscription = handle.timeline.subscribe((event) => {
        if (disposed) return;
        const type = event.event.type;
        if (type === "turn_started" || type === "turn_completed" || type === "turn_canceled" || type === "turn_failed") {
          observedTurns.add(agentId);
          activity.set(agentId, type === "turn_started");
        }
        handleLiveTimelineEvent(agentId, event);
      });
    } catch (error) {
      onError(`could not subscribe to timeline for running agent ${agentId}`, error);
      return;
    }
    const release = () => {
      void Promise.resolve(subscription.release()).catch(() => undefined);
    };
    watches.set(agentId, release);
    void Promise.resolve(subscription.ready).catch((error: unknown) => {
      if (watches.get(agentId) === release) {
        watches.delete(agentId);
      }
      release();
      if (!disposed) {
        onError(`timeline subscription failed for agent ${agentId}`, error);
      }
    });
  };

  const unsubscribeDemand = subscribePulseDemand((agentId, active) => {
    if (disposed || agentId === "") return;
    if (active) {
      demanded.add(agentId);
      cancelPendingUnwatch(agentId);
      const activeState = activity.get(agentId);
      if (activeState !== undefined) setAgentRunningState(agentId, activeState);
      if (getAgentRunningState(agentId) === true) {
        watch(agentId);
      }
      return;
    }
    demanded.delete(agentId);
    scheduleUnwatch(agentId);
  });

  const recordedWorkspaces = new Set<string>();
  const syncWorkspace = (agent: MonitorEntry): void => {
    if (agent.workspaceId === undefined) return;
    if (typeof agent.workspaceId === "string" && agent.workspaceId.trim() !== "") {
      recordedWorkspaces.add(agent.id);
    } else {
      recordedWorkspaces.delete(agent.id);
    }
    recordAgentWorkspace(agent.id, agent.workspaceId);
  };

  const syncAgent = (agent: MonitorEntry): void => {
    syncWorkspace(agent);
    const active = isAgentLifecycleRunning(agent.status);
    activity.set(agent.id, active);
    setAgentRunningState(agent.id, active);
    if (active && demanded.has(agent.id)) {
      watch(agent.id);
    } else {
      unwatch(agent.id);
    }
  };

  const reset = () => {
    for (const agentId of Array.from(recordedWorkspaces)) {
      removeAgentWorkspace(agentId);
    }
    recordedWorkspaces.clear();
    activity.clear();
    observedTurns.clear();
    unwatchAll();
    clearAllAgentRunningStates();
  };
  return observeAgentDirectory(paseo, {
    beginSnapshot() { observedTurns.clear(); },
    pageApplied() {
      for (const agentId of demanded) {
        const active = activity.get(agentId);
        if (active !== undefined) setAgentRunningState(agentId, active);
      }
    },
    snapshotAgent(agent, changed) {
      if (!changed) {
        syncWorkspace(agent);
        if (!observedTurns.has(agent.id)) syncAgent(agent);
      }
    },
    upsert: syncAgent,
    drop(agentId) {
      recordedWorkspaces.delete(agentId);
      removeAgentWorkspace(agentId);
      activity.delete(agentId);
      observedTurns.delete(agentId);
      clearAgentRunningState(agentId);
      unwatch(agentId);
    },
    disconnected: reset,
    dispose() {
      disposed = true;
      unsubscribeDemand();
      demanded.clear();
      reset();
    },
  }, onError, retryDelayMs);
}
