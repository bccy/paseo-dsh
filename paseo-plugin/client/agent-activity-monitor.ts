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
  PaseoAgentListResult,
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
  replaceAgentRunningSnapshot,
  setAgentRunningState,
  subscribePulseDemand,
  yieldRowPulse,
} from "./newest";
import { markAgentLiveActivity } from "./row-cascade";

/** Upper bound on paginated directory pages pulled per snapshot. */
const MAX_DIRECTORY_PAGES = 20;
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
function handleLiveTimelineEvent(agentId: string, message: PaseoAgentTimelineEvent): void {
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
    return;
  }
  if (item.type === "plugin" && (item.kind === "dsh-tool" || item.kind === "dsh-thinking")) {
    markAgentLiveActivity(agentId);
    return;
  }
  if (item.type === "assistant_message") {
    markAgentLiveActivity(agentId);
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
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const watches = new Map<string, () => void>();
  const pendingUnwatch = new Map<string, ReturnType<typeof setTimeout>>();
  const demanded = new Set<string>(pulseDemandedAgentIds());
  let directorySubscription: PaseoAgentListResult["subscription"] | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let snapshotGen = 0;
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
      if (getAgentRunningState(agentId) === true) {
        watch(agentId);
      }
      return;
    }
    demanded.delete(agentId);
    scheduleUnwatch(agentId);
  });

  const syncAgent = (agent: MonitorEntry): void => {
    const running = isAgentLifecycleRunning(agent.status);
    setAgentRunningState(agent.id, running);
    if (running && demanded.has(agent.id)) {
      watch(agent.id);
    } else {
      unwatch(agent.id);
    }
  };

  const syncSnapshotEntries = (entries: readonly MonitorEntry[]): void => {
    replaceAgentRunningSnapshot(entries);
    const activeWatchIds = new Set<string>();
    for (const entry of entries) {
      if (isAgentLifecycleRunning(entry.status) && demanded.has(entry.id)) {
        activeWatchIds.add(entry.id);
      }
    }
    for (const watchedId of Array.from(watches.keys())) {
      if (!activeWatchIds.has(watchedId)) unwatch(watchedId);
    }
    for (const activeId of activeWatchIds) {
      watch(activeId);
    }
  };

  const applySnapshotPage = async (page: PaseoAgentListResult): Promise<void> => {
    const gen = ++snapshotGen;
    const collected: MonitorEntry[] = page.entries.map(({ agent }) => ({
      id: agent.id,
      status: agent.status,
    }));
    syncSnapshotEntries(collected);

    let cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor : null;
    let pages = 1;
    while (!disposed && gen === snapshotGen && cursor && pages < MAX_DIRECTORY_PAGES) {
      pages += 1;
      try {
        const next = await paseo.agents.list({
          filter: { includeBackground: true },
          page: { limit: 200, cursor },
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (disposed || gen !== snapshotGen) return;
        for (const { agent } of next.entries) {
          collected.push({ id: agent.id, status: agent.status });
        }
        syncSnapshotEntries(collected);
        cursor = next.pageInfo?.hasMore ? next.pageInfo.nextCursor : null;
      } catch {
        break;
      }
    }
  };

  const scheduleRetry = (): void => {
    if (disposed || retryTimer !== undefined || typeof setTimeout !== "function") return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void connect();
    }, retryDelayMs);
  };

  const connect = async (): Promise<void> => {
    if (disposed) return;
    try {
      const result = await paseo.agents.list({
        filter: { includeBackground: true },
        page: { limit: 200 },
        subscribe: {},
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (disposed) {
        void result.subscription?.release().catch(() => undefined);
        return;
      }
      directorySubscription = result.subscription;
      void applySnapshotPage(result);
      result.subscription?.subscribe({
        snapshot: (snapshot) => {
          if (disposed) return;
          void applySnapshotPage(snapshot);
        },
        update: (message) => {
          if (disposed || message.type !== "agent_update") return;
          const payload = message.payload;
          if (payload.kind === "remove") {
            clearAgentRunningState(payload.agentId);
            unwatch(payload.agentId);
            return;
          }
          syncAgent({ id: payload.agent.id, status: payload.agent.status });
        },
        error: (error) => {
          if (disposed) return;
          onError("agent activity directory subscription failed", error);
          unwatchAll();
          clearAllAgentRunningStates();
          const stale = directorySubscription;
          directorySubscription = undefined;
          void stale?.release().catch(() => undefined);
          scheduleRetry();
        },
      });
    } catch (error) {
      if (disposed) return;
      onError("could not observe agents for timeline activity", error);
      scheduleRetry();
    }
  };

  void connect();

  return () => {
    disposed = true;
    snapshotGen += 1;
    unsubscribeDemand();
    demanded.clear();
    if (retryTimer !== undefined && typeof clearTimeout === "function") {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    controller?.abort();
    unwatchAll();
    clearAllAgentRunningStates();
    const sub = directorySubscription;
    directorySubscription = undefined;
    void sub?.release().catch(() => undefined);
  };
}
