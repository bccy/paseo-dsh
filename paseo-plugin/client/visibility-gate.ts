/**
 * Shared per-agent visibility gating for the non-React polling bridges
 * (`antigravity/tool-summaries`, `antigravity/background-tasks`,
 * `claude-tool-summaries`).
 *
 * An entry holds one host subscription only while it has a watcher or a refresh
 * deferred by being hidden. Zero imports, so offline harnesses that load a
 * bridge need no extra stubs.
 *
 * @module dsh-paseo/client/visibility-gate
 */

export interface AgentVisibilityBridge {
  /** App is foregrounded and, when `agentId` is given, its tab is shown. */
  isAppActiveNow(agentId?: string): boolean;
  subscribeAgentActive(agentId: string, listener: (active: boolean) => void): () => void;
}

export interface VisibilityGatedEntry {
  inflight: Promise<unknown> | null;
  pendingForce: boolean;
  pendingRefresh: boolean;
  unsubscribeVisibility: (() => void) | null;
}

export interface VisibilityGateOptions<Entry extends VisibilityGatedEntry> {
  readonly entries: ReadonlyMap<string, Entry>;
  isWatched(entry: Entry): boolean;
  /** Stop the entry's poll timer while hidden. */
  pause(entry: Entry): void;
  /**
   * Runs on becoming visible when the entry is watched or has deferred work.
   * `refresh` is false only when a request is already in flight and no forced
   * refresh was deferred, so resuming never queues a duplicate behind it.
   */
  resume(agentId: string, entry: Entry, refresh: boolean): void;
}

export function createVisibilityGate<Entry extends VisibilityGatedEntry>(
  options: VisibilityGateOptions<Entry>,
) {
  let bridge: AgentVisibilityBridge | null = null;

  const release = (entry: Entry): void => {
    const detach = entry.unsubscribeVisibility;
    if (detach === null) return;
    entry.unsubscribeVisibility = null;
    detach();
  };

  const sync = (agentId: string): void => {
    const entry = options.entries.get(agentId);
    if (!entry) return;
    if (!options.isWatched(entry) && !entry.pendingRefresh) {
      release(entry);
      return;
    }
    if (bridge === null || entry.unsubscribeVisibility !== null) return;
    entry.unsubscribeVisibility = bridge.subscribeAgentActive(agentId, (active) => {
      if (!active) {
        options.pause(entry);
        return;
      }
      const deferred = entry.pendingRefresh;
      const force = entry.pendingForce;
      entry.pendingRefresh = false;
      entry.pendingForce = false;
      if (deferred || options.isWatched(entry)) {
        options.resume(agentId, entry, entry.inflight === null || force);
      }
      sync(agentId);
    });
  };

  const releaseAll = (): void => {
    for (const entry of options.entries.values()) release(entry);
  };

  return {
    /** Replace the bridge; existing subscriptions belong to the old one and are dropped. */
    attach(next: AgentVisibilityBridge | null): void {
      releaseAll();
      bridge = next;
      // Snapshot: a resume may reorder the LRU map while it is being walked.
      for (const agentId of Array.from(options.entries.keys())) sync(agentId);
    },
    isActive: (agentId: string): boolean => (bridge ? bridge.isAppActiveNow(agentId) : true),
    sync,
    release,
    releaseAll,
  };
}
