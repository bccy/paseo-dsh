/**
 * Layer 2 client-side cache, persistence, and React hook for automatic Chinese
 * translation of esoteric third-party MCP tool names that Layer 1's local
 * lexicon (`./mcp-auto-label`) could not compose deterministically.
 *
 * Deliberately imports zero `@getpaseo/plugin` modules so offline Node harnesses
 * (`harness/tool-call-check.cjs`) can import `tool-call-data.ts` cleanly when
 * no live translator RPC is registered.
 *
 * @module dsh-paseo/client/mcp-label-translate
 */
import { useEffect, useState } from "react";
import type { GenericMcpToolTarget } from "./mcp-auto-label";

export type McpLabelTranslatorFn = (request: {
  cacheKey: string;
  server: string;
  tool: string;
  target: "zh-CN";
}) => Promise<string>;

const STORAGE_KEY = "dsh-paseo:mcp-label-zh:v1";
const MAX_CLIENT_CACHE = 500;
const MAX_CLIENT_INFLIGHT = 2;
const MAX_LABEL_CHARS = 16;
const MAX_RPC_CACHE_KEY = 200;
const MAX_RPC_SERVER = 100;
const MAX_RPC_TOOL = 160;
const FAILURE_COOLDOWN_MS = 60_000;

let activeTranslator: McpLabelTranslatorFn | null = null;
let translatorVersion = 0;
let activeClientRequests = 0;
const clientWaiters: Array<() => void> = [];
const labelCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | undefined>>();
const failureCooldown = new Map<string, number>();
const listeners = new Set<() => void>();
let storageLoaded = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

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
    // Restricted storage environment.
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
    const sliced = parsed.slice(-MAX_CLIENT_CACHE);
    for (const entry of sliced) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string"
      ) {
        const key = entry[0].trim();
        const val = entry[1].trim();
        if (key !== "" && val !== "" && val.length <= MAX_LABEL_CHARS) {
          labelCache.set(key, val);
        }
      }
    }
  } catch {
    // Ignore malformed storage.
  }
}

function schedulePersist(): void {
  const storage = getBrowserStorage();
  if (!storage || saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const entries = [...labelCache.entries()].slice(-MAX_CLIENT_CACHE);
      storage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // Ignore storage quota errors.
    }
  }, 500);
  (saveTimer as { unref?: () => void } | null)?.unref?.();
}

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Isolate individual listener failures.
    }
  }
}

function storeTranslatedLabel(cacheKey: string, translated: string): void {
  const clean = translated.trim();
  if (clean === "") return;
  labelCache.delete(cacheKey);
  labelCache.set(cacheKey, clean);
  while (labelCache.size > MAX_CLIENT_CACHE) {
    const oldest = labelCache.keys().next().value;
    if (oldest === undefined) break;
    labelCache.delete(oldest);
  }
  schedulePersist();
  notifyListeners();
}

/** Register the live RPC-backed translator (called from `index.client.tsx`). */
export function registerMcpLabelTranslator(fn: McpLabelTranslatorFn): () => void {
  ensureStorageHydrated();
  activeTranslator = fn;
  translatorVersion += 1;
  notifyListeners();
  return () => {
    if (activeTranslator === fn) activeTranslator = null;
  };
}

/** Synchronous cache lookup used by `resolveRowDisplayLabel` / `InlineToolCall` for 0ms hits. */
export function getCachedMcpToolLabel(cacheKey: string): string | undefined {
  ensureStorageHydrated();
  return labelCache.get(cacheKey);
}

async function runWithClientSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeClientRequests >= MAX_CLIENT_INFLIGHT) {
    await new Promise<void>((resolve) => {
      clientWaiters.push(resolve);
    });
  }
  activeClientRequests += 1;
  try {
    return await task();
  } finally {
    activeClientRequests -= 1;
    const next = clientWaiters.shift();
    if (next) next();
  }
}

/** Trigger a deduplicated, concurrency-bounded Layer 2 translation request for one unknown MCP tool. */
export function requestMcpToolLabelTranslation(target: GenericMcpToolTarget): Promise<string | undefined> {
  ensureStorageHydrated();
  const cached = labelCache.get(target.cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);
  const translator = activeTranslator;
  if (translator === null) return Promise.resolve(undefined);

  const failedAt = failureCooldown.get(target.cacheKey);
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_COOLDOWN_MS) {
    return Promise.resolve(undefined);
  }

  const pending = inflight.get(target.cacheKey);
  if (pending !== undefined) return pending;

  const rawToolInput = target.namespace !== "" ? `${target.namespace} / ${target.bareTool}` : target.bareTool;
  const boundedCacheKey = target.cacheKey.slice(0, MAX_RPC_CACHE_KEY);
  const boundedServer = target.server.slice(0, MAX_RPC_SERVER);
  const boundedTool = rawToolInput.slice(0, MAX_RPC_TOOL);
  const promise = runWithClientSlot(() =>
    translator({
      cacheKey: boundedCacheKey,
      server: boundedServer,
      tool: boundedTool,
      target: "zh-CN",
    }),
  )
    .then((translated) => {
      const clean = typeof translated === "string" ? translated.trim() : "";
      if (clean !== "" && clean.length <= MAX_LABEL_CHARS) {
        failureCooldown.delete(target.cacheKey);
        storeTranslatedLabel(target.cacheKey, clean);
        return clean;
      }
      failureCooldown.set(target.cacheKey, Date.now());
      return undefined;
    })
    .catch(() => {
      failureCooldown.set(target.cacheKey, Date.now());
      return undefined;
    })
    .finally(() => {
      inflight.delete(target.cacheKey);
    });

  inflight.set(target.cacheKey, promise);
  return promise;
}

/**
 * Subscribe a timeline row to Layer 2 automatic MCP tool-name translation.
 *
 * Only runs when `target` is non-null (meaning built-in tables and Layer 1's
 * local lexicon did not already translate this third-party MCP tool) and the
 * app is foregrounded. Also wakes up if the translator RPC is registered after
 * the row has already mounted.
 */
export function useMcpToolLabelTranslation(
  target: GenericMcpToolTarget | undefined,
  appActive = true,
): string | undefined {
  const cacheKey = target?.cacheKey ?? "";
  const [cached, setCached] = useState(() => ({
    cacheKey,
    label: cacheKey === "" ? undefined : getCachedMcpToolLabel(cacheKey),
  }));
  const [regVersion, setRegVersion] = useState<number>(() => translatorVersion);

  useEffect(() => {
    if (cacheKey === "") return;
    const sync = () => {
      const label = getCachedMcpToolLabel(cacheKey);
      setCached((prev) => prev.cacheKey === cacheKey && prev.label === label ? prev : { cacheKey, label });
      setRegVersion(translatorVersion);
    };
    sync();
    listeners.add(sync);
    if (appActive && target !== undefined && getCachedMcpToolLabel(cacheKey) === undefined) {
      void requestMcpToolLabelTranslation(target);
    }
    return () => {
      listeners.delete(sync);
    };
  }, [cacheKey, appActive, regVersion]);

  if (cacheKey === "") return undefined;
  return cached.cacheKey === cacheKey ? cached.label : getCachedMcpToolLabel(cacheKey);
}

/** Test-only reset helper. */
export function __resetMcpLabelTranslatorForTests(): void {
  activeTranslator = null;
  translatorVersion = 0;
  activeClientRequests = 0;
  clientWaiters.length = 0;
  labelCache.clear();
  inflight.clear();
  failureCooldown.clear();
  listeners.clear();
  storageLoaded = false;
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}
