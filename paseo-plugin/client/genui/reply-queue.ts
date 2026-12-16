// The reply the user is building across every UI in one chat: Queue actions,
// item comments and edits, and Other boxes add to it; the next Send sends it all.
import { useSyncExternalStore } from "react";
import { readStorage, writeStorage } from "./web";

export interface QueuedReply {
  /** Stable per source (a button, an item's comment), so a source replaces its own entry. */
  readonly id: string;
  readonly text: string;
  /** Monotonic local mutation sequence so concurrent edits/re-adds are never dropped on send completion. */
  readonly seq?: number;
}

const EMPTY: readonly QueuedReply[] = [];
const queues = new Map<string, readonly QueuedReply[]>();
const sendingAgents = new Set<string>();
const listeners = new Set<() => void>();
let nextSeq = 1;

const storageKey = (agentId: string) => `genui:queue:${agentId}`;

export function queueOf(agentId: string): readonly QueuedReply[] {
  const cached = queues.get(agentId);
  if (cached !== undefined) return cached;
  let stored: readonly QueuedReply[] = EMPTY;
  try {
    const parsed: unknown = JSON.parse(readStorage(storageKey(agentId)) ?? "[]");
    if (Array.isArray(parsed)) {
      stored = parsed
        .filter(
          (item): item is { id: string; text: string } =>
            typeof item?.id === "string" && typeof item?.text === "string",
        )
        .map((item) => ({ id: item.id, text: item.text, seq: nextSeq++ }));
    }
  } catch {
    // A corrupt entry starts an empty queue.
  }
  queues.set(agentId, stored);
  // A queue restored from storage still needs its composer pill.
  if (stored.length > 0) void Promise.resolve().then(notify);
  return stored;
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Agents whose queue has been read or written in this session. */
export function knownQueueAgents(): string[] {
  return [...queues.keys()];
}

function write(agentId: string, next: readonly QueuedReply[]): void {
  queues.set(agentId, next);
  const serialized = next.map(({ id, text }) => ({ id, text }));
  writeStorage(storageKey(agentId), JSON.stringify(serialized));
  notify();
}

/** Adds, replaces (same id) or, with null text, removes one entry. */
export function setQueued(agentId: string, id: string, text: string | null): void {
  const current = queueOf(agentId);
  const without = current.filter((item) => item.id !== id);
  const index = current.findIndex((item) => item.id === id);
  if (text === null) {
    if (index !== -1) write(agentId, without);
    return;
  }
  const next = [...without];
  next.splice(index === -1 ? next.length : index, 0, { id, text, seq: nextSeq++ });
  write(agentId, next);
}

/**
 * Removes only the exact queued entries that were included in `snapshot`,
 * preserving any items appended, edited, or deleted-and-readded while the send
 * was in flight.
 */
export function removeQueuedSnapshot(agentId: string, snapshot: readonly QueuedReply[]): void {
  if (snapshot.length === 0) return;
  const current = queueOf(agentId);
  if (current.length === 0) return;
  const sentBySeq = new Map<string, Set<number>>();
  const sentLegacy = new Map<string, Set<string>>();
  for (const item of snapshot) {
    if (typeof item.seq === "number") {
      let seqs = sentBySeq.get(item.id);
      if (!seqs) {
        seqs = new Set<number>();
        sentBySeq.set(item.id, seqs);
      }
      seqs.add(item.seq);
    } else {
      let texts = sentLegacy.get(item.id);
      if (!texts) {
        texts = new Set<string>();
        sentLegacy.set(item.id, texts);
      }
      texts.add(item.text);
    }
  }
  const remaining = current.filter((item) => {
    if (typeof item.seq === "number" && sentBySeq.get(item.id)?.has(item.seq)) return false;
    if (item.seq === undefined && sentLegacy.get(item.id)?.has(item.text)) return false;
    return true;
  });
  if (remaining.length !== current.length) {
    write(agentId, remaining.length === 0 ? EMPTY : remaining);
  }
}

export function clearQueue(agentId: string): void {
  if (queueOf(agentId).length > 0) write(agentId, EMPTY);
}

export function isQueueSending(agentId: string): boolean {
  return sendingAgents.has(agentId);
}

/**
 * Shared per-agent send lock across `LiveUi` and `QueuePopover`.
 * Prevents concurrent/double delivery when both entry points trigger together.
 */
export async function runExclusiveQueueSend<T>(
  agentId: string,
  task: () => Promise<T>,
): Promise<{ readonly ran: boolean; readonly value?: T }> {
  if (sendingAgents.has(agentId)) return { ran: false };
  sendingAgents.add(agentId);
  notify();
  try {
    const value = await task();
    return { ran: true, value };
  } finally {
    sendingAgents.delete(agentId);
    notify();
  }
}

export function subscribeQueues(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const NOOP_SUBSCRIBE = () => () => {};

export function useReplyQueue(agentId: string | null): readonly QueuedReply[] {
  return useSyncExternalStore(
    agentId === null ? NOOP_SUBSCRIBE : subscribeQueues,
    () => (agentId === null ? EMPTY : queueOf(agentId)),
    () => EMPTY,
  );
}

export function useQueueSending(agentId: string | null): boolean {
  return useSyncExternalStore(
    agentId === null ? NOOP_SUBSCRIBE : subscribeQueues,
    () => (agentId === null ? false : isQueueSending(agentId)),
    () => false,
  );
}

export function resetReplyQueuesForTests(): void {
  queues.clear();
  sendingAgents.clear();
  nextSeq = 1;
  notify();
}
