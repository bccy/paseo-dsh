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

interface CardStoreSnapshot {
  readonly card: SubagentCardData | undefined;
  readonly unavailable: boolean;
}

interface CardChannel {
  readonly key: string;
  readonly agentId: string;
  readonly callId: string;
  readonly listeners: Set<() => void>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => CardStoreSnapshot;
  snapshot: CardStoreSnapshot;
}

const EMPTY_SNAPSHOT: CardStoreSnapshot = Object.freeze({
  card: undefined,
  unavailable: false,
});

function noopUnsubscribe(): void {}

function noopSubscribe(): () => void {
  return noopUnsubscribe;
}

function getEmptySnapshot(): CardStoreSnapshot {
  return EMPTY_SNAPSHOT;
}

let boundClient: PluginClientContext | null = null;
const entries = new Map<string, AgentLiveEntry>();
const cardChannels = new Map<string, CardChannel>();
const agentChannels = new Map<string, Set<CardChannel>>();

function channelKey(agentId: string, callId: string): string {
  return `${agentId}\0${callId}`;
}

function subagentCardEqual(a: SubagentCardData, b: SubagentCardData): boolean {
  if (a === b) return true;
  if (
    a.kind !== b.kind ||
    a.status !== b.status ||
    a.role !== b.role ||
    a.title !== b.title ||
    a.task !== b.task ||
    a.report !== b.report ||
    a.childSessionId !== b.childSessionId ||
    a.mode !== b.mode ||
    a.preset !== b.preset ||
    a.model !== b.model ||
    a.steps !== b.steps ||
    a.durationMs !== b.durationMs ||
    a.outputTokens !== b.outputTokens
  ) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

function readSnapshot(agentId: string, callId: string): CardStoreSnapshot {
  const entry = entries.get(agentId);
  if (entry === undefined) return EMPTY_SNAPSHOT;
  const card = entry.cards.get(callId);
  const unavailable = entry.unavailable;
  if (card === undefined && !unavailable) return EMPTY_SNAPSHOT;
  return { card, unavailable };
}

function syncChannelSnapshot(channel: CardChannel): boolean {
  const entry = entries.get(channel.agentId);
  const nextCard = entry?.cards.get(channel.callId);
  const nextUnavailable = Boolean(entry?.unavailable);
  const prev = channel.snapshot;
  if (prev.card === nextCard && prev.unavailable === nextUnavailable) {
    return false;
  }
  channel.snapshot =
    nextCard === undefined && !nextUnavailable
      ? EMPTY_SNAPSHOT
      : { card: nextCard, unavailable: nextUnavailable };
  return true;
}

function emitChannel(channel: CardChannel): void {
  if (channel.listeners.size === 0) return;
  for (const listener of [...channel.listeners]) {
    try {
      listener();
    } catch {
      /* isolate React subscriber errors */
    }
  }
}

function notifyCard(agentId: string, callId: string): void {
  const channel = cardChannels.get(channelKey(agentId, callId));
  if (channel === undefined) return;
  if (syncChannelSnapshot(channel)) {
    emitChannel(channel);
  }
}

function notifyAgent(agentId: string): void {
  const set = agentChannels.get(agentId);
  if (set === undefined || set.size === 0) return;
  for (const channel of [...set]) {
    if (syncChannelSnapshot(channel)) {
      emitChannel(channel);
    }
  }
}

function detachChannelIfUnused(channel: CardChannel): void {
  if (channel.listeners.size > 0) return;
  if (cardChannels.get(channel.key) === channel) {
    cardChannels.delete(channel.key);
  }
  const set = agentChannels.get(channel.agentId);
  if (set !== undefined) {
    set.delete(channel);
    if (set.size === 0) agentChannels.delete(channel.agentId);
  }
}

function getOrCreateCardChannel(agentId: string, callId: string): CardChannel {
  const key = channelKey(agentId, callId);
  const existing = cardChannels.get(key);
  if (existing !== undefined) {
    if (existing.listeners.size === 0) syncChannelSnapshot(existing);
    return existing;
  }
  const listeners = new Set<() => void>();
  const channel: CardChannel = {
    key,
    agentId,
    callId,
    listeners,
    snapshot: readSnapshot(agentId, callId),
    subscribe(listener: () => void): () => void {
      if (cardChannels.get(key) !== channel) {
        cardChannels.set(key, channel);
      }
      let set = agentChannels.get(agentId);
      if (set === undefined) {
        set = new Set();
        agentChannels.set(agentId, set);
      }
      set.add(channel);
      listeners.add(listener);
      syncChannelSnapshot(channel);
      return () => {
        listeners.delete(listener);
        detachChannelIfUnused(channel);
      };
    },
    getSnapshot(): CardStoreSnapshot {
      if (listeners.size === 0) {
        syncChannelSnapshot(channel);
      }
      return channel.snapshot;
    },
  };
  cardChannels.set(key, channel);
  return channel;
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
        notifyAgent(key);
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
    notifyCard(entry.agentId, callId);
    if (entry.cards.size <= MAX_CACHED_CARDS_PER_AGENT) break;
  }
}

function stopSubscription(entry: AgentLiveEntry): void {
  if (entry.retry !== undefined) clearTimeout(entry.retry);
  entry.retry = undefined;
  entry.failures = 0;
  const wasUnavailable = entry.unavailable;
  entry.unavailable = false;
  const controller = entry.controller;
  if (controller !== null) {
    entry.controller = null;
    controller.abort();
  }
  if (wasUnavailable) {
    notifyAgent(entry.agentId);
  }
}

function applyIncomingCards(entry: AgentLiveEntry, event: SubagentLiveEvent): void {
  const unavailableCleared = entry.unavailable;
  entry.unavailable = false;
  entry.failures = 0;
  const changedCallIds: string[] = [];
  for (const [callId, raw] of Object.entries(event.cards)) {
    if (callId === "") continue;
    const next: SubagentCardData = { ...(raw as DshSubagentMetadata) };
    const prev = entry.cards.get(callId);
    if (prev !== undefined && subagentCardEqual(prev, next)) continue;
    entry.cards.set(callId, next);
    changedCallIds.push(callId);
  }
  trimCards(entry);
  if (unavailableCleared) {
    // Clearing `unavailable` refreshes every subscribed card under this agent
    // (including the newly updated `callId`s) without waking other agents.
    notifyAgent(entry.agentId);
    return;
  }
  for (const callId of changedCallIds) {
    notifyCard(entry.agentId, callId);
  }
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
      notifyAgent(entry.agentId);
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
    cardChannels.clear();
    agentChannels.clear();
  };
}

/** Clear cached live cards and subscriptions (for deterministic offline tests). */
export function resetSubagentLiveStoreForTests(): void {
  boundClient = null;
  for (const entry of entries.values()) {
    stopSubscription(entry);
  }
  entries.clear();
  cardChannels.clear();
  agentChannels.clear();
}

/**
 * Subscribe to live server updates for a single `subagent` / `subagent_fork`
 * timeline card while it is `"running"`, merging settled status, report, and
 * observed metrics in place without duplicating the timeline row.
 *
 * Uses per-`(agentId, callId)` snapshot channels so an update to one card
 * never wakes unrelated cards (and settled historical cards incur zero
 * subscriptions).
 */
export function useLiveSubagentCard(
  agentId: string | undefined,
  callId: string | undefined,
  initial: SubagentCardData,
): SubagentCardData & { liveUnavailable?: boolean } {
  const normalizedAgentId = typeof agentId === "string" && agentId !== "" ? agentId : undefined;
  const normalizedCallId = typeof callId === "string" && callId !== "" ? callId : undefined;
  const channel =
    initial.status === "running" && normalizedAgentId !== undefined && normalizedCallId !== undefined
      ? getOrCreateCardChannel(normalizedAgentId, normalizedCallId)
      : null;

  const snapshot = useSyncExternalStore(
    channel === null ? noopSubscribe : channel.subscribe,
    channel === null ? getEmptySnapshot : channel.getSnapshot,
    channel === null ? getEmptySnapshot : channel.getSnapshot,
  );
  const cached = snapshot.card;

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

  return needsLive && snapshot.unavailable ? { ...effective, liveUnavailable: true } : effective;
}
