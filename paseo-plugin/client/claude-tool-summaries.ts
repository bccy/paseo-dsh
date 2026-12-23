/**
 * Zero-dependency client bridge & per-agent cache for Claude Code `Bash`
 * `description` lookup (`claude.tool_summaries` RPC).
 *
 * Kept free of `@getpaseo/plugin`, `zod`, and `@tanstack/react-query` so
 * `client/tool-call.tsx` keeps running under `harness/tool-call-check.cjs`'s
 * minimal React stub.
 *
 * @module dsh-paseo/client/claude-tool-summaries
 */
import { useEffect, useRef, useState } from "react";

export interface ClaudeToolSummariesClientData {
  byCallId: Record<string, string>;
}

export type ClaudeToolSummariesClientReader = (
  agentId: string,
) => Promise<ClaudeToolSummariesClientData>;

export interface ClaudeSummariesAppActiveBridge {
  isAppActiveNow: () => boolean;
  subscribeAppActive: (listener: (active: boolean) => void) => () => void;
}

interface AgentCacheEntry {
  data: ClaudeToolSummariesClientData | null;
  fetchedAt: number;
  inflight: Promise<void> | null;
  pendingForce: boolean;
  pendingRefresh: boolean;
  listeners: Set<() => void>;
  runningWatchers: number;
  pollTimer: ReturnType<typeof setInterval> | null;
}

const STALE_MS = 1_500;
const RUNNING_POLL_MS = 1_500;
const SETTLED_RETRY_MS = 1_500;
const MAX_AGENT_ENTRIES = 40;

let activeReader: ClaudeToolSummariesClientReader | null = null;
let readerGeneration = 0;
let appActiveBridge: ClaudeSummariesAppActiveBridge | null = null;
let unsubscribeAppActiveBridge: (() => void) | null = null;
const readerListeners = new Set<() => void>();
const agentCache = new Map<string, AgentCacheEntry>();

function isSummariesAppActive(): boolean {
  return appActiveBridge ? appActiveBridge.isAppActiveNow() : true;
}

function detachAppActiveBridge(): void {
  if (unsubscribeAppActiveBridge !== null) {
    const detach = unsubscribeAppActiveBridge;
    unsubscribeAppActiveBridge = null;
    detach();
  }
}

function hasAnyActiveWork(): boolean {
  for (const entry of agentCache.values()) {
    if (entry.runningWatchers > 0 || entry.pendingRefresh) return true;
  }
  return false;
}

function ensureAppActiveBridgeSubscription(): void {
  if (
    unsubscribeAppActiveBridge !== null ||
    appActiveBridge === null ||
    activeReader === null ||
    !hasAnyActiveWork()
  ) {
    return;
  }
  unsubscribeAppActiveBridge = appActiveBridge.subscribeAppActive((active) => {
    if (!active) {
      for (const entry of agentCache.values()) {
        if (entry.pollTimer !== null) {
          clearInterval(entry.pollTimer);
          entry.pollTimer = null;
        }
      }
      return;
    }
    for (const [agentId, entry] of Array.from(agentCache.entries())) {
      const pendingRefresh = entry.pendingRefresh;
      const force = entry.pendingForce;
      entry.pendingRefresh = false;
      entry.pendingForce = false;
      if (entry.runningWatchers > 0 && activeReader !== null) {
        if (entry.pollTimer === null) {
          entry.pollTimer = setInterval(() => fetchSummaries(agentId, false), RUNNING_POLL_MS);
        }
        fetchSummaries(agentId, force);
        continue;
      }
      if (pendingRefresh && activeReader !== null) fetchSummaries(agentId, force);
    }
    if (!hasAnyActiveWork()) detachAppActiveBridge();
  });
}

function notifyReaderListeners(): void {
  for (const listener of Array.from(readerListeners)) listener();
}

function clearAgentCache(): void {
  detachAppActiveBridge();
  for (const entry of agentCache.values()) {
    if (entry.pollTimer !== null) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
    entry.runningWatchers = 0;
    entry.pendingRefresh = false;
    entry.pendingForce = false;
  }
  agentCache.clear();
}

export function registerClaudeToolSummariesReader(
  reader: ClaudeToolSummariesClientReader,
  visibility?: ClaudeSummariesAppActiveBridge,
): () => void {
  clearAgentCache();
  activeReader = reader;
  readerGeneration += 1;
  appActiveBridge = visibility ?? null;
  ensureAppActiveBridgeSubscription();
  notifyReaderListeners();
  return () => {
    if (activeReader === reader) {
      activeReader = null;
      readerGeneration += 1;
      appActiveBridge = null;
      clearAgentCache();
      notifyReaderListeners();
    }
  };
}

function getEntry(agentId: string): AgentCacheEntry {
  let entry = agentCache.get(agentId);
  if (entry) {
    agentCache.delete(agentId);
    agentCache.set(agentId, entry);
    return entry;
  }
  entry = {
    data: null,
    fetchedAt: 0,
    inflight: null,
    pendingForce: false,
    pendingRefresh: false,
    listeners: new Set(),
    runningWatchers: 0,
    pollTimer: null,
  };
  agentCache.set(agentId, entry);
  if (agentCache.size > MAX_AGENT_ENTRIES) {
    for (const [candidateId, candidate] of agentCache) {
      if (agentCache.size <= MAX_AGENT_ENTRIES) break;
      if (candidateId === agentId) continue;
      if (candidate.listeners.size > 0 || candidate.runningWatchers > 0) continue;
      if (candidate.pollTimer !== null) {
        clearInterval(candidate.pollTimer);
        candidate.pollTimer = null;
      }
      agentCache.delete(candidateId);
    }
  }
  return entry;
}

function recordEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function summariesEqual(
  prev: ClaudeToolSummariesClientData | null,
  next: ClaudeToolSummariesClientData | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return recordEqual(prev.byCallId, next.byCallId);
}

function fetchSummaries(agentId: string, force = false): void {
  const reader = activeReader;
  if (!reader) return;
  const entry = getEntry(agentId);
  if (!isSummariesAppActive()) {
    entry.pendingRefresh = true;
    if (force) entry.pendingForce = true;
    ensureAppActiveBridgeSubscription();
    return;
  }
  if (entry.inflight) {
    if (force) entry.pendingForce = true;
    return;
  }
  if (!force && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < STALE_MS) return;

  entry.pendingForce = false;
  entry.pendingRefresh = false;
  entry.inflight = reader(agentId)
    .then((data) => {
      if (activeReader !== reader) return;
      entry.fetchedAt = Date.now();
      if (summariesEqual(entry.data, data)) return;
      entry.data = data;
      for (const listener of Array.from(entry.listeners)) listener();
    })
    .catch(() => {
      if (activeReader !== reader) return;
      entry.fetchedAt = Date.now();
    })
    .finally(() => {
      entry.inflight = null;
      if (entry.pendingForce && activeReader === reader) {
        entry.pendingForce = false;
        fetchSummaries(agentId, true);
      }
    });
}

function retainRunningPoll(agentId: string): () => void {
  if (activeReader === null) return () => {};
  const entry = getEntry(agentId);
  entry.runningWatchers += 1;
  ensureAppActiveBridgeSubscription();
  if (entry.pollTimer === null && isSummariesAppActive()) {
    entry.pollTimer = setInterval(() => fetchSummaries(agentId, false), RUNNING_POLL_MS);
  }
  return () => {
    entry.runningWatchers = Math.max(0, entry.runningWatchers - 1);
    if (entry.runningWatchers === 0 && entry.pollTimer !== null) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
    if (!hasAnyActiveWork()) detachAppActiveBridge();
  };
}

function matchSummary(
  summaries: ClaudeToolSummariesClientData | null,
  callId: string,
): string {
  if (!summaries) return "";
  const id = callId.trim();
  if (id !== "" && Object.prototype.hasOwnProperty.call(summaries.byCallId, id)) {
    return summaries.byCallId[id] ?? "";
  }
  return "";
}

/**
 * Returns the model-written `description` for a Claude Code `Bash` row,
 * matched strictly by `callId` and sharing one per-agent RPC fetch across rows.
 */
export function useClaudeCommandSummary(
  agentId: string | undefined,
  callId: string,
  status: string,
  rowKey: string,
  enabled: boolean,
): string {
  const eligible =
    enabled &&
    typeof agentId === "string" &&
    agentId.trim() !== "" &&
    callId.trim() !== "";
  const activeAgentId = eligible ? agentId!.trim() : "";
  const [, setVersion] = useState(0);
  const retriedRowRef = useRef<string>("");

  const currentGen = readerGeneration;
  const hasReader = activeReader !== null;
  const currentData = activeAgentId && hasReader ? (agentCache.get(activeAgentId)?.data ?? null) : null;
  const matched = activeAgentId && hasReader ? matchSummary(currentData, callId) : "";

  useEffect(() => {
    if (!activeAgentId) return undefined;
    const onReaderChange = () => {
      setVersion((v) => v + 1);
    };
    readerListeners.add(onReaderChange);

    if (!activeReader) {
      return () => {
        readerListeners.delete(onReaderChange);
      };
    }

    const entry = getEntry(activeAgentId);
    const onEntryChange = () => setVersion((v) => v + 1);
    entry.listeners.add(onEntryChange);

    // Reconcile any RPC that settled between render and effect commit.
    const latestMatch = matchSummary(entry.data, callId);
    if (latestMatch !== matched) {
      setVersion((v) => v + 1);
    } else if (!latestMatch) {
      fetchSummaries(activeAgentId, entry.data !== null);
    }

    return () => {
      readerListeners.delete(onReaderChange);
      entry.listeners.delete(onEntryChange);
    };
  }, [activeAgentId, callId, currentGen, hasReader]);

  useEffect(() => {
    if (!activeAgentId || !hasReader || matched !== "") return undefined;
    if (status === "running") {
      return retainRunningPoll(activeAgentId);
    }
    if (retriedRowRef.current === `${currentGen}:${rowKey}`) return undefined;
    retriedRowRef.current = `${currentGen}:${rowKey}`;
    const timer = setTimeout(() => {
      if (activeReader) fetchSummaries(activeAgentId, true);
    }, SETTLED_RETRY_MS);
    return () => clearTimeout(timer);
  }, [activeAgentId, hasReader, currentGen, matched, status, rowKey]);

  return matched;
}
