/**
 * Ref-counted client subscription store for live `subagent` / `subagent_fork`
 * timeline card updates.
 *
 * Design invariants:
 * - **Zero polling**: receives server-pushed deltas over `subagentLiveSnapshot`
 *   only while at least one mounted `<SubagentCard>` for `agentId` is still
 *   `"running"`.
 * - **Shared per agent**: N running subagent cards in the same session share
 *   one host subscription; releasing the last running card aborts it immediately.
 * - **Scroll-safe cache**: settled cards remain cached in a bounded LRU map
 *   (`MAX_CACHED_AGENTS`) so virtualized timeline rows that scroll off-screen
 *   and remount keep their settled status/report/metrics instead of reverting
 *   to the initial `"running"` snapshot.
 * - **Graceful offline/0.16 fallback**: returns `initial` untouched when no
 *   client is bound or `client.subscribe` is unavailable.
 *
 * @module dsh-paseo/client/subagent-live
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import type { DshSubagentMetadata } from "../shared/subagent-card";
import { subagentLiveSnapshot, type SubagentLiveEvent } from "../shared/subagent-live";
import type { SubagentCardData } from "./tool-call-data";
import { isPermissionDeniedError } from "./jobs-popover-layout";

const MAX_CACHED_AGENTS = 32;
const MAX_CACHED_CARDS_PER_AGENT = 128;

interface AgentLiveEntry {
  readonly agentId: string;
  readonly cards: Map<string, SubagentCardData>;
  refs: number;
  readonly mounted: Map<string, number>;
  controller: AbortController | null;
  retry?: ReturnType<typeof setTimeout>;
  failures: number;
  unavailable: boolean;
}

let boundClient: PluginClientContext | null = null;
let storeRevision = 0;
const entries = new Map<string, AgentLiveEntry>();
const listeners = new Set<() => void>();

function notify(): void {
  storeRevision += 1;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* isolate React subscriber errors */
    }
  }
}

function getOrCreateEntry(agentId: string): AgentLiveEntry {
  const existing = entries.get(agentId);
  if (existing !== undefined) {
    // Refresh insertion order for LRU eviction.
    entries.delete(agentId);
    entries.set(agentId, existing);
    return existing;
  }
  const created: AgentLiveEntry = {
    agentId,
    cards: new Map(),
    refs: 0,
    mounted: new Map(),
    controller: null,
    failures: 0,
    unavailable: false,
  };
  entries.set(agentId, created);
  return created;
}

function trimEntries(): void {
  if (entries.size > MAX_CACHED_AGENTS) {
    for (const [key, candidate] of entries) {
      if (candidate.mounted.size === 0 && candidate.refs === 0 && candidate.controller === null) {
        entries.delete(key);
        if (entries.size <= MAX_CACHED_AGENTS) break;
      }
    }
  }
}

function trimCards(entry: AgentLiveEntry): void {
  if (entry.cards.size <= MAX_CACHED_CARDS_PER_AGENT) return;
  for (const callId of entry.cards.keys()) {
    if (entry.mounted.has(callId)) continue;
    entry.cards.delete(callId);
    if (entry.cards.size <= MAX_CACHED_CARDS_PER_AGENT) break;
  }
}

function stopSubscription(entry: AgentLiveEntry): void {
  if (entry.retry !== undefined) clearTimeout(entry.retry);
  entry.retry = undefined;
  entry.failures = 0;
  entry.unavailable = false;
  const controller = entry.controller;
  if (controller === null) return;
  entry.controller = null;
  controller.abort();
}

function applyIncomingCards(entry: AgentLiveEntry, event: SubagentLiveEvent): void {
  let changed = entry.unavailable;
  entry.unavailable = false;
  entry.failures = 0;
  for (const [callId, raw] of Object.entries(event.cards)) {
    if (callId === "") continue;
    const next: SubagentCardData = { ...(raw as DshSubagentMetadata) };
    const prev = entry.cards.get(callId);
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) continue;
    entry.cards.set(callId, next);
    changed = true;
  }
  trimCards(entry);
  if (changed) notify();
}

function startSubscription(entry: AgentLiveEntry): void {
  if (entry.controller !== null || entry.refs <= 0 || entry.retry !== undefined) return;
  const client = boundClient;
  if (client === null || typeof client.subscribe !== "function") return;
  const controller = new AbortController();
  entry.controller = controller;
  const failed = (error?: unknown) => {
    if (entry.controller !== controller) return;
    entry.controller = null;
    controller.abort();
    if (!isPermissionDeniedError(error)) {
      const delay = Math.min(1000 * 2 ** entry.failures, 30_000);
      entry.failures++;
      entry.retry = setTimeout(() => {
        entry.retry = undefined;
        startSubscription(entry);
      }, delay);
    }
    if (!entry.unavailable) {
      entry.unavailable = true;
      console.error(`[dsh-paseo] subagent live updates unavailable for ${entry.agentId}`, error);
      notify();
    }
  };
  try {
    const handle = client.subscribe(
      subagentLiveSnapshot,
      { agentId: entry.agentId },
      (event) => {
        if (controller.signal.aborted || entry.controller !== controller) return;
        applyIncomingCards(entry, event);
      },
      {
        signal: controller.signal,
        onClosed: closed => failed(closed?.error),
      },
    );
    void handle.ready.catch(failed);
  } catch (error) {
    failed(error);
  }
}

function retain(agentId: string): () => void {
  const entry = getOrCreateEntry(agentId);
  entry.refs += 1;
  trimEntries();
  if (entry.refs === 1) startSubscription(entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
      stopSubscription(entry);
      trimEntries();
    }
  };
}

/**
 * Bind the plugin client context once during `index.client.tsx` startup.
 * Returns a cleanup function that closes every active live subscription.
 */
export function bindSubagentLiveClient(client: PluginClientContext): () => void {
  boundClient = client;
  for (const entry of entries.values()) {
    if (entry.refs > 0) startSubscription(entry);
  }
  return () => {
    if (boundClient === client) boundClient = null;
    for (const entry of entries.values()) {
      stopSubscription(entry);
    }
    entries.clear();
  };
}

/** Clear cached live cards and subscriptions (for deterministic offline tests). */
export function resetSubagentLiveStoreForTests(): void {
  boundClient = null;
  for (const entry of entries.values()) {
    stopSubscription(entry);
  }
  entries.clear();
  storeRevision = 0;
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getRevision(): number {
  return storeRevision;
}

/**
 * Subscribe to live server updates for a single `subagent` / `subagent_fork`
 * timeline card while it is `"running"`, merging settled status, report, and
 * observed metrics in place without duplicating the timeline row.
 */
export function useLiveSubagentCard(
  agentId: string | undefined,
  callId: string | undefined,
  initial: SubagentCardData,
): SubagentCardData & { liveUnavailable?: boolean } {
  // Re-render when the store receives a new card snapshot.
  useSyncExternalStore(subscribeStore, getRevision, getRevision);

  const normalizedAgentId = typeof agentId === "string" && agentId !== "" ? agentId : undefined;
  const normalizedCallId = typeof callId === "string" && callId !== "" ? callId : undefined;
  const entry =
    normalizedAgentId !== undefined && normalizedCallId !== undefined
      ? entries.get(normalizedAgentId)
      : undefined;
  const cached = normalizedCallId === undefined ? undefined : entry?.cards.get(normalizedCallId);

  // Prefer the cached live snapshot whenever the timeline item's own snapshot
  // is still `"running"` (the exact live cross-turn case where Paseo's frozen
  // Turn-1 row cannot be merged across turns). Once `initial` itself is already
  // settled (e.g. replayed or same-turn settled), `initial` is authoritative.
  const effective: SubagentCardData =
    cached !== undefined && initial.status === "running"
      ? {
          ...initial,
          ...cached,
          // Never erase task/title/role that were already present on `initial`.
          ...(cached.role === undefined && initial.role !== undefined ? { role: initial.role } : {}),
          ...(cached.title === undefined && initial.title !== undefined ? { title: initial.title } : {}),
          ...(cached.task === undefined && initial.task !== undefined ? { task: initial.task } : {}),
        }
      : initial;

  const needsLive =
    normalizedAgentId !== undefined &&
    normalizedCallId !== undefined &&
    effective.status === "running";

  useEffect(() => {
    if (normalizedAgentId === undefined || normalizedCallId === undefined) return;
    const pinned = getOrCreateEntry(normalizedAgentId);
    const mounted = pinned.mounted;
    mounted.set(normalizedCallId, (mounted.get(normalizedCallId) ?? 0) + 1);
    trimEntries();
    return () => {
      const count = mounted.get(normalizedCallId) ?? 0;
      if (count > 1) {
        mounted.set(normalizedCallId, count - 1);
        return;
      }
      mounted.delete(normalizedCallId);
      trimCards(pinned);
      trimEntries();
    };
  }, [normalizedAgentId, normalizedCallId]);

  useEffect(() => {
    if (!needsLive || normalizedAgentId === undefined) return;
    return retain(normalizedAgentId);
  }, [needsLive, normalizedAgentId]);

  return needsLive && entry?.unavailable ? { ...effective, liveUnavailable: true } : effective;
}
