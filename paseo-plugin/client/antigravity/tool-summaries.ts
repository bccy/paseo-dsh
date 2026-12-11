/**
 * Zero-dependency client bridge & per-agent cache for Antigravity `run_command`
 * `toolSummary` lookup (`antigravity.tool_summaries` RPC).
 *
 * Kept free of `@getpaseo/plugin`, `zod`, and `@tanstack/react-query` so
 * `client/tool-call.tsx` keeps running under `harness/tool-call-check.cjs`'s
 * minimal React stub without requiring `react.createContext`.
 *
 * @module dsh-paseo/client/antigravity/tool-summaries
 */
import { useEffect, useRef, useState } from "react";

export interface AntigravityToolSummaries {
  byCommand: Record<string, string>;
  prefixes: Array<{ prefix: string; summary: string }>;
}

export type AntigravityToolSummariesReader = (agentId: string) => Promise<AntigravityToolSummaries>;

export interface ToolSummariesAppActiveBridge {
  isAppActiveNow: () => boolean;
  subscribeAppActive: (listener: (active: boolean) => void) => () => void;
}

interface AgentCacheEntry {
  data: AntigravityToolSummaries | null;
  fetchedAt: number;
  inflight: Promise<void> | null;
  pendingForce: boolean;
  /**
   * A refresh was requested while the app was backgrounded. The resume bridge
   * must run it once even when no running watcher is left (a `run_command`
   * that finished in the background settles its watcher, but its row still
   * needs the model-written summary).
   */
  pendingRefresh: boolean;
  listeners: Set<() => void>;
  runningWatchers: number;
  pollTimer: ReturnType<typeof setInterval> | null;
}

const STALE_MS = 1_500;
const RUNNING_POLL_MS = 1_500;
const SETTLED_RETRY_MS = 1_500;
const MAX_AGENT_ENTRIES = 40;

let activeReader: AntigravityToolSummariesReader | null = null;
let appActiveBridge: ToolSummariesAppActiveBridge | null = null;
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
  if (unsubscribeAppActiveBridge !== null || appActiveBridge === null || !hasAnyActiveWork()) return;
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
    // Snapshot before refreshing: `fetchSummaries` -> `getEntry` deletes and
    // re-inserts the touched entry to refresh its LRU position, and iterating a
    // live Map while it is being reordered can visit the same entries forever
    // (the P0 foreground-resume hang).
    for (const [agentId, entry] of Array.from(agentCache.entries())) {
      const pendingRefresh = entry.pendingRefresh;
      const force = entry.pendingForce;
      entry.pendingRefresh = false;
      entry.pendingForce = false;
      if (entry.runningWatchers > 0) {
        if (entry.pollTimer === null) {
          entry.pollTimer = setInterval(() => fetchSummaries(agentId, false), RUNNING_POLL_MS);
        }
        fetchSummaries(agentId, force);
        continue;
      }
      // A refresh deferred while backgrounded still has to run once, but a
      // finished tool must not resurrect a poll timer.
      if (pendingRefresh) fetchSummaries(agentId, force);
    }
    // Once deferred work is done and no watcher is left there is nothing to
    // listen for; releasing here keeps the bridge from staying attached after
    // a tool that finished in the background.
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

export function registerAntigravityToolSummariesReader(
  reader: AntigravityToolSummariesReader,
  visibility?: ToolSummariesAppActiveBridge,
): () => void {
  detachAppActiveBridge();
  activeReader = reader;
  appActiveBridge = visibility ?? null;
  ensureAppActiveBridgeSubscription();
  notifyReaderListeners();
  return () => {
    if (activeReader === reader) {
      activeReader = null;
      appActiveBridge = null;
      clearAgentCache();
      notifyReaderListeners();
    }
  };
}

function getEntry(agentId: string): AgentCacheEntry {
  let entry = agentCache.get(agentId);
  if (entry) {
    // Refresh LRU recency so active agents stay at the tail.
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

function summariesEqual(
  prev: AntigravityToolSummaries | null,
  next: AntigravityToolSummaries | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  const prevKeys = Object.keys(prev.byCommand);
  const nextKeys = Object.keys(next.byCommand);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (!Object.prototype.hasOwnProperty.call(next.byCommand, key)) return false;
    if (prev.byCommand[key] !== next.byCommand[key]) return false;
  }
  if (prev.prefixes.length !== next.prefixes.length) return false;
  for (let i = 0; i < prev.prefixes.length; i += 1) {
    if (
      prev.prefixes[i]!.prefix !== next.prefixes[i]!.prefix ||
      prev.prefixes[i]!.summary !== next.prefixes[i]!.summary
    ) {
      return false;
    }
  }
  return true;
}

function fetchSummaries(agentId: string, force = false): void {
  const reader = activeReader;
  if (!reader) return;
  const entry = getEntry(agentId);
  if (!isSummariesAppActive()) {
    // Backgrounded: remember the work instead of the old silent drop, and keep
    // the visibility bridge alive so the resume callback can run it. A tool
    // that finished in the background has already released its watcher.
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

function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

function matchSummary(summaries: AntigravityToolSummaries | null, command: string): string {
  if (!summaries) return "";
  const norm = normalizeCommand(command);
  if (!norm) return "";
  if (Object.prototype.hasOwnProperty.call(summaries.byCommand, norm)) {
    return summaries.byCommand[norm] ?? "";
  }
  let best = "";
  let bestLen = 0;
  for (const item of summaries.prefixes) {
    const p = item.prefix;
    if (p.length < 16) continue;
    if (norm.startsWith(p) && p.length > bestLen) {
      best = item.summary;
      bestLen = p.length;
    }
  }
  return best;
}

/**
 * Returns the model-written `toolSummary` for an Antigravity `run_command` row,
 * sharing one per-agent RPC fetch across every row in the session.
 * Returns `""` immediately when `enabled` is false or no live reader is registered.
 */
export function useAntigravityCommandSummary(
  agentId: string | undefined,
  command: string,
  status: string,
  rowKey: string,
  enabled: boolean,
): string {
  const eligible = enabled && typeof agentId === "string" && agentId !== "" && command !== "";
  const active = eligible && activeReader !== null;
  const [, setTick] = useState(0);
  const fetchedPhaseRef = useRef<string | null>(null);
  const retriedPhaseRef = useRef<string | null>(null);

  const cachedData = active ? (agentCache.get(agentId)?.data ?? null) : null;
  const summary = active ? matchSummary(cachedData, command) : "";
  const commandRef = useRef(command);
  const summaryRef = useRef(summary);
  commandRef.current = command;
  summaryRef.current = summary;

  useEffect(() => {
    if (!eligible) return undefined;
    const onReaderChange = () => setTick((n) => n + 1);
    readerListeners.add(onReaderChange);
    return () => {
      readerListeners.delete(onReaderChange);
    };
  }, [eligible]);

  useEffect(() => {
    if (!active) return undefined;
    const entry = getEntry(agentId);
    const onUpdate = () => {
      if (matchSummary(entry.data, commandRef.current) !== summaryRef.current) {
        setTick((n) => n + 1);
      }
    };
    entry.listeners.add(onUpdate);
    // Catch an in-flight fetch that settled between render and effect commit.
    onUpdate();
    return () => {
      entry.listeners.delete(onUpdate);
    };
  }, [active, agentId]);

  useEffect(() => {
    if (!active) {
      fetchedPhaseRef.current = null;
      retriedPhaseRef.current = null;
      return undefined;
    }
    const phaseKey = `${rowKey}:${status}`;
    if (summary !== "") {
      // If a repeated command hits an older exact entry while a new run is active,
      // perform one staleness-gated refresh per running phase without polling.
      if (status === "running" && fetchedPhaseRef.current !== phaseKey) {
        fetchedPhaseRef.current = phaseKey;
        fetchSummaries(agentId, false);
      }
      return undefined;
    }
    if (fetchedPhaseRef.current !== phaseKey) {
      fetchedPhaseRef.current = phaseKey;
      fetchSummaries(agentId, false);
    }
    if (status === "running") {
      return retainRunningPoll(agentId);
    }
    if (retriedPhaseRef.current !== phaseKey) {
      retriedPhaseRef.current = phaseKey;
      const timer = setTimeout(() => fetchSummaries(agentId, true), SETTLED_RETRY_MS);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [active, agentId, command, status, rowKey, summary]);

  return summary;
}
