/**
 * The client half's live witness: which rewind-report rows arrived **live**.
 *
 * The capsule must fire when a report row arrives on the live timeline stream
 * and stay silent when the same row is painted from a fetch (session reopen,
 * scroll, the replacement refetch). Rendering cannot tell those apart — a
 * fetched row is a component mount like any other — so the distinction is taken
 * from the stream itself: this monitor holds a `timeline.subscribe` observation
 * per watched agent, records every plugin row of kind `dsh-rewind-notice` that
 * arrives through it, and the row component consumes that record once. A row
 * that was never on the live stream has no record, so replay and refetch are
 * silent by construction, not by a time or render-cadence heuristic.
 *
 * **Where the subscription comes from.** A plugin cannot see which agent the
 * app has open, and a subscription established when the report row mounts is
 * too late for that row. So the watch set is assembled from the two things the
 * client half can observe:
 *
 * - the **agent directory**: agents of this provider whose session is active and
 *   that were updated recently are watched up front, which covers the usual
 *   case — a rewind follows a conversation the user just had. The set is
 *   bounded ({@link MAX_WATCHED_AGENTS}) so a large history cannot turn this
 *   into a subscription per stored agent.
 * - **the report row itself**: mounting one watches its agent, so every later
 *   rewind in that session is covered even when the agent is old or outside the
 *   bound. Only the very first rewind of a session whose agent is neither recent
 *   nor previously reported can miss the capsule; the row itself still appears.
 *
 * A subscription that fails (permissions, reconnect) is dropped and retried the
 * next time the agent is considered; the failure is logged through `onError`
 * rather than silently leaving the capsule dead.
 *
 * @module dsh-paseo/client/rewind-notice-live
 */
import type { PaseoAgentTimelineEvent, PaseoAgentTimelineSubscription, PaseoApi } from "@getpaseo/client";
import { REWIND_NOTICE_KIND } from "../shared/rewind-notice";
import { PROVIDER_ID } from "../shared/provider";

/**
 * How long after its live arrival a recorded notice may still raise a capsule.
 *
 * This is **not** a live/replay discriminator — the subscription already is
 * one. It only bounds the hand-off between the stream callback and the row's
 * React mount, so a row that the app did not paint until minutes later (the
 * user was on another screen, or the client was suspended) does not pop a
 * "just now" capsule long after the fact.
 */
export const REWIND_LIVE_HANDOFF_MS = 10_000;

/** Agents watched from the directory; row mounts may add more on top. */
export const MAX_WATCHED_AGENTS = 16;

/** Directory agents updated longer ago than this are not watched up front. */
export const WATCH_RECENT_MS = 30 * 60_000;

/** Ceiling on remembered live arrivals (one per shown capsule, roughly). */
const MAX_LIVE_RECORDS = 64;

/** One live arrival, as recorded from the timeline stream. */
export interface RewindLiveRecord {
  agentId: string;
  noticeId: string;
  /** This client's clock when the event arrived. */
  at: number;
}

export interface RewindLiveMonitorOptions {
  /** Injected clock, so the hand-off window is assertable without waiting. */
  now?: () => number;
  /** Receives every failure this monitor cannot surface any other way. */
  onError?: (message: string, error?: unknown) => void;
  /** Aborted by the plugin bundle's teardown. */
  signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One directory agent this module needs to decide whether to watch it. */
interface WatchCandidate {
  id: string;
  updatedAt: number;
}

/**
 * Per-agent live-timeline witness for rewind-report rows.
 *
 * One instance per client bundle; `start()` establishes the directory
 * observation, `watch()` adds agents, `take()` is the row's one-shot question.
 * Implemented without ES6 `class` syntax so mobile Hermes `Function(...)`
 * evaluation never rejects the client bundle with a SyntaxError.
 */
export interface RewindLiveMonitor {
  start(): Promise<void>;
  watch(agentId: string): void;
  take(agentId: string, noticeId: string): boolean;
  watchedAgents(): string[];
  dispose(): void;
}

interface RewindLiveMonitorConstructor {
  new (paseo: PaseoApi, options?: RewindLiveMonitorOptions): RewindLiveMonitor;
}

export function createRewindLiveMonitor(
  paseo: PaseoApi,
  options: RewindLiveMonitorOptions = {},
): RewindLiveMonitor {
  const now = options.now ?? (() => Date.now());
  const onError = options.onError ?? (() => {});
  const subscriptions = new Map<string, () => void>();
  /** The directory observation, released on dispose. */
  let directory: { release(): Promise<void> } | undefined;
  /** `${agentId}\u0000${noticeId}` → arrival record. */
  const live = new Map<string, RewindLiveRecord>();
  let disposed = false;

  /** Drop one agent's subscription (it left the directory). */
  function unwatch(agentId: string): void {
    const release = subscriptions.get(agentId);
    if (release === undefined) return;
    subscriptions.delete(agentId);
    release();
  }

  /** Record one timeline event when it is our report row. */
  function record(agentId: string, message: PaseoAgentTimelineEvent): void {
    const event = message.event;
    if (event.type !== "timeline") return;
    const item = event.item;
    if (item.type !== "plugin" || item.kind !== REWIND_NOTICE_KIND) return;
    const data: unknown = item.data;
    const noticeId = typeof data === "object" && data !== null && !Array.isArray(data)
      ? Reflect.get(data, "noticeId")
      : undefined;
    if (typeof noticeId !== "string" || noticeId === "") {
      // A row without an id cannot be matched to a mount; the row still renders.
      onError(`agent ${agentId} received a rewind report row with no noticeId; no capsule for it`);
      return;
    }
    const key = `${agentId}\u0000${noticeId}`;
    if (live.has(key)) return;
    live.set(key, { agentId, noticeId, at: now() });
    if (live.size > MAX_LIVE_RECORDS) {
      const oldest = live.keys().next().value;
      if (oldest !== undefined) live.delete(oldest);
    }
  }

  /**
   * Watch one agent's live timeline (idempotent).
   *
   * Called by the report row's mount and by the directory pass. A failed
   * subscription is logged and dropped; the next call retries.
   */
  function watch(agentId: string): void {
    if (disposed || agentId === "" || subscriptions.has(agentId)) return;
    let subscription: PaseoAgentTimelineSubscription;
    try {
      subscription = paseo.agents.ref(agentId).timeline.subscribe((event) => {
        record(agentId, event);
      });
    } catch (error) {
      onError(`could not subscribe to agent ${agentId}'s timeline`, error);
      return;
    }
    const established = subscription;
    subscriptions.set(agentId, () => {
      void established.release().catch(() => undefined);
    });
    established.ready.catch((error: unknown) => {
      // Release and allow a retry: a subscription that never established cannot
      // deliver anything, and keeping it would block the next attempt.
      const release = subscriptions.get(agentId);
      subscriptions.delete(agentId);
      release?.();
      onError(`agent ${agentId}'s timeline subscription failed`, error);
    });
  }

  /** Watch the recent, active agents of this provider, up to the bound. */
  function considerDirectory(
    entries: readonly {
      agent: {
        id: string;
        provider: string;
        status: string;
        updatedAt: string;
        archivedAt?: string | null;
        internal?: boolean;
      };
    }[],
  ): void {
    if (disposed) return;
    const candidates: WatchCandidate[] = [];
    for (const entry of entries) {
      const agent = entry.agent;
      if (
        agent.provider !== PROVIDER_ID ||
        agent.internal === true ||
        (agent.archivedAt !== null && agent.archivedAt !== undefined) ||
        agent.status === "closed"
      ) {
        unwatch(agent.id);
        continue;
      }
      const updatedAt = Date.parse(agent.updatedAt);
      if (!Number.isFinite(updatedAt) || now() - updatedAt > WATCH_RECENT_MS) continue;
      candidates.push({ id: agent.id, updatedAt });
    }
    candidates.sort((left, right) => right.updatedAt - left.updatedAt);
    for (const candidate of candidates) {
      if (subscriptions.size >= MAX_WATCHED_AGENTS) break;
      watch(candidate.id);
    }
  }

  /**
   * Observe the agent directory and watch its recent, active agents.
   *
   * Resolves once the observation is installed (not when a subscription is
   * ready); a failed directory read is reported and leaves the monitor usable
   * through {@link watch} alone.
   */
  async function start(): Promise<void> {
    if (disposed) return;
    try {
      const result = await paseo.agents.list({
        scope: "active",
        page: { limit: 50 },
        sort: [{ key: "updated_at", direction: "desc" }],
        subscribe: {},
      });
      if (disposed) {
        await result.subscription.release().catch(() => undefined);
        return;
      }
      directory = result.subscription;
      // The snapshot is delivered through the subscription, but the entries the
      // list call already returned are the same set — considering them now makes
      // the watch set independent of that delivery's timing.
      considerDirectory(result.entries);
      result.subscription.subscribe({
        snapshot: (snapshot) => {
          considerDirectory(snapshot.entries);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const payload = message.payload;
          if (payload.kind === "remove") {
            unwatch(payload.agentId);
            return;
          }
          considerDirectory([{ agent: payload.agent }]);
        },
        error: (error) => {
          onError("the agent directory observation failed", error);
        },
      });
    } catch (error) {
      onError("could not observe the agent directory; rewind capsules rely on row mounts", error);
    }
  }

  /** Whether this exact row arrived live and may raise one capsule now. */
  function take(agentId: string, noticeId: string): boolean {
    const key = `${agentId}\u0000${noticeId}`;
    const liveRecord = live.get(key);
    if (liveRecord === undefined) return false;
    live.delete(key);
    return now() - liveRecord.at <= REWIND_LIVE_HANDOFF_MS;
  }

  /** Agents this monitor currently holds a live subscription for. */
  function watchedAgents(): string[] {
    return [...subscriptions.keys()];
  }

  /** Release every subscription. */
  function dispose(): void {
    disposed = true;
    for (const release of subscriptions.values()) release();
    subscriptions.clear();
    live.clear();
    const currentDirectory = directory;
    directory = undefined;
    void currentDirectory?.release().catch(() => undefined);
  }

  options.signal?.addEventListener("abort", () => dispose(), { once: true });

  return { start, watch, take, watchedAgents, dispose };
}

function RewindLiveMonitorCtor(
  paseo: PaseoApi,
  options: RewindLiveMonitorOptions = {},
): RewindLiveMonitor {
  return createRewindLiveMonitor(paseo, options);
}

export const RewindLiveMonitor = RewindLiveMonitorCtor as unknown as RewindLiveMonitorConstructor;

/** The monitor the current client bundle started, if any. */
let active: RewindLiveMonitor | null = null;

/**
 * Start the monitor for one client bundle and return its teardown.
 *
 * `arm` is called immediately: it is the server-side handle warm-up (see
 * `server/rewind-notice-append`), so a rewind that happens before any turn hook
 * fires can still append its report. Failures are logged, never thrown.
 */
export function startRewindLiveMonitor(
  paseo: PaseoApi,
  options: RewindLiveMonitorOptions & { arm?: () => Promise<unknown> } = {},
): () => void {
  if (active !== null) active.dispose();
  const monitor = createRewindLiveMonitor(paseo, options);
  active = monitor;
  void options.arm?.().catch((error: unknown) => {
    options.onError?.("could not arm the server half for rewind reports", error);
  });
  void monitor.start();
  return () => {
    if (active === monitor) active = null;
    monitor.dispose();
  };
}

/** The monitor started by the current client bundle, when there is one. */
export function activeRewindLiveMonitor(): RewindLiveMonitor | null {
  return active;
}
