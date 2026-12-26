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
  fetchVersion: number;
  inflight: Promise<void> | null;
  pendingForce: boolean;
  pendingRefresh: boolean;
  listeners: Set<() => void>;
  settleListeners: Set<() => void>;
  runningWatchers: number;
  pollTimer: ReturnType<typeof setInterval> | null;
}

const STALE_MS = 1_500;
const RUNNING_POLL_MS = 1_500;
const SETTLED_RETRY_MS = 1_500;
const MAX_AGENT_ENTRIES = 40;
const STORAGE_KEY = "dsh-paseo:claude-cmd-desc:v1";
const MAX_PERSISTED_CALLS = 300;
const MAX_PERSISTED_DESC_CHARS = 160;

let activeReader: ClaudeToolSummariesClientReader | null = null;
let readerGeneration = 0;
let appActiveBridge: ClaudeSummariesAppActiveBridge | null = null;
let unsubscribeAppActiveBridge: (() => void) | null = null;
const readerListeners = new Set<() => void>();
const agentCache = new Map<string, AgentCacheEntry>();
const persistedCallSummaries = new Map<string, string>();
let storageLoaded = false;
let storageSaveTimer: ReturnType<typeof setTimeout> | null = null;

interface MinimalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getBrowserStorage(): MinimalStorage | null {
  try {
    const storage = (globalThis as { localStorage?: unknown }).localStorage as MinimalStorage | undefined;
    if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
      return storage;
    }
  } catch {
    // Restricted storage environment (e.g. private browsing / iOS native).
  }
  return null;
}

function ensureStorageHydrated(): void {
  if (storageLoaded) return;
  storageLoaded = true;
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    const sliced = parsed.slice(-MAX_PERSISTED_CALLS);
    for (const entry of sliced) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string"
      ) {
        const id = entry[0].trim();
        const desc = entry[1].trim();
        if (id !== "" && desc !== "" && desc.length <= MAX_PERSISTED_DESC_CHARS) {
          persistedCallSummaries.set(id, desc);
        }
      }
    }
  } catch {
    // Ignore malformed persisted cache.
  }
}

function scheduleStoragePersist(): void {
  const storage = getBrowserStorage();
  if (!storage || storageSaveTimer !== null) return;
  storageSaveTimer = setTimeout(() => {
    storageSaveTimer = null;
    try {
      const entries = [...persistedCallSummaries.entries()].slice(-MAX_PERSISTED_CALLS);
      storage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // Ignore storage quota errors.
    }
  }, 500);
  (storageSaveTimer as { unref?: () => void } | null)?.unref?.();
}

function rememberPersistedSummaries(byCallId: Record<string, string>): void {
  let changed = false;
  for (const [rawId, rawDesc] of Object.entries(byCallId)) {
    const id = rawId.trim();
    const desc = rawDesc.trim();
    if (id === "" || desc === "" || desc.length > MAX_PERSISTED_DESC_CHARS) continue;
    if (persistedCallSummaries.get(id) === desc) continue;
    persistedCallSummaries.delete(id);
    persistedCallSummaries.set(id, desc);
    changed = true;
  }
  if (!changed) return;
  while (persistedCallSummaries.size > MAX_PERSISTED_CALLS) {
    const oldest = persistedCallSummaries.keys().next().value;
    if (oldest === undefined) break;
    persistedCallSummaries.delete(oldest);
  }
  scheduleStoragePersist();
}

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
  ensureStorageHydrated();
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
    fetchVersion: 0,
    inflight: null,
    pendingForce: false,
    pendingRefresh: false,
    listeners: new Set(),
    settleListeners: new Set(),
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

function notifyEntryListeners(entry: AgentCacheEntry): void {
  for (const listener of Array.from(entry.listeners)) listener();
}

function notifySettleListeners(entry: AgentCacheEntry): void {
  for (const listener of Array.from(entry.settleListeners)) listener();
}

/**
 * Triggers a deduplicated per-agent fetch of Claude `Bash` descriptions.
 * Returns `true` when an RPC is currently in flight (new or existing), or
 * `false` when skipped (no reader, backgrounded, or within `STALE_MS`).
 */
function fetchSummaries(agentId: string, force = false): boolean {
  const reader = activeReader;
  if (!reader) return false;
  const entry = getEntry(agentId);
  if (!isSummariesAppActive()) {
    entry.pendingRefresh = true;
    if (force) entry.pendingForce = true;
    ensureAppActiveBridgeSubscription();
    return false;
  }
  if (entry.inflight) {
    if (force) entry.pendingForce = true;
    return true;
  }
  if (!force && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < STALE_MS) return false;

  entry.pendingForce = false;
  entry.pendingRefresh = false;

  const finish = (nextData: ClaudeToolSummariesClientData | null) => {
    if (activeReader !== reader) return;
    entry.fetchedAt = Date.now();
    entry.fetchVersion += 1;
    const dataChanged = nextData !== null && !summariesEqual(entry.data, nextData);
    if (dataChanged) {
      entry.data = nextData;
      rememberPersistedSummaries(nextData.byCallId);
    }
    entry.inflight = null;
    if (entry.pendingForce) {
      entry.pendingForce = false;
      fetchSummaries(agentId, true);
    }
    if (dataChanged) {
      notifyEntryListeners(entry);
    }
    if (entry.inflight === null && !entry.pendingForce && entry.settleListeners.size > 0) {
      notifySettleListeners(entry);
    }
  };

  entry.inflight = reader(agentId).then(
    (data) => finish(data),
    () => finish(null),
  );
  return true;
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
  const id = callId.trim();
  if (id === "") return "";
  if (summaries && Object.prototype.hasOwnProperty.call(summaries.byCallId, id)) {
    return summaries.byCallId[id] ?? "";
  }
  ensureStorageHydrated();
  return persistedCallSummaries.get(id) ?? "";
}

export interface ClaudeCommandSummaryState {
  readonly summary: string;
  /**
   * True while a registered reader is still completing its initial lookup for
   * this `callId` (unmatched, foreground-active, and no fetch has settled yet).
   */
  readonly pending: boolean;
}

/**
 * Returns the model-written `description` for a Claude Code `Bash` row along
 * with whether the initial per-agent transcript lookup is still in flight.
 */
export function useClaudeCommandSummaryState(
  agentId: string | undefined,
  callId: string,
  status: string,
  rowKey: string,
  enabled: boolean,
): ClaudeCommandSummaryState {
  const eligible =
    enabled &&
    typeof agentId === "string" &&
    agentId.trim() !== "" &&
    callId.trim() !== "";
  const activeAgentId = eligible ? agentId!.trim() : "";
  const [, setVersion] = useState(0);
  const [settledSig, setSettledSig] = useState<string>("");
  const retriedRowRef = useRef<string>("");

  const currentGen = readerGeneration;
  const hasReader = activeReader !== null;
  const currentEntry = activeAgentId && hasReader ? agentCache.get(activeAgentId) : undefined;
  const currentData = currentEntry?.data ?? null;
  const matched = activeAgentId && hasReader ? matchSummary(currentData, callId) : "";
  const rowSig = activeAgentId && hasReader ? `${currentGen}\0${activeAgentId}\0${callId.trim()}` : "";

  const mountRef = useRef<{ rowSig: string; fetchVersion: number; settled: boolean }>({
    rowSig: "",
    fetchVersion: 0,
    settled: false,
  });
  if (mountRef.current.rowSig !== rowSig) {
    mountRef.current = {
      rowSig,
      fetchVersion: currentEntry?.fetchVersion ?? 0,
      settled: matched !== "" || !hasReader || rowSig === "",
    };
  } else if (
    !mountRef.current.settled &&
    (matched !== "" ||
      settledSig === rowSig ||
      (currentEntry !== undefined &&
        currentEntry.fetchVersion > mountRef.current.fetchVersion &&
        currentEntry.inflight === null &&
        !currentEntry.pendingForce))
  ) {
    // Latch settled monotonically per `rowSig` so later 1.5s polls, settled
    // retries, or sibling force fetches never flip `pending` back to `true`.
    mountRef.current.settled = true;
  }

  const lastMatchedRef = useRef<string>(matched);
  lastMatchedRef.current = matched;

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
    const onEntryChange = () => {
      const nextMatch = matchSummary(entry.data, callId);
      if (nextMatch !== lastMatchedRef.current) {
        if (nextMatch !== "") mountRef.current.settled = true;
        setVersion((v) => v + 1);
      }
    };
    entry.listeners.add(onEntryChange);

    const onSettle = () => {
      if (mountRef.current.settled) {
        entry.settleListeners.delete(onSettle);
        return;
      }
      if (
        entry.fetchVersion > mountRef.current.fetchVersion &&
        entry.inflight === null &&
        !entry.pendingForce
      ) {
        mountRef.current.settled = true;
        entry.settleListeners.delete(onSettle);
        setSettledSig(rowSig);
        setVersion((v) => v + 1);
      }
    };
    if (!mountRef.current.settled) {
      entry.settleListeners.add(onSettle);
    }

    // Reconcile any RPC that settled between render and effect commit.
    const latestMatch = matchSummary(entry.data, callId);
    if (latestMatch !== matched) {
      if (latestMatch !== "") mountRef.current.settled = true;
      entry.settleListeners.delete(onSettle);
      setVersion((v) => v + 1);
    } else if (!latestMatch) {
      const startedOrInflight = fetchSummaries(activeAgentId, entry.data !== null);
      if (!startedOrInflight && rowSig !== "") {
        mountRef.current.settled = true;
        entry.settleListeners.delete(onSettle);
        setSettledSig(rowSig);
      }
    }

    return () => {
      readerListeners.delete(onReaderChange);
      entry.listeners.delete(onEntryChange);
      entry.settleListeners.delete(onSettle);
    };
  }, [activeAgentId, callId, currentGen, hasReader, rowSig]);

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

  const pending =
    eligible &&
    hasReader &&
    matched === "" &&
    isSummariesAppActive() &&
    !mountRef.current.settled;

  return { summary: matched, pending };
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
  return useClaudeCommandSummaryState(agentId, callId, status, rowKey, enabled).summary;
}

/** Test-only reset helper. */
export function __resetClaudeToolSummariesForTests(): void {
  activeReader = null;
  readerGeneration += 1;
  appActiveBridge = null;
  clearAgentCache();
  persistedCallSummaries.clear();
  storageLoaded = false;
  if (storageSaveTimer !== null) {
    clearTimeout(storageSaveTimer);
    storageSaveTimer = null;
  }
  notifyReaderListeners();
}
