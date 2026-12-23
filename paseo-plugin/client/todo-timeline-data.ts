import { z } from "zod";

export const TODO_TIMELINE_KIND = "dsh-todo";

export const todoStepStatusSchema = z.enum(["pending", "in_progress", "done", "skipped", "failed"]);
export type TodoStepStatus = z.infer<typeof todoStepStatusSchema>;

export const todoStepSchema = z.object({
  title: z.string(),
  status: todoStepStatusSchema,
});
export type TodoStep = z.infer<typeof todoStepSchema>;

export const todoTimelineCardSchema = z.object({
  items: z.array(todoStepSchema),
});
export type TodoTimelineCard = z.infer<typeof todoTimelineCardSchema>;

export interface RawTodoItem {
  readonly text: string;
  readonly completed?: boolean;
  readonly id?: string;
  readonly status?: "pending" | "in_progress" | "completed" | string;
  readonly activeForm?: string;
}

export interface TodoSummary {
  readonly total: number;
  readonly done: number;
  readonly inProgress: readonly TodoStep[];
  readonly skipped: number;
  readonly failed: number;
  readonly pending: number;
  readonly allDone: boolean;
}

export interface TodoBatchDeduplicator {
  /**
   * Returns `true` when `steps` matches the immediately preceding `todo`
   * snapshot projected in the same synchronous pass.
   *
   * Paseo's `appendTodoList` splits a single multi-step update into N adjacent
   * `todo_list` stream items carrying identical `items` snapshots and distinct
   * internal `activity` labels, while `projection.ts` only forwards
   * `{ type: "todo", items }` to plugin transformers inside one synchronous
   * `items.flatMap(...)` pass (caching results per `StreamItem` reference).
   * Collapsing adjacent identical snapshots within that pass keeps one compact
   * row per update without affecting later turns, in-place refreshes, or Paseo's
   * native composer task pill.
   */
  isDuplicateInBatch(steps: readonly TodoStep[]): boolean;
  /** Clears the active batch key (called on empty todos, non-todo items, or teardown). */
  reset(): void;
}

const SKIPPED_SUFFIX_RE = /\s+\(skipped\)$/;
const FAILED_SUFFIX_RE = /\s+\(failed\)$/;

/**
 * Normalizes Paseo native `todo` items (`AgentTaskItem[]`) into compact timeline steps.
 * Recovers `(skipped)` / `(failed)` status annotations emitted by Paseo 0.22.0+'s
 * `antigravity-provider` so status icons and badges stay faithful to the original steps UI.
 */
export function normalizeTodoItems(items: readonly RawTodoItem[]): TodoStep[] {
  const result: TodoStep[] = [];
  for (const item of items) {
    if (!item || typeof item.text !== "string") continue;
    const rawTitle = item.text.trim();
    if (!rawTitle) continue;
    let title = rawTitle;
    let status: TodoStepStatus;
    if (SKIPPED_SUFFIX_RE.test(rawTitle)) {
      title = rawTitle.replace(SKIPPED_SUFFIX_RE, "").trim() || rawTitle;
      status = "skipped";
    } else if (FAILED_SUFFIX_RE.test(rawTitle)) {
      title = rawTitle.replace(FAILED_SUFFIX_RE, "").trim() || rawTitle;
      status = "failed";
    } else if (item.status === "in_progress") {
      status = "in_progress";
    } else if (item.status === "completed" || item.completed === true) {
      status = "done";
    } else {
      status = "pending";
    }
    result.push({ title, status });
  }
  return result;
}

function defaultScheduleMicrotask(fn: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(fn);
    return;
  }
  void Promise.resolve().then(fn);
}

/**
 * Creates a same-tick deduplicator for Paseo's split `todo_list` entries.
 * A microtask automatically clears state after the synchronous projection pass,
 * and callers also invoke `reset()` on empty todos or intervening non-todo rows.
 */
export function createTodoBatchDeduplicator(
  scheduleReset: (fn: () => void) => void = defaultScheduleMicrotask,
): TodoBatchDeduplicator {
  let lastKey: string | null = null;
  let resetScheduled = false;

  const scheduleClear = () => {
    if (resetScheduled) return;
    resetScheduled = true;
    scheduleReset(() => {
      resetScheduled = false;
      lastKey = null;
    });
  };

  return {
    isDuplicateInBatch(steps: readonly TodoStep[]): boolean {
      const key = JSON.stringify(steps);
      if (lastKey === key) {
        scheduleClear();
        return true;
      }
      lastKey = key;
      scheduleClear();
      return false;
    },
    reset(): void {
      lastKey = null;
    },
  };
}

export function summarizeTodoSteps(steps: readonly TodoStep[]): TodoSummary {
  const total = steps.length;
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let pending = 0;
  const inProgress: TodoStep[] = [];
  for (const step of steps) {
    switch (step.status) {
      case "done":
        done += 1;
        break;
      case "in_progress":
        inProgress.push(step);
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
      default:
        pending += 1;
        break;
    }
  }
  const allDone = total > 0 && done + skipped === total && failed === 0;
  return { total, done, inProgress, skipped, failed, pending, allDone };
}

/* -------------------------------------------------------------------------- */
/* Per-agent latest todo snapshot ownership                                   */
/* -------------------------------------------------------------------------- */

interface LatestTodoState {
  at: number;
  ownerId: symbol;
  listeners: Set<() => void>;
}

const MAX_TODO_AGENTS = 256;
const latestTodoByAgent = new Map<string, LatestTodoState>();

function notifyLatestTodoListeners(state: LatestTodoState): void {
  if (state.listeners.size === 0) return;
  for (const listener of Array.from(state.listeners)) {
    listener();
  }
}

/**
 * Pure read-only check used during a row's initial uncommitted render:
 * whether `(ownerId, at)` would claim latest-todo ownership for `agentId`.
 * Older timestamps (`at < state.at`) never claim ownership so scrolling up
 * in a virtualized list cannot revive spinning indicators on history rows.
 */
export function canClaimLatestTodoRow(agentId: string | undefined, ownerId: symbol, at: number): boolean {
  if (!agentId) return false;
  const state = latestTodoByAgent.get(agentId);
  if (state === undefined) return true;
  if (state.ownerId === ownerId) return true;
  return at >= state.at;
}

/**
 * Commit latest-todo ownership for `agentId` (called from a commit effect).
 * Even terminal/completed todo rows must claim ownership so any earlier
 * `in_progress` snapshot immediately stops spinning.
 */
export function claimLatestTodoRow(agentId: string | undefined, ownerId: symbol, at: number): boolean {
  if (!agentId) return false;
  const existing = latestTodoByAgent.get(agentId);
  if (existing === undefined) {
    if (latestTodoByAgent.size >= MAX_TODO_AGENTS) {
      const oldest = latestTodoByAgent.keys().next().value;
      if (oldest !== undefined) latestTodoByAgent.delete(oldest);
    }
    latestTodoByAgent.set(agentId, { at, ownerId, listeners: new Set() });
    return true;
  }
  if (existing.ownerId === ownerId) {
    if (at > existing.at) existing.at = at;
    return true;
  }
  if (at < existing.at) {
    return false;
  }
  existing.at = at;
  existing.ownerId = ownerId;
  notifyLatestTodoListeners(existing);
  return true;
}

/** Whether `ownerId` currently holds latest-todo ownership for `agentId`. */
export function isLatestTodoRow(agentId: string | undefined, ownerId: symbol): boolean {
  if (!agentId) return false;
  return latestTodoByAgent.get(agentId)?.ownerId === ownerId;
}

/** Subscribe to latest-todo ownership changes for `agentId`. */
export function subscribeLatestTodoRow(agentId: string | undefined, listener: () => void): () => void {
  if (!agentId) return () => {};
  const state = latestTodoByAgent.get(agentId);
  if (state === undefined) return () => {};
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** Clear latest-todo ownership state (for unit tests). */
export function resetLatestTodoStateForTests(agentId?: string): void {
  if (agentId === undefined) {
    latestTodoByAgent.clear();
    return;
  }
  latestTodoByAgent.delete(agentId);
}
