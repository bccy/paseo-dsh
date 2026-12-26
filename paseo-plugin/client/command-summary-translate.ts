/**
 * Layer 2 client-side cache, persistence, and React hook for automatic Chinese
 * summaries/translations of shell command rows when:
 * 1. The model wrote an English `description` (`mode: "description"`), or
 * 2. The model omitted `description` and Layer 1's conservative local rules
 *    (`inferShellCommandSummary`) declined to classify a compound/multiline
 *    command (`mode: "command"`).
 *
 * Deliberately imports zero `@getpaseo/plugin` modules so offline Node harnesses
 * (`harness/tool-call-check.cjs`) can import `tool-call.tsx` cleanly when no
 * live translator RPC is registered.
 *
 * @module dsh-paseo/client/command-summary-translate
 */
import { useEffect, useState } from "react";

export type CommandSummaryTranslateMode = "command" | "description";

export interface CommandSummaryTranslateTarget {
  readonly cacheKey: string;
  readonly mode: CommandSummaryTranslateMode;
  readonly text: string;
}

export type CommandSummaryTranslatorFn = (request: {
  mode: CommandSummaryTranslateMode;
  text: string;
  target: "zh-CN";
}) => Promise<string>;

const STORAGE_KEY = "dsh-paseo:cmd-summary-zh:v1";
const MAX_CLIENT_CACHE = 500;
const MAX_CLIENT_INFLIGHT = 3;
const MAX_SUMMARY_CHARS = 64;
const MAX_RPC_TEXT = 600;
const FAILURE_COOLDOWN_MS = 60_000;
const CJK_RE = /[\u3400-\u9fff]/u;

let activeTranslator: CommandSummaryTranslatorFn | null = null;
let translatorVersion = 0;
let activeClientRequests = 0;
const clientWaiters: Array<() => void> = [];
const summaryCache = new Map<string, string>();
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
        if (key !== "" && val !== "" && val.length <= MAX_SUMMARY_CHARS && CJK_RE.test(val)) {
          summaryCache.set(key, val);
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
      const entries = [...summaryCache.entries()].slice(-MAX_CLIENT_CACHE);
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

function storeTranslatedSummary(cacheKey: string, translated: string): void {
  const clean = translated.trim();
  if (clean === "") return;
  summaryCache.delete(cacheKey);
  summaryCache.set(cacheKey, clean);
  while (summaryCache.size > MAX_CLIENT_CACHE) {
    const oldest = summaryCache.keys().next().value;
    if (oldest === undefined) break;
    summaryCache.delete(oldest);
  }
  schedulePersist();
  notifyListeners();
}

/**
 * Returns true when a model-written command `description` is English prose
 * (contains no CJK characters and has readable English words) and should be
 * translated to Chinese when the UI locale is `zh-CN`.
 */
export function needsCommandDescriptionTranslation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "" || CJK_RE.test(trimmed)) return false;
  // Strip pure paths/URLs so a bare filename or path isn't sent to translation.
  const stripped = trimmed
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:~|\.{1,2})?(?:\/[\w.-]+)+/g, " ")
    .trim();
  const letters = (stripped.match(/[A-Za-z]/g) ?? []).length;
  return letters >= 3 && /[A-Za-z]{2,}\s+[A-Za-z]{2,}|^[A-Za-z]{4,}$/.test(stripped);
}

/** Register the live RPC-backed translator (called from `index.client.tsx`). */
export function registerCommandSummaryTranslator(fn: CommandSummaryTranslatorFn): () => void {
  ensureStorageHydrated();
  activeTranslator = fn;
  translatorVersion += 1;
  notifyListeners();
  return () => {
    if (activeTranslator === fn) {
      activeTranslator = null;
      translatorVersion += 1;
      notifyListeners();
    }
  };
}

/** Synchronous cache lookup for 0ms hits across re-renders and reopens. */
export function getCachedCommandSummary(cacheKey: string): string | undefined {
  ensureStorageHydrated();
  return summaryCache.get(cacheKey);
}

/** True when a live Layer 2 translator is registered. */
export function isCommandSummaryTranslatorRegistered(): boolean {
  return activeTranslator !== null;
}

function isInFailureCooldown(cacheKey: string, now = Date.now()): boolean {
  const failedAt = failureCooldown.get(cacheKey);
  if (failedAt === undefined) return false;
  if (now - failedAt < FAILURE_COOLDOWN_MS) return true;
  failureCooldown.delete(cacheKey);
  return false;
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

/** Trigger a deduplicated, concurrency-bounded Layer 2 summary/translation request. */
export function requestCommandSummaryTranslation(
  target: CommandSummaryTranslateTarget,
): Promise<string | undefined> {
  ensureStorageHydrated();
  const cached = summaryCache.get(target.cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);
  const translator = activeTranslator;
  if (translator === null) return Promise.resolve(undefined);

  if (isInFailureCooldown(target.cacheKey)) {
    return Promise.resolve(undefined);
  }

  const pending = inflight.get(target.cacheKey);
  if (pending !== undefined) return pending;

  const boundedText = target.text.trim().slice(0, MAX_RPC_TEXT);
  if (boundedText === "") return Promise.resolve(undefined);

  const promise = runWithClientSlot(() =>
    translator({
      mode: target.mode,
      text: boundedText,
      target: "zh-CN",
    }),
  )
    .then((translated) => {
      const clean = typeof translated === "string" ? translated.trim() : "";
      if (clean !== "" && clean.length <= MAX_SUMMARY_CHARS && CJK_RE.test(clean)) {
        failureCooldown.delete(target.cacheKey);
        storeTranslatedSummary(target.cacheKey, clean);
        return clean;
      }
      failureCooldown.set(target.cacheKey, Date.now());
      notifyListeners();
      return undefined;
    })
    .catch(() => {
      failureCooldown.set(target.cacheKey, Date.now());
      notifyListeners();
      return undefined;
    })
    .finally(() => {
      inflight.delete(target.cacheKey);
    });

  inflight.set(target.cacheKey, promise);
  return promise;
}

export interface CommandSummaryTranslationState {
  readonly summary: string | undefined;
  /**
   * True when a Layer 2 summary/translation is actively pending (or awaiting
   * its short `delayMs` window) for `target`, with a live translator registered,
   * foreground active, uncached, and not in failure cooldown.
   */
  readonly pending: boolean;
  /** True when a live Layer 2 translator is registered. */
  readonly translatorRegistered: boolean;
}

/**
 * Subscribe a shell timeline row to Layer 2 Chinese command summary translation
 * and report whether translation is currently pending so the row can avoid
 * flashing untranslated English while waiting.
 */
export function useCommandSummaryTranslationState(
  target: CommandSummaryTranslateTarget | undefined,
  appActive = true,
  delayMs = 0,
): CommandSummaryTranslationState {
  const cacheKey = target?.cacheKey ?? "";
  const [cached, setCached] = useState(() => ({
    cacheKey,
    summary: cacheKey === "" ? undefined : getCachedCommandSummary(cacheKey),
    failed: cacheKey === "" ? false : isInFailureCooldown(cacheKey),
  }));
  const [regVersion, setRegVersion] = useState<number>(() => translatorVersion);

  useEffect(() => {
    if (cacheKey === "") return undefined;
    const sync = () => {
      const summary = getCachedCommandSummary(cacheKey);
      const failed = summary === undefined && isInFailureCooldown(cacheKey);
      setCached((prev) =>
        prev.cacheKey === cacheKey && prev.summary === summary && prev.failed === failed
          ? prev
          : { cacheKey, summary, failed },
      );
      setRegVersion(translatorVersion);
    };
    sync();
    listeners.add(sync);

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (
      appActive &&
      target !== undefined &&
      activeTranslator !== null &&
      getCachedCommandSummary(cacheKey) === undefined &&
      !isInFailureCooldown(cacheKey)
    ) {
      if (delayMs > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (getCachedCommandSummary(cacheKey) === undefined) {
            void requestCommandSummaryTranslation(target);
          }
        }, delayMs);
      } else {
        void requestCommandSummaryTranslation(target);
      }
    }
    return () => {
      listeners.delete(sync);
      if (timer !== null) clearTimeout(timer);
    };
  }, [cacheKey, appActive, delayMs, regVersion]);

  const translatorRegistered = activeTranslator !== null;
  if (cacheKey === "") {
    return { summary: undefined, pending: false, translatorRegistered };
  }
  const summary =
    cached.cacheKey === cacheKey ? cached.summary : getCachedCommandSummary(cacheKey);
  const failed =
    summary === undefined &&
    (cached.cacheKey === cacheKey ? cached.failed : isInFailureCooldown(cacheKey));
  const boundedText = target?.text.trim().slice(0, MAX_RPC_TEXT) ?? "";
  const pending =
    summary === undefined &&
    !failed &&
    appActive &&
    translatorRegistered &&
    boundedText !== "";

  return { summary, pending, translatorRegistered };
}

/**
 * Subscribe a shell timeline row to Layer 2 Chinese command summary translation.
 *
 * When `delayMs > 0` (used while a running command may still receive its native
 * `description` or `toolSummary` from Claude/Antigravity RPCs), defers sending
 * the fallback command-summarization RPC so native descriptions always win
 * without redundant calls.
 */
export function useCommandSummaryTranslation(
  target: CommandSummaryTranslateTarget | undefined,
  appActive = true,
  delayMs = 0,
): string | undefined {
  return useCommandSummaryTranslationState(target, appActive, delayMs).summary;
}

/** Test-only reset helper. */
export function __resetCommandSummaryTranslatorForTests(): void {
  activeTranslator = null;
  translatorVersion = 0;
  activeClientRequests = 0;
  clientWaiters.length = 0;
  summaryCache.clear();
  inflight.clear();
  failureCooldown.clear();
  listeners.clear();
  storageLoaded = false;
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}
