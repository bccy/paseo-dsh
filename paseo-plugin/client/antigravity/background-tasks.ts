/**
 * Zero-dependency client bridge & per-agent cache for Antigravity active
 * background `run_command` tasks (`antigravity.background_tasks` RPC).
 *
 * Kept free of `@getpaseo/plugin`, `zod`, and `@tanstack/react-query` so
 * `client/tool-call.tsx` keeps running under `harness/tool-call-check.cjs`'s
 * minimal React stub without requiring `react.createContext`.
 *
 * Shared by both `BackgroundTasksFooter` (pinned below the latest assistant
 * prompt and above Paseo's turn status) and `InlineToolCall` (keeping the
 * matching `run_command` row's blue running badge alive and surfacing live
 * tail logs), so each active agent uses a single deduplicated RPC poll.
 *
 * @module dsh-paseo/client/antigravity/background-tasks
 */
import { useEffect, useRef, useState } from "react";

export interface AntigravityBackgroundTaskProgress {
  passed?: number;
  failed?: number;
  total?: number;
  percent?: number;
  label?: string;
}

export interface AntigravityBackgroundTask {
  taskId: string;
  command: string;
  summary: string | null;
  startedAt: string | null;
  updatedAtMs: number | null;
  logBytes: number;
  latestLine: string | null;
  tail: string;
  progress: AntigravityBackgroundTaskProgress | null;
}

export interface AntigravityBackgroundTaskOutcome {
  taskId: string;
  outcome: "completed" | "failed" | "canceled";
  finishedAt: string | null;
}

export interface AntigravityBackgroundTasksSnapshot {
  conversationId: string | null;
  tasks: AntigravityBackgroundTask[];
  recentOutcomes?: AntigravityBackgroundTaskOutcome[];
}

export type AntigravityBackgroundTasksReader = (
  agentId: string,
) => Promise<AntigravityBackgroundTasksSnapshot>;

export interface BackgroundTasksAppActiveBridge {
  isAppActiveNow: () => boolean;
  subscribeAppActive: (listener: (active: boolean) => void) => () => void;
}

interface AgentTasksEntry {
  data: AntigravityBackgroundTasksSnapshot | null;
  fetchedAt: number;
  inflight: Promise<void> | null;
  pendingForce: boolean;
  pendingRefresh: boolean;
  listeners: Set<() => void>;
  activeWatchers: number;
  consecutiveErrors: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
}

const ACTIVE_POLL_MS = 1_500;
const WATCH_POLL_MS = 2_500;
const STALE_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;
const MAX_CONSECUTIVE_ERRORS_BEFORE_CLEAR = 3;
const MAX_AGENT_ENTRIES = 40;
const EMPTY_TASKS: readonly AntigravityBackgroundTask[] = [];
const EMPTY_OUTCOMES: readonly AntigravityBackgroundTaskOutcome[] = [];
const EMPTY_SNAPSHOT: AntigravityBackgroundTasksSnapshot = {
  conversationId: null,
  tasks: [],
  recentOutcomes: [],
};
const BODY_TASK_ID_RE = /task id:\s*([^\s\r\n]+)/i;

let activeReader: AntigravityBackgroundTasksReader | null = null;
let appActiveBridge: BackgroundTasksAppActiveBridge | null = null;
let unsubscribeAppActiveBridge: (() => void) | null = null;
const readerListeners = new Set<() => void>();
const agentCache = new Map<string, AgentTasksEntry>();
const replyActivitySeq = new Map<string, number>();
const replyActivityListeners = new Map<string, Set<() => void>>();
const seenRunningToolIds = new Map<string, Set<string>>();
const MAX_SEEN_TOOL_IDS_PER_AGENT = 120;

function evictIdleReplyActivity(): void {
  if (replyActivitySeq.size <= MAX_AGENT_ENTRIES) return;
  for (const candidate of Array.from(replyActivitySeq.keys())) {
    if (replyActivitySeq.size <= MAX_AGENT_ENTRIES) break;
    if (replyActivityListeners.has(candidate)) continue;
    replyActivitySeq.delete(candidate);
    seenRunningToolIds.delete(candidate);
  }
}

function bumpReplyActivity(agentId: string): void {
  if (!agentId) return;
  const next = (replyActivitySeq.get(agentId) ?? 0) + 1;
  replyActivitySeq.delete(agentId);
  replyActivitySeq.set(agentId, next);
  evictIdleReplyActivity();
  const listeners = replyActivityListeners.get(agentId);
  if (listeners) {
    for (const listener of Array.from(listeners)) listener();
  }
}

/**
 * Signals that the model started outputting a reply on `agentId`, allowing any
 * settled background-task footer to dismiss right as text begins streaming.
 */
export function notifyAntigravityReplyActivity(agentId: string | undefined): void {
  if (typeof agentId !== "string" || agentId === "") return;
  bumpReplyActivity(agentId);
}

/**
 * Signals that a newly started running tool call arrived on `agentId`.
 * Deduplicates by `callId` so status updates on an already-running command do
 * not dismiss a settled background-task footer, while a brand-new follow-up
 * tool (e.g. `edit_file` after a failed test) dismisses it cleanly.
 */
export function notifyAntigravityToolActivity(
  agentId: string | undefined,
  callId: string | undefined,
): void {
  if (typeof agentId !== "string" || agentId === "") return;
  if (typeof callId === "string" && callId !== "") {
    let seen = seenRunningToolIds.get(agentId);
    if (!seen) {
      seen = new Set<string>();
      seenRunningToolIds.set(agentId, seen);
    }
    if (seen.has(callId)) return;
    seen.add(callId);
    if (seen.size > MAX_SEEN_TOOL_IDS_PER_AGENT) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }
  bumpReplyActivity(agentId);
}

/** Subscribes to per-agent reply/new-tool activity sequence numbers. */
export function useAntigravityReplyActivitySeq(
  agentId: string | undefined,
  enabled: boolean,
): number {
  const active = enabled && typeof agentId === "string" && agentId !== "";
  const [, setTick] = useState(0);
  const renderedSeq = active ? (replyActivitySeq.get(agentId) ?? 0) : 0;
  const renderedSeqRef = useRef(renderedSeq);
  renderedSeqRef.current = renderedSeq;

  useEffect(() => {
    if (!active) return undefined;
    let listeners = replyActivityListeners.get(agentId);
    if (!listeners) {
      listeners = new Set();
      replyActivityListeners.set(agentId, listeners);
    }
    const onBump = () => setTick((n) => n + 1);
    listeners.add(onBump);
    if ((replyActivitySeq.get(agentId) ?? 0) !== renderedSeqRef.current) {
      onBump();
    }
    return () => {
      const current = replyActivityListeners.get(agentId);
      if (!current) return;
      current.delete(onBump);
      if (current.size === 0) {
        replyActivityListeners.delete(agentId);
        evictIdleReplyActivity();
      }
    };
  }, [active, agentId]);

  return renderedSeq;
}

function isTasksAppActive(): boolean {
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
    if (entry.activeWatchers > 0 || entry.pendingRefresh) {
      return true;
    }
  }
  return false;
}

function clearEntryTimer(entry: AgentTasksEntry): void {
  if (entry.pollTimer !== null) {
    clearTimeout(entry.pollTimer);
    entry.pollTimer = null;
  }
}

function nextPollDelayMs(entry: AgentTasksEntry): number {
  const hasTasks = (entry.data?.tasks.length ?? 0) > 0;
  const base = hasTasks ? ACTIVE_POLL_MS : WATCH_POLL_MS;
  if (entry.consecutiveErrors <= 0) return base;
  return Math.min(MAX_BACKOFF_MS, 2_000 * 2 ** Math.min(entry.consecutiveErrors - 1, 3));
}

function scheduleNextPoll(agentId: string, entry: AgentTasksEntry): void {
  clearEntryTimer(entry);
  if (activeReader === null || entry.activeWatchers <= 0 || !isTasksAppActive()) return;
  const delay = nextPollDelayMs(entry);
  entry.pollTimer = setTimeout(() => {
    entry.pollTimer = null;
    if (!isTasksAppActive()) {
      entry.pendingRefresh = true;
      ensureAppActiveBridgeSubscription();
      return;
    }
    fetchTasks(agentId, true);
  }, delay);
}

function ensureAppActiveBridgeSubscription(): void {
  if (unsubscribeAppActiveBridge !== null || appActiveBridge === null || !hasAnyActiveWork()) return;
  unsubscribeAppActiveBridge = appActiveBridge.subscribeAppActive((active) => {
    if (!active) {
      for (const entry of agentCache.values()) {
        clearEntryTimer(entry);
      }
      return;
    }
    // Snapshot entries before refreshing so LRU Map reordering cannot loop forever.
    for (const [agentId, entry] of Array.from(agentCache.entries())) {
      const pendingRefresh = entry.pendingRefresh;
      const force = entry.pendingForce;
      entry.pendingRefresh = false;
      entry.pendingForce = false;
      if (entry.activeWatchers > 0) {
        fetchTasks(agentId, true);
        continue;
      }
      if (pendingRefresh) {
        fetchTasks(agentId, force || true);
      }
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
    clearEntryTimer(entry);
    entry.activeWatchers = 0;
    entry.pendingRefresh = false;
    entry.pendingForce = false;
    entry.consecutiveErrors = 0;
  }
  agentCache.clear();
  replyActivitySeq.clear();
  seenRunningToolIds.clear();
}

export function registerAntigravityBackgroundTasksReader(
  reader: AntigravityBackgroundTasksReader,
  visibility?: BackgroundTasksAppActiveBridge,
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

function getEntry(agentId: string): AgentTasksEntry {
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
    activeWatchers: 0,
    consecutiveErrors: 0,
    pollTimer: null,
  };
  agentCache.set(agentId, entry);
  if (agentCache.size > MAX_AGENT_ENTRIES) {
    for (const [candidateId, candidate] of agentCache) {
      if (agentCache.size <= MAX_AGENT_ENTRIES) break;
      if (candidateId === agentId) continue;
      if (candidate.listeners.size > 0 || candidate.activeWatchers > 0) continue;
      clearEntryTimer(candidate);
      agentCache.delete(candidateId);
    }
  }
  return entry;
}

function progressEqual(
  a: AntigravityBackgroundTaskProgress | null,
  b: AntigravityBackgroundTaskProgress | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.passed === b.passed &&
    a.failed === b.failed &&
    a.total === b.total &&
    a.percent === b.percent &&
    a.label === b.label
  );
}

function outcomesEqual(
  a: readonly AntigravityBackgroundTaskOutcome[] | undefined,
  b: readonly AntigravityBackgroundTaskOutcome[] | undefined,
): boolean {
  const listA = a ?? EMPTY_OUTCOMES;
  const listB = b ?? EMPTY_OUTCOMES;
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const x = listA[i]!;
    const y = listB[i]!;
    if (x.taskId !== y.taskId || x.outcome !== y.outcome || x.finishedAt !== y.finishedAt) {
      return false;
    }
  }
  return true;
}

function snapshotsEqual(
  prev: AntigravityBackgroundTasksSnapshot | null,
  next: AntigravityBackgroundTasksSnapshot | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (prev.conversationId !== next.conversationId) return false;
  if (prev.tasks.length !== next.tasks.length) return false;
  if (!outcomesEqual(prev.recentOutcomes, next.recentOutcomes)) return false;
  for (let i = 0; i < prev.tasks.length; i += 1) {
    const a = prev.tasks[i]!;
    const b = next.tasks[i]!;
    if (
      a.taskId !== b.taskId ||
      a.command !== b.command ||
      a.summary !== b.summary ||
      a.startedAt !== b.startedAt ||
      a.updatedAtMs !== b.updatedAtMs ||
      a.logBytes !== b.logBytes ||
      a.latestLine !== b.latestLine ||
      a.tail !== b.tail ||
      !progressEqual(a.progress, b.progress)
    ) {
      return false;
    }
  }
  return true;
}

function fetchTasks(agentId: string, force = false): void {
  const reader = activeReader;
  if (!reader) return;
  const entry = getEntry(agentId);
  if (!isTasksAppActive()) {
    entry.pendingRefresh = true;
    if (force) entry.pendingForce = true;
    ensureAppActiveBridgeSubscription();
    return;
  }
  if (entry.inflight) {
    if (force) entry.pendingForce = true;
    return;
  }
  if (!force && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < STALE_MS) {
    scheduleNextPoll(agentId, entry);
    return;
  }

  clearEntryTimer(entry);
  entry.pendingForce = false;
  entry.pendingRefresh = false;
  entry.inflight = reader(agentId)
    .then((data) => {
      if (activeReader !== reader) return;
      entry.fetchedAt = Date.now();
      entry.consecutiveErrors = 0;
      if (!snapshotsEqual(entry.data, data)) {
        entry.data = data;
        for (const listener of Array.from(entry.listeners)) listener();
      }
    })
    .catch(() => {
      if (activeReader !== reader) return;
      entry.fetchedAt = Date.now();
      entry.consecutiveErrors += 1;
      // Clear stale live tasks after repeated RPC failures instead of pinning outdated progress.
      if (
        entry.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS_BEFORE_CLEAR &&
        (entry.data?.tasks.length ?? 0) > 0
      ) {
        entry.data = EMPTY_SNAPSHOT;
        for (const listener of Array.from(entry.listeners)) listener();
      }
    })
    .finally(() => {
      entry.inflight = null;
      if (activeReader !== reader) return;
      if (entry.pendingForce) {
        entry.pendingForce = false;
        fetchTasks(agentId, true);
        return;
      }
      if (entry.activeWatchers > 0) {
        scheduleNextPoll(agentId, entry);
      } else if (!hasAnyActiveWork()) {
        detachAppActiveBridge();
      }
    });
}

function retainActiveWatch(agentId: string): () => void {
  const entry = getEntry(agentId);
  entry.activeWatchers += 1;
  ensureAppActiveBridgeSubscription();
  fetchTasks(agentId, false);
  return () => {
    entry.activeWatchers = Math.max(0, entry.activeWatchers - 1);
    if (entry.activeWatchers === 0) {
      clearEntryTimer(entry);
    }
    if (!hasAnyActiveWork()) detachAppActiveBridge();
  };
}

function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

function shortTaskSuffix(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return (slash >= 0 ? taskId.slice(slash + 1) : taskId).trim().toLowerCase();
}

/**
 * Matches a Paseo `run_command` timeline row against currently active
 * background tasks:
 * 1. If `body` carries an explicit `task id: ...`, match strictly by task id
 *    (returning `null` when that task is no longer active — never falling back
 *    to another task with a similar command).
 * 2. Without an explicit task id, match by normalized command ONLY when there
 *    is a unique unambiguous candidate (prefix fallback requires both commands
 *    to be at least 16 chars so short foreground commands never collide).
 */
export function matchBackgroundTaskForCommand(
  tasks: readonly AntigravityBackgroundTask[],
  command: string,
  body = "",
): AntigravityBackgroundTask | null {
  if (tasks.length === 0) return null;
  const idMatch = BODY_TASK_ID_RE.exec(body)?.[1]?.trim();
  if (idMatch) {
    const targetShort = shortTaskSuffix(idMatch);
    for (const task of tasks) {
      if (task.taskId === idMatch || shortTaskSuffix(task.taskId) === targetShort) {
        return task;
      }
    }
    return null;
  }
  const norm = normalizeCommand(command);
  if (!norm) return null;
  const exactMatches = tasks.filter((task) => normalizeCommand(task.command) === norm);
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) return null;

  if (norm.length < 16) return null;
  const prefixMatches = tasks.filter((task) => {
    const taskNorm = normalizeCommand(task.command);
    return taskNorm.length >= 16 && (norm.startsWith(taskNorm) || taskNorm.startsWith(norm));
  });
  return prefixMatches.length === 1 ? prefixMatches[0]! : null;
}

/** Finds a recorded terminal outcome for `taskId` in a snapshot's `recentOutcomes`. */
export function findBackgroundTaskOutcome(
  outcomes: readonly AntigravityBackgroundTaskOutcome[],
  taskId: string,
): AntigravityBackgroundTaskOutcome["outcome"] | null {
  if (outcomes.length === 0) return null;
  const targetShort = shortTaskSuffix(taskId);
  for (let i = outcomes.length - 1; i >= 0; i -= 1) {
    const entry = outcomes[i]!;
    if (entry.taskId === taskId || shortTaskSuffix(entry.taskId) === targetShort) {
      return entry.outcome;
    }
  }
  return null;
}

/** Formats elapsed time since `startedAt` as compact `12s` / `1m 24s` / `1h 2m`. */
export function formatBackgroundTaskElapsed(startedAt: string | null, nowMs: number): string {
  if (!startedAt) return "";
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/**
 * Computes the visual fill percentage (0..100) for the 2px bottom progress bar:
 * - Settled: 100% (determinate).
 * - Explicit percent or `passed/total`: exact clamped percentage (determinate).
 * - Unknown total (e.g. `node --test` streaming `✔` lines): asymptotic curve
 *   driven by observed test count, log bytes, and elapsed time, advancing
 *   smoothly from 8% toward a 92% cap until completion.
 */
export function computeBackgroundTaskBarPercent(
  task: Pick<AntigravityBackgroundTask, "startedAt" | "logBytes" | "progress">,
  nowMs: number,
  settled: boolean,
): { percent: number; determinate: boolean } {
  if (settled) return { percent: 100, determinate: true };
  const progress = task.progress;
  if (progress !== null) {
    if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
      return { percent: Math.max(4, Math.min(100, Math.round(progress.percent))), determinate: true };
    }
    if (
      typeof progress.total === "number" &&
      progress.total > 0 &&
      typeof progress.passed === "number" &&
      Number.isFinite(progress.passed)
    ) {
      const pct = Math.round((progress.passed / progress.total) * 100);
      return { percent: Math.max(4, Math.min(100, pct)), determinate: true };
    }
  }

  const testsDone = (progress?.passed ?? 0) + (progress?.failed ?? 0);
  const logKb = Math.max(0, task.logBytes) / 1024;
  const startMs = task.startedAt ? Date.parse(task.startedAt) : NaN;
  const elapsedSec = Number.isFinite(startMs) ? Math.max(0, (nowMs - startMs) / 1000) : 0;
  const score = testsDone / 180 + logKb / 96 + elapsedSec / 35;
  const raw = 8 + 84 * (1 - Math.exp(-score));
  const percent = Math.min(92, Math.max(8, Math.round(raw * 10) / 10));
  return { percent, determinate: false };
}

/**
 * Subscribes to active background tasks + recent terminal outcomes for an
 * Antigravity agent.
 *
 * `enabled` controls subscription eligibility (e.g. `isAntigravity`), while
 * `activeHint` controls whether periodic polling runs (e.g. `agentRunning`).
 * Decoupling the two ensures an `activeHint: true -> false` transition still
 * triggers one final forced refresh to clear stale cached tasks cleanly.
 */
export function useAntigravityBackgroundTasksSnapshot(
  agentId: string | undefined,
  enabled: boolean,
  activeHint: boolean,
): {
  tasks: readonly AntigravityBackgroundTask[];
  recentOutcomes: readonly AntigravityBackgroundTaskOutcome[];
  readerReady: boolean;
} {
  const eligible = enabled && typeof agentId === "string" && agentId !== "";
  const active = eligible && activeReader !== null;
  const [, setTick] = useState(0);
  const prevActiveHintRef = useRef(activeHint);

  const cachedSnapshot = active ? (agentCache.get(agentId)?.data ?? null) : null;
  const renderedSnapshotRef = useRef(cachedSnapshot);
  renderedSnapshotRef.current = cachedSnapshot;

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
    const onUpdate = () => setTick((n) => n + 1);
    entry.listeners.add(onUpdate);
    // Catch an in-flight RPC that settled between render and effect commit.
    if (entry.data !== renderedSnapshotRef.current) {
      onUpdate();
    }
    return () => {
      entry.listeners.delete(onUpdate);
    };
  }, [active, agentId]);

  const shouldPoll = active && activeHint;
  useEffect(() => {
    if (!shouldPoll) return undefined;
    return retainActiveWatch(agentId);
  }, [shouldPoll, agentId]);

  // When an agent transitions running -> idle while a task was cached, run one
  // immediate forced refresh so stale cached tasks clear before the next turn.
  useEffect(() => {
    const wasActive = prevActiveHintRef.current;
    prevActiveHintRef.current = activeHint;
    if (active && wasActive && !activeHint && (agentCache.get(agentId)?.data?.tasks.length ?? 0) > 0) {
      fetchTasks(agentId, true);
    }
  }, [active, agentId, activeHint]);

  return {
    tasks: cachedSnapshot?.tasks ?? EMPTY_TASKS,
    recentOutcomes: cachedSnapshot?.recentOutcomes ?? EMPTY_OUTCOMES,
    readerReady: active,
  };
}

/** Convenience wrapper returning only the active task list for an agent. */
export function useAntigravityBackgroundTasks(
  agentId: string | undefined,
  enabled: boolean,
  activeHint: boolean,
): readonly AntigravityBackgroundTask[] {
  return useAntigravityBackgroundTasksSnapshot(agentId, enabled, activeHint).tasks;
}

/**
 * Returns the active background task matching a running Antigravity
 * `run_command` timeline row, or `null` when settled or unmatched.
 *
 * Subscribes passively to the shared per-agent cache (driven by
 * `BackgroundTasksFooter` while the agent is running) and only retains an
 * active poll of its own when `body` already carries an explicit background
 * handoff `task id:` — preventing foreground commands from firing extra RPCs.
 */
export function useAntigravityBackgroundTaskForRow(
  agentId: string | undefined,
  command: string,
  body: string,
  status: string,
  enabled: boolean,
): AntigravityBackgroundTask | null {
  const active = enabled && status === "running" && typeof agentId === "string" && agentId !== "";
  const hasExplicitBackgroundHandoff = active && BODY_TASK_ID_RE.test(body);
  const { tasks } = useAntigravityBackgroundTasksSnapshot(agentId, active, hasExplicitBackgroundHandoff);
  if (!active || tasks.length === 0) return null;
  return matchBackgroundTaskForCommand(tasks, command, body);
}
