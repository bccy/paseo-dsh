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
