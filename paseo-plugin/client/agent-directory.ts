import type { PaseoAgentListResult, PaseoApi } from "@getpaseo/client";
import { canRetryDirectoryError, createAgentDirectory, type AgentSubscriptions } from "./agent-subscriptions";

type DirectoryClient = Pick<PaseoApi, "agents">;
type Report = (message: string, error?: unknown) => void;
const directories = new WeakMap<DirectoryClient, ReturnType<typeof connectDirectory>>();

function connectDirectory(paseo: DirectoryClient, report: Report, retryDelayMs: number) {
  const filter = { includeBackground: true };
  const limit = 200;
  let attempt: AbortController | undefined;
  let subscription: PaseoAgentListResult["subscription"];
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = retryDelayMs;
  let unsubscribe: (() => void) | undefined;
  let refs = 0;
  const directory = createAgentDirectory({
    pillLabel: "shared directory",
    listAgentPage: (cursor, signal) => paseo.agents.list({ filter, page: { limit, cursor }, signal }),
    retryDelayMs,
    onError: report,
  });
  const reset = () => {
    directory.invalidate();
    const previous = attempt;
    attempt = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    previous?.abort();
    void subscription?.release?.().catch(error => report("could not release the agent directory", error));
    subscription = undefined;
  };
  const connect = async () => {
    const controller = new AbortController();
    attempt = controller;
    const signal = controller.signal;
    const failed = (error: unknown) => {
      if (signal.aborted) return;
      reset();
      report("could not observe the agent directory", error);
      if (refs === 0 || !canRetryDirectoryError(error)) return;
      retry = setTimeout(() => { retry = undefined; void connect(); }, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    try {
      const result = await paseo.agents.list({ filter, page: { limit }, subscribe: {}, signal });
      if (signal.aborted) {
        await result.subscription.release();
        return;
      }
      subscription = result.subscription;
      unsubscribe = subscription.subscribe({
        snapshot(page) {
          if (signal.aborted) return;
          delay = retryDelayMs;
          void directory.applySnapshot(page);
        },
        update(message) {
          if (signal.aborted || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") directory.upsert(update.agent);
          else directory.drop(update.agentId);
        },
        error: failed,
      });
    } catch (error) { failed(error); }
  };
  return (consumer: AgentSubscriptions) => {
    refs++;
    const unsubscribe = directory.subscribe(consumer);
    if (refs === 1) void connect();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { unsubscribe(); } finally {
        if (--refs === 0) {
          directories.delete(paseo);
          if (retry !== undefined) clearTimeout(retry);
          reset();
          directory.dispose();
        }
      }
    };
  };
}

export function observeAgentDirectory(
  paseo: DirectoryClient,
  consumer: AgentSubscriptions,
  report: Report = (message, error) => console.error(`[dsh-paseo] ${message}`, error),
  retryDelayMs = 1000,
) {
  let subscribe = directories.get(paseo);
  if (!subscribe) {
    subscribe = connectDirectory(paseo, report, retryDelayMs);
    directories.set(paseo, subscribe);
  }
  return subscribe(consumer);
}
