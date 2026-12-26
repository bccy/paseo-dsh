/**
 * Client-side hook and cache for automatic Chinese translation of settled
 * English thinking rows (`InlineThinking`).
 *
 * Deliberately imports zero `@getpaseo/plugin` or `@tanstack/react-query`
 * modules so `InlineThinking` keeps running cleanly under isolated Node harness
 * stubs (`harness/thinking-check.cjs`) when no live translator is registered.
 *
 * @module dsh-paseo/client/thinking-translate
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_CACHE_LOOKUP_BATCH,
  MAX_TRANSLATE_TEXT_LENGTH,
  PROGRESSIVE_COMPLETE_CHUNK_CHARS,
  PROGRESSIVE_COMPLETE_THRESHOLD_CHARS,
  buildTranslationContextHint,
  isLikelyStartingEnglish,
  needsChineseTranslation,
  normalizeContextHint,
  splitStreamingThinkingSegments,
  splitTranslationChunks,
} from "../shared/translate-text";

export interface ThinkingTranslateOptions {
  readonly contextHint?: string;
}

export type ThinkingTranslatorFn = (
  text: string,
  target: "zh-CN",
  options?: ThinkingTranslateOptions,
) => Promise<string>;

export type ThinkingCacheLookupResult =
  | { readonly hit: true; readonly translated: string; readonly skipped: boolean }
  | { readonly hit: false };

export type ThinkingCacheLookupFn = (
  texts: string[],
  target: "zh-CN",
  contextHints?: Array<string | null>,
) => Promise<ThinkingCacheLookupResult[]>;

const MAX_CLIENT_CACHE = 400;
const MAX_PERSISTED_CACHE = 240;
const MAX_PERSISTED_BYTES = 180_000;
const MAX_FAILURE_COOLDOWN = 200;
const FAILURE_COOLDOWN_MS = 60_000;
const LIVE_TAIL_MIN_CHARS = 14;
/** Once earlier sentences are already visible, only live-translate genuinely long unclosed tails. */
const LIVE_TAIL_MIN_CHARS_SUBSEQUENT = 48;
const LIVE_TAIL_TRAILING_MS = 180;
const LIVE_TAIL_MAX_WAIT_MS = 320;
const PENDING_FALLBACK_STREAMING_MS = 6_000;
const PENDING_FALLBACK_SETTLED_MS = 2_200;
const CACHE_LOOKUP_COALESCE_MS = 16;
const CACHE_LOOKUP_TIMEOUT_MS = 2_000;
const MAX_KEY_WRITE_SEQ = 1_000;
const STORAGE_KEY = "dsh-paseo:thinking-zh:v3";
const LEGACY_STORAGE_KEY = "dsh-paseo:thinking-zh:v2";

let activeTranslator: ThinkingTranslatorFn | null = null;
let activeCacheLookup: ThinkingCacheLookupFn | null = null;
let cacheLookupGeneration = 0;
const cacheLookupListeners = new Set<() => void>();
const clientCache = new Map<string, string>();
const clientInflight = new Map<string, Promise<string>>();
const failureCooldown = new Map<string, number>();
const keyWriteSeq = new Map<string, number>();
let storageLoaded = false;
let storageSaveTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingLookupBucket {
  readonly key: string;
  readonly text: string;
  readonly contextHint: string | null;
  readonly writeSeq: number;
  readonly waiters: Array<(hit: boolean) => void>;
}

interface InflightLookupEntry {
  readonly generation: number;
  readonly promise: Promise<boolean>;
}

const pendingCacheLookups = new Map<string, PendingLookupBucket>();
const inflightCacheLookups = new Map<string, InflightLookupEntry>();
const activeLookupCancels = new Set<() => void>();
let cacheLookupTimer: ReturnType<typeof setTimeout> | null = null;

function buildClientCacheKey(source: string, contextHint?: string | null): string {
  const normalized = normalizeContextHint(contextHint) ?? null;
  return JSON.stringify([source, normalized]);
}

function getKeyWriteSeq(key: string): number {
  return keyWriteSeq.get(key) ?? 0;
}

function bumpKeyWriteSeq(key: string): number {
  const next = getKeyWriteSeq(key) + 1;
  keyWriteSeq.delete(key);
  keyWriteSeq.set(key, next);
  while (keyWriteSeq.size > MAX_KEY_WRITE_SEQ) {
    const oldest = keyWriteSeq.keys().next().value;
    if (oldest === undefined) break;
    keyWriteSeq.delete(oldest);
  }
  return next;
}

function getClientCachedTranslation(source: string, contextHint?: string | null): string | undefined {
  const exactKey = buildClientCacheKey(source, contextHint);
  const exact = clientCache.get(exactKey);
  if (exact !== undefined) return exact;
  const baseKey = buildClientCacheKey(source, null);
  if (exactKey !== baseKey) {
    return clientCache.get(baseKey);
  }
  return undefined;
}

function hasClientCachedTranslation(source: string, contextHint?: string | null): boolean {
  return getClientCachedTranslation(source, contextHint) !== undefined;
}

function notifyCacheLookupListeners(): void {
  for (const listener of [...cacheLookupListeners]) {
    listener();
  }
}

function useCacheLookupGeneration(): number {
  const [gen, setGen] = useState(() => cacheLookupGeneration);
  useEffect(() => {
    const sync = () => setGen(cacheLookupGeneration);
    sync();
    cacheLookupListeners.add(sync);
    return () => {
      cacheLookupListeners.delete(sync);
    };
  }, []);
  return gen;
}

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
    // Restricted storage environment (e.g. private browsing / sandbox).
  }
  return null;
}

function ensureStorageHydrated(): void {
  if (storageLoaded) return;
  storageLoaded = true;
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    const rawV3 = storage.getItem(STORAGE_KEY);
    const raw = rawV3 ?? storage.getItem(LEGACY_STORAGE_KEY);
    const isLegacy = rawV3 === null;
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string" &&
        entry[0] &&
        entry[1]
      ) {
        const key = isLegacy ? buildClientCacheKey(entry[0], null) : entry[0];
        clientCache.set(key, entry[1]);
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
      const entries = [...clientCache.entries()].slice(-MAX_PERSISTED_CACHE);
      const bounded: Array<[string, string]> = [];
      let approxBytes = 2;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const pair = entries[i]!;
        const pairBytes = pair[0].length + pair[1].length + 12;
        if (approxBytes + pairBytes > MAX_PERSISTED_BYTES) break;
        bounded.push(pair);
        approxBytes += pairBytes;
      }
      bounded.reverse();
      storage.setItem(STORAGE_KEY, JSON.stringify(bounded));
    } catch {
      // Ignore quota or serialization errors.
    }
  }, 600);
  (storageSaveTimer as { unref?: () => void } | null)?.unref?.();
}

function deleteInflightLookupIfOwned(key: string, generation: number): void {
  const current = inflightCacheLookups.get(key);
  if (current && current.generation === generation) {
    inflightCacheLookups.delete(key);
  }
}

function flushPendingCacheLookups(): void {
  if (cacheLookupTimer !== null) {
    clearTimeout(cacheLookupTimer);
    cacheLookupTimer = null;
  }
  if (pendingCacheLookups.size === 0) return;

  const lookupFn = activeCacheLookup;
  const generation = cacheLookupGeneration;
  const entries = [...pendingCacheLookups.entries()];
  pendingCacheLookups.clear();

  if (!lookupFn) {
    for (const [key, bucket] of entries) {
      deleteInflightLookupIfOwned(key, generation);
      for (const resolve of bucket.waiters) resolve(false);
    }
    return;
  }

  for (let offset = 0; offset < entries.length; offset += MAX_CACHE_LOOKUP_BATCH) {
    const chunk = entries.slice(offset, offset + MAX_CACHE_LOOKUP_BATCH);
    const texts = chunk.map(([, bucket]) => bucket.text);
    const hasAnyHint = chunk.some(([, bucket]) => bucket.contextHint !== null);
    const contextHints = hasAnyHint
      ? chunk.map(([, bucket]) => bucket.contextHint)
      : undefined;

    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const finishChunk = (results: readonly ThinkingCacheLookupResult[] | null) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      activeLookupCancels.delete(cancelChunk);

      const validResults =
        Array.isArray(results) && results.length === chunk.length ? results : null;

      for (let i = 0; i < chunk.length; i += 1) {
        const [key, bucket] = chunk[i]!;
        deleteInflightLookupIfOwned(key, generation);
        const item = validResults ? validResults[i] : undefined;
        let hit = false;
        if (
          generation === cacheLookupGeneration &&
          getKeyWriteSeq(bucket.key) === bucket.writeSeq &&
          !clientCache.has(bucket.key) &&
          item &&
          item.hit === true &&
          !item.skipped &&
          typeof item.translated === "string"
        ) {
          const clean = item.translated.trim();
          if (clean && clean !== bucket.text) {
            rememberClientTranslation(bucket.text, clean, bucket.contextHint);
            failureCooldown.delete(bucket.key);
            hit = true;
          }
        }
        for (const resolve of bucket.waiters) resolve(hit);
      }
    };

    const cancelChunk = () => finishChunk(null);
    activeLookupCancels.add(cancelChunk);
    timeoutHandle = setTimeout(cancelChunk, CACHE_LOOKUP_TIMEOUT_MS);
    (timeoutHandle as { unref?: () => void } | null)?.unref?.();

    let call: Promise<ThinkingCacheLookupResult[]>;
    try {
      call = lookupFn(texts, "zh-CN", contextHints);
    } catch {
      finishChunk(null);
      continue;
    }

    void Promise.resolve(call)
      .then((results) => finishChunk(results))
      .catch(() => finishChunk(null));
  }
}

function requestRemoteCacheLookup(
  items: ReadonlyArray<{ readonly text: string; readonly contextHint?: string }>,
): Promise<boolean> | null {
  if (activeCacheLookup === null || items.length === 0) return null;
  const generation = cacheLookupGeneration;
  const promises: Promise<boolean>[] = [];
  for (const item of items) {
    if (!item.text || item.text.length > MAX_TRANSLATE_TEXT_LENGTH) continue;
    const normalizedHint = normalizeContextHint(item.contextHint) ?? null;
    if (hasClientCachedTranslation(item.text, normalizedHint)) continue;
    const key = buildClientCacheKey(item.text, normalizedHint);
    const existing = inflightCacheLookups.get(key);
    if (existing && existing.generation === generation) {
      promises.push(existing.promise);
      continue;
    }
    const promise = new Promise<boolean>((resolve) => {
      let bucket = pendingCacheLookups.get(key);
      if (!bucket) {
        bucket = {
          key,
          text: item.text,
          contextHint: normalizedHint,
          writeSeq: getKeyWriteSeq(key),
          waiters: [],
        };
        pendingCacheLookups.set(key, bucket);
      }
      bucket.waiters.push(resolve);
    });
    inflightCacheLookups.set(key, { generation, promise });
    promises.push(promise);
  }
  if (promises.length === 0) return null;
  if (pendingCacheLookups.size >= MAX_CACHE_LOOKUP_BATCH) {
    flushPendingCacheLookups();
  } else if (cacheLookupTimer === null && pendingCacheLookups.size > 0) {
    cacheLookupTimer = setTimeout(flushPendingCacheLookups, CACHE_LOOKUP_COALESCE_MS);
    (cacheLookupTimer as { unref?: () => void } | null)?.unref?.();
  }
  return Promise.all(promises).then((hits) => hits.some(Boolean));
}

function abortPendingAndActiveLookups(): void {
  if (cacheLookupTimer !== null) {
    clearTimeout(cacheLookupTimer);
    cacheLookupTimer = null;
  }
  for (const [, bucket] of pendingCacheLookups.entries()) {
    for (const resolve of bucket.waiters) resolve(false);
  }
  pendingCacheLookups.clear();
  for (const cancel of [...activeLookupCancels]) {
    cancel();
  }
  activeLookupCancels.clear();
  inflightCacheLookups.clear();
}

export function registerThinkingCacheLookup(fn: ThinkingCacheLookupFn): () => void {
  ensureStorageHydrated();
  cacheLookupGeneration += 1;
  abortPendingAndActiveLookups();
  activeCacheLookup = fn;
  notifyCacheLookupListeners();
  return () => {
    if (activeCacheLookup === fn) {
      cacheLookupGeneration += 1;
      activeCacheLookup = null;
      abortPendingAndActiveLookups();
      notifyCacheLookupListeners();
    }
  };
}

export function hasThinkingTranslator(): boolean {
  return activeTranslator !== null;
}

export function registerThinkingTranslator(fn: ThinkingTranslatorFn): () => void {
  ensureStorageHydrated();
  activeTranslator = fn;
  return () => {
    if (activeTranslator === fn) {
      activeTranslator = null;
      if (storageSaveTimer !== null) {
        clearTimeout(storageSaveTimer);
        storageSaveTimer = null;
      }
    }
  };
}

function rememberClientTranslation(
  source: string,
  translated: string,
  contextHint?: string | null,
): void {
  const key = buildClientCacheKey(source, contextHint);
  clientCache.delete(key);
  clientCache.set(key, translated);
  while (clientCache.size > MAX_CLIENT_CACHE) {
    const oldest = clientCache.keys().next().value;
    if (oldest === undefined) break;
    clientCache.delete(oldest);
  }
  scheduleStoragePersist();
}

function rememberFailureCooldown(source: string, now = Date.now()): void {
  // Evict expired cooldown entries before inserting so failed texts never accumulate unboundedly.
  for (const [key, failedAt] of failureCooldown.entries()) {
    if (now - failedAt >= FAILURE_COOLDOWN_MS) {
      failureCooldown.delete(key);
    }
  }
  failureCooldown.delete(source);
  failureCooldown.set(source, now);
  while (failureCooldown.size > MAX_FAILURE_COOLDOWN) {
    const oldest = failureCooldown.keys().next().value;
    if (oldest === undefined) break;
    failureCooldown.delete(oldest);
  }
}

/**
 * Returns the cached or fetched Chinese translation of `text` when `enabled` is
 * true and a live translator (or cache-only lookup) is registered; returns `""`
 * otherwise so callers fall back cleanly to the original text with zero flicker.
 */
export function useTranslatedThinking(
  text: string,
  enabled: boolean,
  appActive = true,
  options?: StreamingThinkingTranslationOptions,
): string {
  ensureStorageHydrated();
  const lookupProviderGen = useCacheLookupGeneration();
  const cacheOnly = options?.cacheOnly === true;
  const translator = activeTranslator;
  const canLookup = activeCacheLookup !== null;
  const eligible = useMemo(
    () =>
      enabled &&
      (translator !== null || (cacheOnly && canLookup)) &&
      text.length <= MAX_TRANSLATE_TEXT_LENGTH &&
      needsChineseTranslation(text),
    [enabled, translator, cacheOnly, canLookup, text],
  );
  const cached = eligible ? getClientCachedTranslation(text) ?? "" : "";
  const [resolved, setResolved] = useState<{ source: string; translated: string }>(() => ({
    source: text,
    translated: cached,
  }));

  useEffect(() => {
    if (enabled && !cacheOnly && translator === null) options?.onUnavailable?.();
    if (!appActive || !eligible) return;
    const hit = getClientCachedTranslation(text);
    if (hit !== undefined) {
      setResolved((prev) =>
        prev.source === text && prev.translated === hit ? prev : { source: text, translated: hit },
      );
      return;
    }
    let cancelled = false;
    const triggerTranslate = () => {
      if (cancelled) return;
      const warm = getClientCachedTranslation(text);
      if (warm !== undefined) {
        setResolved((prev) =>
          prev.source === text && prev.translated === warm ? prev : { source: text, translated: warm },
        );
        return;
      }
      if (cacheOnly || translator === null) return;
      const request = requestCachedTranslation(translator, text);
      if (!request) {
        options?.onUnavailable?.();
        return;
      }
      void request.then((translated) => {
        if (cancelled) return;
        if (!translated) {
          options?.onUnavailable?.();
          return;
        }
        setResolved((prev) =>
          prev.source === text && prev.translated === translated
            ? prev
            : { source: text, translated },
        );
      });
    };

    const lookup = requestRemoteCacheLookup([{ text }]);
    if (lookup) {
      void lookup.then(() => {
        triggerTranslate();
      });
    } else {
      triggerTranslate();
    }

    return () => {
      cancelled = true;
    };
  }, [appActive, eligible, enabled, cacheOnly, translator, text, lookupProviderGen]);

  if (!eligible) return "";
  if (cached !== "") return cached;
  return resolved.source === text ? resolved.translated : "";
}

function isInFailureCooldown(source: string, contextHint?: string | null, now = Date.now()): boolean {
  const key = buildClientCacheKey(source, contextHint);
  const failedAt = failureCooldown.get(key);
  if (failedAt === undefined) return false;
  if (now - failedAt < FAILURE_COOLDOWN_MS) return true;
  failureCooldown.delete(key);
  return false;
}

function requestCachedTranslation(
  translator: ThinkingTranslatorFn,
  source: string,
  contextHint?: string,
): Promise<string> | null {
  const normalizedHint = normalizeContextHint(contextHint);
  const key = buildClientCacheKey(source, normalizedHint);
  if (isInFailureCooldown(source, normalizedHint)) {
    return null;
  }
  let request = clientInflight.get(key);
  if (!request) {
    // Invalidate any in-flight collapsed lookup for this key so a late disk
    // cache hit can never overwrite a fresher upstream translation.
    bumpKeyWriteSeq(key);
    const call = normalizedHint
      ? translator(source, "zh-CN", { contextHint: normalizedHint })
      : translator(source, "zh-CN");
    request = call
      .then((out) => {
        const clean = typeof out === "string" ? out.trim() : "";
        if (clean && clean !== source) {
          bumpKeyWriteSeq(key);
          rememberClientTranslation(source, clean, normalizedHint);
          failureCooldown.delete(key);
          return clean;
        }
        rememberFailureCooldown(key);
        return "";
      })
      .catch(() => {
        rememberFailureCooldown(key);
        return "";
      })
      .finally(() => {
        if (clientInflight.get(key) === request) {
          clientInflight.delete(key);
        }
      });
    clientInflight.set(key, request);
  }
  return request;
}

/**
 * Warms the client cache for `text` (e.g. on pointer hover / touch-down before
 * expanding a long thought) without mounting an extra hook or triggering state updates.
 * When `options.cacheOnly` is true, performs zero-upstream daemon cache lookup only.
 */
export function prefetchThinkingTranslation(
  text: string,
  options?: StreamingThinkingTranslationOptions,
): void {
  ensureStorageHydrated();
  const cacheOnly = options?.cacheOnly === true;
  const translator = activeTranslator;
  if (
    text.length > MAX_TRANSLATE_TEXT_LENGTH ||
    !needsChineseTranslation(text) ||
    hasClientCachedTranslation(text)
  ) {
    return;
  }
  if (cacheOnly) {
    const items: Array<{ text: string; contextHint?: string }> = [{ text }];
    if (text.length > PROGRESSIVE_COMPLETE_THRESHOLD_CHARS) {
      const { pieces } = splitTranslationChunks(text, PROGRESSIVE_COMPLETE_CHUNK_CHARS);
      const pieceSegments = pieces.map((piece) => ({ text: piece, closed: true }));
      for (let i = 0; i < pieces.length; i += 1) {
        const piece = pieces[i]!;
        const hint = buildTranslationContextHint(pieceSegments, i);
        if (needsChineseTranslation(piece) && !hasClientCachedTranslation(piece, hint)) {
          items.push({ text: piece, contextHint: hint });
        }
      }
    }
    void requestRemoteCacheLookup(items);
    return;
  }
  if (translator === null) return;
  if (text.length > PROGRESSIVE_COMPLETE_THRESHOLD_CHARS) {
    const { pieces } = splitTranslationChunks(text, PROGRESSIVE_COMPLETE_CHUNK_CHARS);
    const pieceSegments = pieces.map((piece) => ({ text: piece, closed: true }));
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      const hint = buildTranslationContextHint(pieceSegments, i);
      if (needsChineseTranslation(piece) && !hasClientCachedTranslation(piece, hint)) {
        void requestCachedTranslation(translator, piece, hint);
      }
    }
    return;
  }
  void requestCachedTranslation(translator, text);
}

export interface StreamingThinkingTranslationOptions {
  /**
   * When true, only consults local `clientCache` and the zero-upstream daemon
   * disk cache (`thinking.lookup_cache`), never firing upstream model requests.
   */
  readonly cacheOnly?: boolean;
  /**
   * How long a finished thought holds its expanded loading placeholder before
   * falling back to the source text with a retry action.
   */
  readonly pendingFallbackMs?: number;
  /**
   * `useTranslatedThinking` only: called when no translation is coming (no live
   * translator, cooling down, or an empty result), so a caller holding a blank
   * live-burst summary can release it at once.
   */
  readonly onUnavailable?: () => void;
}

export interface StreamingThinkingTranslation {
  /** Assembled Chinese translation when at least one segment is ready; `""` otherwise. */
  translated: string;
  /**
   * Strictly append-only Chinese stream for collapsed horizontal marquee scrolling:
   * commits only immutable closed segments (plus a single-shot safety lock for
   * >=200-char unpunctuated opening walls of text) so English-to-Chinese clause
   * reordering never shifts already-scrolled words rightward to repeat on screen.
   */
  marqueeTranslated: string;
  /** Latest non-empty translated sentence/line for collapsed live previews. */
  latestTranslatedLine: string;
  /**
   * True during the brief initial wait (~100-300ms) before the first Chinese
   * translation arrives, so callers can display a calm placeholder (`推理中…`)
   * instead of flashing raw English and then jumping to Chinese.
   */
  pending: boolean;
  /** Number of segments currently in failure cooldown or settled fallback. */
  failedCount: number;
  /** Retries only failed/untranslated segments without re-translating cached ones. */
  retryFailed: () => void;
  /** False while an initial daemon disk cache lookup for this completed row is still in flight. */
  cacheLookupSettled: boolean;
  /**
   * True whenever translation is still actively loading or resolving remaining
   * segments (including progressive complete-row chunks or late trailing
   * sentences after streaming ends), so expanded body ink reveal stays alive.
   */
  translating?: boolean;
  /**
   * True when `translated` has a synthetic trailing ellipsis (`…`) appended for
   * an unresolved tail; expanded body can strip it during ink bloom and render
   * a calm trailing ellipsis separately once the current wave catches up.
   */
  hasPendingTail?: boolean;
}

/**
 * Incrementally translates streaming thinking content sentence-by-sentence
 * without English <-> Chinese flicker:
 * - Each closed sentence/line is translated once and locked in `clientCache`
 *   (and synchronously hydrated from browser `localStorage` on Web).
 * - When an active tail closes into a sentence, the prior live-tail Chinese is
 *   carried seamlessly across the ~100ms handoff window so it never flashes
 *   back to English.
 * - While tokens stream nonstop, the live tail uses a throttle + trailing
 *   cadence (~180ms pause / ~320ms max wait) instead of a pure debounce that
 *   would starve until a pause.
 * - Un-translated raw English tail text is never appended onto translated
 *   Chinese; a subtle ellipsis (`…`) holds the spot while streaming.
 */
export function useStreamingTranslatedThinking(
  text: string,
  phase: "streaming" | "complete",
  enabled: boolean,
  rowKey?: string,
  appActive = true,
  options?: StreamingThinkingTranslationOptions,
): StreamingThinkingTranslation {
  ensureStorageHydrated();
  const lookupProviderGen = useCacheLookupGeneration();
  const cacheOnly = options?.cacheOnly === true;
  const settledFallbackMs = options?.pendingFallbackMs ?? PENDING_FALLBACK_SETTLED_MS;
  const translator = activeTranslator;
  const canLookup = activeCacheLookup !== null;
  const startingEnglish =
    enabled &&
    !cacheOnly &&
    translator !== null &&
    phase === "streaming" &&
    isLikelyStartingEnglish(text);
  const eligible = useMemo(
    () =>
      enabled &&
      (translator !== null || (cacheOnly && canLookup)) &&
      text.length <= MAX_TRANSLATE_TEXT_LENGTH &&
      needsChineseTranslation(text),
    [enabled, translator, cacheOnly, canLookup, text],
  );

  const mountedRef = useRef<boolean>(true);
  const rowEpochRef = useRef<number>(0);
  const prevRowKeyRef = useRef<string | undefined>(rowKey);
  const wasStreamingRef = useRef<boolean>(phase === "streaming");
  const prevTextRef = useRef<string>(text);
  const segFallbackRef = useRef<Map<number, { sourcePrefix: string; translated: string }>>(new Map());
  const lockedFirstMarqueeTailRef = useRef<{ epoch: number; translated: string }>({
    epoch: -1,
    translated: "",
  });
  const tailLastRunRef = useRef<number>(0);
  const tailInflightRef = useRef<symbol | null>(null);
  const tailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tailDeadlineRef = useRef<number>(0);
  const prevTailIndexRef = useRef<number>(-1);

  const rowKeySwitched =
    rowKey !== undefined &&
    prevRowKeyRef.current !== undefined &&
    rowKey !== prevRowKeyRef.current;
  const textChanged = text !== prevTextRef.current;
  const grewSameRow = prevTextRef.current !== "" && text.startsWith(prevTextRef.current);

  if (rowKeySwitched || (textChanged && !grewSameRow)) {
    rowEpochRef.current += 1;
    wasStreamingRef.current = phase === "streaming";
    segFallbackRef.current.clear();
    lockedFirstMarqueeTailRef.current = { epoch: -1, translated: "" };
    tailLastRunRef.current = 0;
    tailInflightRef.current = null;
    prevTailIndexRef.current = -1;
  }
  prevRowKeyRef.current = rowKey;
  prevTextRef.current = text;
  if (phase === "streaming") {
    wasStreamingRef.current = true;
  }

  const rowEpoch = rowEpochRef.current;

  const [version, setVersion] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const [lookupSettledToken, setLookupSettledToken] = useState<string>("");
  const [liveTail, setLiveTail] = useState<{
    epoch: number;
    index: number;
    source: string;
    translated: string;
  }>({
    epoch: -1,
    index: -1,
    source: "",
    translated: "",
  });
  const [placeholderTimedOutState, setPlaceholderTimedOutState] = useState<{
    epoch: number;
    timedOut: boolean;
  }>({ epoch: -1, timedOut: false });
  const [settledTimedOutState, setSettledTimedOutState] = useState<{
    epoch: number;
    timedOut: boolean;
  }>({ epoch: -1, timedOut: false });

  const placeholderTimedOut =
    placeholderTimedOutState.epoch === rowEpoch && placeholderTimedOutState.timedOut;
  const settledTimedOut =
    settledTimedOutState.epoch === rowEpoch && settledTimedOutState.timedOut;

  const fullCacheHit = eligible ? getClientCachedTranslation(text) ?? "" : "";
  const lookupToken = `${rowEpoch}:${text.length}:${phase}:${lookupProviderGen}`;
  // Track whether this row started in cacheOnly (collapsed history) and was
  // subsequently expanded (`cacheOnly: true -> false`). Expanding immediately
  // unblocks upstream translation even if an earlier collapsed lookup is stalled.
  const prevCacheOnlyRef = useRef<{ epoch: number; cacheOnly: boolean }>({
    epoch: rowEpoch,
    cacheOnly,
  });
  const expandedFromCacheOnlyRef = useRef<number>(-1);
  if (prevCacheOnlyRef.current.epoch !== rowEpoch) {
    prevCacheOnlyRef.current = { epoch: rowEpoch, cacheOnly };
    expandedFromCacheOnlyRef.current = -1;
  } else {
    if (prevCacheOnlyRef.current.cacheOnly && !cacheOnly) {
      expandedFromCacheOnlyRef.current = rowEpoch;
    }
    prevCacheOnlyRef.current.cacheOnly = cacheOnly;
  }
  const expandedPastCollapsedLookup =
    !cacheOnly && expandedFromCacheOnlyRef.current === rowEpoch;
  const needsRemoteCacheLookup =
    eligible &&
    canLookup &&
    phase === "complete" &&
    fullCacheHit === "" &&
    retryNonce === 0;
  const cacheLookupSettled =
    !needsRemoteCacheLookup ||
    lookupSettledToken === lookupToken ||
    expandedPastCollapsedLookup;

  const segments = useMemo(() => {
    if (!eligible || fullCacheHit !== "") return [];
    if (phase === "complete" && !wasStreamingRef.current) {
      if (text.length > PROGRESSIVE_COMPLETE_THRESHOLD_CHARS) {
        const { pieces, seps } = splitTranslationChunks(text, PROGRESSIVE_COMPLETE_CHUNK_CHARS);
        if (pieces.length > 1) {
          return pieces.map((piece, idx) => ({
            text: piece,
            sep: seps[idx] ?? "",
            closed: true,
            isCode: false,
          }));
        }
      }
      return [];
    }
    return splitStreamingThinkingSegments(text, phase);
  }, [eligible, fullCacheHit, phase, text, rowEpoch]);

  const useIncremental =
    eligible &&
    fullCacheHit === "" &&
    (phase === "streaming" || wasStreamingRef.current || segments.length > 1);

  const segmentHints = useMemo(
    () => segments.map((_, index) => buildTranslationContextHint(segments, index)),
    [segments],
  );

  const lastClassification = useRef<{ segments: typeof segments; flags: boolean[] } | null>(null);
  const translatable = useMemo(() => {
    const previous = lastClassification.current;
    const flags = segments.map((segment, index) => {
      if (!segment.text || segment.isCode) return false;
      const earlier = previous?.segments[index];
      if (previous && earlier && !earlier.isCode && earlier.text === segment.text) {
        return previous.flags[index]!;
      }
      if (hasClientCachedTranslation(segment.text, segmentHints[index])) return true;
      return needsChineseTranslation(segment.text);
    });
    lastClassification.current = { segments, flags };
    return flags;
  }, [segments, segmentHints]);

  const openTailInfo = useMemo(() => {
    if (cacheOnly || !useIncremental || phase !== "streaming" || segments.length === 0) {
      return { index: -1, text: "", contextHint: undefined as string | undefined };
    }
    const index = segments.length - 1;
    const last = segments[index]!;
    if (last.closed || last.isCode) return { index: -1, text: "", contextHint: undefined as string | undefined };
    // Prioritize earlier unresolved closed segments: avoid spending RPC slots on
    // a partial tail that is blocked behind the in-order barrier anyway.
    for (let i = 0; i < index; i += 1) {
      const seg = segments[i]!;
      if (seg.closed && translatable[i] && !hasClientCachedTranslation(seg.text, segmentHints[i])) {
        return { index: -1, text: "", contextHint: undefined as string | undefined };
      }
    }
    const trimmed = last.text.trim();
    const minChars = index === 0 ? LIVE_TAIL_MIN_CHARS : LIVE_TAIL_MIN_CHARS_SUBSEQUENT;
    if (trimmed.length < minChars || !translatable[index]) {
      return { index: -1, text: "", contextHint: undefined as string | undefined };
    }
    return { index, text: trimmed, contextHint: segmentHints[index] };
  }, [cacheOnly, useIncremental, phase, segments, segmentHints, translatable, version, appActive]);

  const latestTailRef = useRef<{
    epoch: number;
    index: number;
    text: string;
    contextHint?: string;
    eligible: boolean;
    translator: ThinkingTranslatorFn | null;
  }>({
    epoch: rowEpoch,
    index: openTailInfo.index,
    text: openTailInfo.text,
    contextHint: openTailInfo.contextHint,
    eligible: eligible && !cacheOnly,
    translator,
  });
  latestTailRef.current = {
    epoch: rowEpoch,
    index: openTailInfo.index,
    text: openTailInfo.text,
    contextHint: openTailInfo.contextHint,
    eligible: eligible && !cacheOnly,
    translator,
  };

  const retryContextRef = useRef({
    rowEpoch,
    text,
    useIncremental,
    segments,
    segmentHints,
    translatable,
  });
  retryContextRef.current = {
    rowEpoch,
    text,
    useIncremental,
    segments,
    segmentHints,
    translatable,
  };

  const retryFailed = useMemo(
    () => () => {
      const current = retryContextRef.current;
      if (!current.useIncremental) {
        failureCooldown.delete(buildClientCacheKey(current.text));
      } else {
        for (let i = 0; i < current.segments.length; i += 1) {
          const seg = current.segments[i]!;
          if (!seg.closed || !current.translatable[i]) continue;
          const hint = current.segmentHints[i];
          if (!hasClientCachedTranslation(seg.text, hint)) {
            failureCooldown.delete(buildClientCacheKey(seg.text, hint));
          }
        }
      }
      setPlaceholderTimedOutState({ epoch: current.rowEpoch, timedOut: false });
      setSettledTimedOutState({ epoch: current.rowEpoch, timedOut: false });
      setRetryNonce((n) => n + 1);
    },
    [],
  );

  const liveTailRef = useRef(liveTail);
  liveTailRef.current = liveTail;
  const appActiveRef = useRef<boolean>(appActive);
  appActiveRef.current = appActive;

  const clearTailTimer = () => {
    if (tailTimerRef.current !== null) {
      clearTimeout(tailTimerRef.current);
      tailTimerRef.current = null;
    }
    tailDeadlineRef.current = 0;
  };

  // Track component unmount and clean up any pending live-tail timer.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      tailInflightRef.current = null;
      clearTailTimer();
    };
  }, []);

  // Reset per-row transient state when switching to an unrelated thought or toggling mode.
  useEffect(() => {
    setPlaceholderTimedOutState((prev) =>
      prev.epoch === rowEpoch && !prev.timedOut ? prev : { epoch: rowEpoch, timedOut: false },
    );
    setSettledTimedOutState((prev) =>
      prev.epoch === rowEpoch && !prev.timedOut ? prev : { epoch: rowEpoch, timedOut: false },
    );
    setLiveTail((prev) =>
      prev.epoch === rowEpoch
        ? prev
        : { epoch: rowEpoch, index: -1, source: "", translated: "" },
    );
    clearTailTimer();
  }, [rowEpoch, enabled, translator !== null, fullCacheHit !== ""]);

  // Effect 0: Zero-upstream batch lookup against daemon persisted cache for completed rows.
  useEffect(() => {
    if (!appActive || !needsRemoteCacheLookup) return;
    if (lookupSettledToken === lookupToken) return;

    const lookupItems: Array<{ text: string; contextHint?: string }> = [{ text }];
    if (useIncremental) {
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (!seg.closed || !translatable[i]) continue;
        const hint = segmentHints[i];
        if (hasClientCachedTranslation(seg.text, hint)) continue;
        lookupItems.push({
          text: seg.text,
          contextHint: hint,
        });
      }
    }

    const req = requestRemoteCacheLookup(lookupItems);
    if (!req) {
      setLookupSettledToken(lookupToken);
      return;
    }

    let cancelled = false;
    void req.then((anyHit) => {
      if (cancelled) return;
      setLookupSettledToken(lookupToken);
      if (anyHit) setVersion((v) => v + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [appActive, needsRemoteCacheLookup, lookupSettledToken, lookupToken, text, useIncremental, segments, segmentHints, translatable]);

  // Effect 1: Translate closed segments (incremental mode) or whole text (historical complete mode).
  useEffect(() => {
    if (cacheOnly || !appActive || !eligible || translator === null || fullCacheHit !== "") return;
    if (!cacheLookupSettled) return;
    let cancelled = false;
    const bump = () => {
      if (!cancelled) setVersion((v) => v + 1);
    };

    if (!useIncremental) {
      const req = requestCachedTranslation(translator, text);
      if (req) {
        void req.then(() => {
          bump();
        });
      }
      return () => {
        cancelled = true;
      };
    }

    for (let index = 0; index < segments.length; index += 1) {
      const seg = segments[index]!;
      if (!seg.closed || !translatable[index]) continue;
      const hint = segmentHints[index];
      if (hasClientCachedTranslation(seg.text, hint)) continue;
      const req = requestCachedTranslation(translator, seg.text, hint);
      if (req) {
        void req.then(() => {
          bump();
        });
      }
    }

    return () => {
      cancelled = true;
    };
  }, [cacheOnly, appActive, eligible, translator, fullCacheHit, cacheLookupSettled, useIncremental, segments, segmentHints, translatable, text, retryNonce]);

  // Effect 2: Fixed-deadline throttle + trailing translation of the live unclosed tail.
  // Never cancels an in-flight RPC merely because more tokens arrived on the same sentence,
  // and always schedules a follow-up in `finally` if newer tokens arrived while in flight.
  const scheduleLiveTailRef = useRef<() => void>(() => undefined);
  scheduleLiveTailRef.current = () => {
    const latest = latestTailRef.current;
    if (!appActiveRef.current || !mountedRef.current || !latest.eligible || latest.translator === null || !latest.text) {
      clearTailTimer();
      return;
    }
    const currentLive = liveTailRef.current;
    if (
      currentLive.epoch === latest.epoch &&
      currentLive.index === latest.index &&
      currentLive.source === latest.text &&
      currentLive.translated !== ""
    ) {
      clearTailTimer();
      return;
    }
    const cachedTail = getClientCachedTranslation(latest.text, latest.contextHint);
    if (cachedTail !== undefined) {
      clearTailTimer();
      const prevFallback = segFallbackRef.current.get(latest.index);
      if (!prevFallback || latest.text.length >= prevFallback.sourcePrefix.length) {
        segFallbackRef.current.set(latest.index, {
          sourcePrefix: latest.text,
          translated: cachedTail,
        });
      }
      setLiveTail({
        epoch: latest.epoch,
        index: latest.index,
        source: latest.text,
        translated: cachedTail,
      });
      return;
    }
    if (isInFailureCooldown(latest.text, latest.contextHint)) {
      clearTailTimer();
      return;
    }
    if (tailInflightRef.current) {
      return;
    }

    const now = Date.now();
    const sinceLast = now - tailLastRunRef.current;
    const desiredDelay =
      tailLastRunRef.current === 0 || sinceLast >= LIVE_TAIL_MAX_WAIT_MS
        ? 40
        : Math.min(LIVE_TAIL_TRAILING_MS, Math.max(40, LIVE_TAIL_MAX_WAIT_MS - sinceLast));
    const desiredAt = now + desiredDelay;

    // Keep an existing earlier deadline so nonstop fast token streams cannot starve the timer.
    if (tailTimerRef.current !== null && tailDeadlineRef.current > 0 && tailDeadlineRef.current <= desiredAt) {
      return;
    }

    clearTailTimer();
    tailDeadlineRef.current = desiredAt;
    tailTimerRef.current = setTimeout(() => {
      tailTimerRef.current = null;
      tailDeadlineRef.current = 0;
      if (!appActiveRef.current) return;
      const current = latestTailRef.current;
      if (
        !mountedRef.current ||
        !current.eligible ||
        current.translator === null ||
        !current.text ||
        tailInflightRef.current
      ) {
        return;
      }
      if (isInFailureCooldown(current.text, current.contextHint)) return;

      const targetEpoch = current.epoch;
      const targetIndex = current.index;
      const targetText = current.text;
      const targetContextHint = current.contextHint;
      const targetKey = buildClientCacheKey(targetText, targetContextHint);
      const fn = current.translator;

      const request = Symbol();
      tailInflightRef.current = request;
      const ownsTail = () => mountedRef.current && targetEpoch === rowEpochRef.current && tailInflightRef.current === request;
      tailLastRunRef.current = Date.now();

      const tailCall = targetContextHint
        ? fn(targetText, "zh-CN", { contextHint: targetContextHint })
        : fn(targetText, "zh-CN");
      void tailCall
        .then((out) => {
          if (!ownsTail()) return;
          const clean = typeof out === "string" ? out.trim() : "";
          if (!clean || clean === targetText) {
            rememberFailureCooldown(targetKey);
            return;
          }
          failureCooldown.delete(targetKey);
          const prevFallback = segFallbackRef.current.get(targetIndex);
          if (!prevFallback || targetText.length >= prevFallback.sourcePrefix.length) {
            segFallbackRef.current.set(targetIndex, {
              sourcePrefix: targetText,
              translated: clean,
            });
          }
          setLiveTail((prev) => {
            if (
              prev.epoch === targetEpoch &&
              prev.index === targetIndex &&
              prev.source.length > targetText.length &&
              prev.source.startsWith(targetText)
            ) {
              return prev;
            }
            return {
              epoch: targetEpoch,
              index: targetIndex,
              source: targetText,
              translated: clean,
            };
          });
        })
        .catch(() => {
          if (ownsTail()) rememberFailureCooldown(targetKey);
        })
        .finally(() => {
          if (!ownsTail()) return;
          tailInflightRef.current = null;
          const after = latestTailRef.current;
          if (
            after.epoch === targetEpoch &&
            after.eligible &&
            after.translator !== null &&
            after.text &&
            (after.index !== targetIndex || after.text !== targetText)
          ) {
            scheduleLiveTailRef.current();
          }
        });
    }, desiredDelay);
  };

  useEffect(() => {
    if (!eligible || translator === null || !openTailInfo.text) {
      prevTailIndexRef.current = -1;
      clearTailTimer();
      return;
    }
    if (prevTailIndexRef.current !== openTailInfo.index) {
      prevTailIndexRef.current = openTailInfo.index;
      clearTailTimer();
    }
    scheduleLiveTailRef.current();
  }, [appActive, eligible, translator, rowEpoch, openTailInfo.index, openTailInfo.text]);

  const computeResult = (): {
    output: StreamingThinkingTranslation;
    allTranslatableResolved: boolean;
  } => {
    if (!eligible) {
      const pending = startingEnglish && !placeholderTimedOut;
      return {
        output: {
          translated: "",
          marqueeTranslated: "",
          latestTranslatedLine: "",
          pending,
          failedCount: 0,
          retryFailed,
          cacheLookupSettled: true,
          translating: pending,
          hasPendingTail: false,
        },
        allTranslatableResolved: false,
      };
    }

    if (fullCacheHit !== "") {
      const lines = fullCacheHit.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return {
        output: {
          translated: fullCacheHit,
          marqueeTranslated: fullCacheHit,
          latestTranslatedLine: (lines[lines.length - 1] ?? fullCacheHit).replaceAll("**", ""),
          pending: false,
          failedCount: 0,
          retryFailed,
          cacheLookupSettled: true,
          translating: false,
          hasPendingTail: false,
        },
        allTranslatableResolved: true,
      };
    }

    if (!useIncremental) {
      const inCooldown = isInFailureCooldown(text);
      const failedCount = !cacheOnly && (inCooldown || placeholderTimedOut) ? 1 : 0;
      const pending = !cacheOnly && !inCooldown && !placeholderTimedOut;
      return {
        output: {
          translated: "",
          marqueeTranslated: "",
          latestTranslatedLine: "",
          pending,
          failedCount,
          retryFailed,
          cacheLookupSettled,
          translating: pending,
          hasPendingTail: false,
        },
        allTranslatableResolved: false,
      };
    }

    let hasAnyTranslation = false;
    let hasActiveTranslatable = false;
    let allTranslatableResolved = phase === "complete";
    let hasUnresolvedTail = false;
    let failedCount = 0;
    let assembled = "";
    let marqueeAssembled = "";
    let marqueeStopped = false;
    let latestTranslatedLine = "";

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (!seg.text) {
        assembled += seg.sep;
        if (!marqueeStopped) marqueeAssembled += seg.sep;
        continue;
      }
      if (!translatable[i]) {
        // Keep code blocks / already-Chinese text verbatim; suppress tiny trailing
        // English fragments while streaming so raw English words don't pop in at the end.
        if (!seg.isCode && !seg.closed && phase === "streaming" && isLikelyStartingEnglish(seg.text)) {
          hasUnresolvedTail = true;
          hasActiveTranslatable = true;
          marqueeStopped = true;
          continue;
        }
        assembled += seg.text + seg.sep;
        if (
          !marqueeStopped &&
          (seg.closed || seg.isCode || /[\u4e00-\u9fff]/.test(seg.text))
        ) {
          marqueeAssembled += seg.text + seg.sep;
        } else if (!seg.closed) {
          marqueeStopped = true;
        }
        continue;
      }
      const leadingSpace = seg.text.slice(0, seg.text.length - seg.text.trimStart().length);
      if (seg.closed) {
        const segHint = segmentHints[i];
        const hit = getClientCachedTranslation(seg.text, segHint);
        if (hit !== undefined) {
          hasAnyTranslation = true;
          segFallbackRef.current.set(i, { sourcePrefix: seg.text.trim(), translated: hit });
          assembled += leadingSpace + hit + seg.sep;
          if (!marqueeStopped) {
            marqueeAssembled += leadingSpace + hit + seg.sep;
          }
          const clean = hit.replaceAll("**", "").trim();
          if (clean) latestTranslatedLine = clean;
        } else {
          allTranslatableResolved = false;
          const inCooldown = isInFailureCooldown(seg.text, segHint);
          if (!cacheOnly && (inCooldown || (phase === "complete" && settledTimedOut))) {
            failedCount += 1;
          }
          if (phase === "complete" && (cacheOnly || inCooldown || settledTimedOut)) {
            // Segment failed/echoed into cooldown or settled grace window expired:
            // fall back verbatim to source text so completed thoughts never drop or hang.
            assembled += seg.text + seg.sep;
            if (!marqueeStopped) {
              marqueeAssembled += seg.text + seg.sep;
            }
          } else {
            marqueeStopped = true;
            if (!inCooldown) hasActiveTranslatable = true;
            // Seamless handoff while the full closed sentence is still translating:
            // carry prior liveTail prefix briefly instead of flashing back to English.
            const prev = segFallbackRef.current.get(i);
            const trimmedClosed = seg.text.trim();
            if (
              prev &&
              !inCooldown &&
              (trimmedClosed.startsWith(prev.sourcePrefix) || prev.sourcePrefix.startsWith(trimmedClosed))
            ) {
              hasAnyTranslation = true;
              assembled += leadingSpace + prev.translated + seg.sep;
              const clean = prev.translated.replaceAll("**", "").trim();
              if (clean) latestTranslatedLine = clean;
            } else {
              // Strict monotonic in-order barrier: later closed sentences still
              // translate concurrently into `clientCache`, but never jump ahead
              // of an unresolved earlier sentence (preventing mid-stream rewrite flashes).
              hasUnresolvedTail = true;
              break;
            }
          }
        }
        continue;
      }

      // Active unclosed streaming tail: show latest translated Chinese tail in the
      // expanded body if available, while keeping `marqueeAssembled` strictly locked
      // to closed segments so Chinese word-order inversions never repeat words on the marquee.
      marqueeStopped = true;
      const trimmedTail = seg.text.trim();
      const prev = segFallbackRef.current.get(i);
      const fromLiveTail =
        liveTail.epoch === rowEpoch &&
        liveTail.index === i &&
        liveTail.translated !== "" &&
        (trimmedTail === liveTail.source || trimmedTail.startsWith(liveTail.source))
          ? liveTail.translated
          : "";
      const fromPrev =
        fromLiveTail === "" &&
        prev &&
        (trimmedTail === prev.sourcePrefix || trimmedTail.startsWith(prev.sourcePrefix))
          ? prev.translated
          : "";
      const usableLiveTail = fromLiveTail || fromPrev;
      if (usableLiveTail !== "") {
        hasAnyTranslation = true;
        assembled += leadingSpace + usableLiveTail + seg.sep;
        latestTranslatedLine = usableLiveTail.replaceAll("**", "").trim();
        if (i === 0 && marqueeAssembled.trim() === "" && trimmedTail.length >= 200) {
          if (
            lockedFirstMarqueeTailRef.current.epoch !== rowEpoch ||
            lockedFirstMarqueeTailRef.current.translated === ""
          ) {
            lockedFirstMarqueeTailRef.current = {
              epoch: rowEpoch,
              translated: leadingSpace + usableLiveTail,
            };
          }
          marqueeAssembled = lockedFirstMarqueeTailRef.current.translated;
        }
      } else {
        hasUnresolvedTail = true;
        if (!isInFailureCooldown(trimmedTail, segmentHints[i])) hasActiveTranslatable = true;
      }
    }

    if (!hasAnyTranslation) {
      const pending = !cacheOnly && hasActiveTranslatable && !placeholderTimedOut && !settledTimedOut;
      return {
        output: {
          translated: "",
          marqueeTranslated: "",
          latestTranslatedLine: "",
          pending,
          failedCount,
          retryFailed,
          cacheLookupSettled,
          translating: pending,
          hasPendingTail: false,
        },
        allTranslatableResolved: false,
      };
    }

    const appendedTailEllipsis =
      (phase === "streaming" || !allTranslatableResolved) && hasUnresolvedTail && assembled.trim() !== "";
    if (appendedTailEllipsis) {
      assembled = assembled.trimEnd() + "…";
    }

    const finalMarquee = marqueeAssembled.trim() !== "" ? marqueeAssembled : "";
    const translating =
      !cacheOnly &&
      !allTranslatableResolved &&
      (hasActiveTranslatable || (!settledTimedOut && (phase === "streaming" || hasUnresolvedTail)));

    return {
      output: {
        translated: assembled,
        marqueeTranslated: finalMarquee,
        latestTranslatedLine,
        pending: false,
        failedCount,
        retryFailed,
        cacheLookupSettled,
        translating,
        hasPendingTail: appendedTailEllipsis,
      },
      allTranslatableResolved,
    };
  };

  const { output: result, allTranslatableResolved } = computeResult();

  // Persist completed assembled translation in an effect (never during render).
  const completedCacheCandidate =
    useIncremental && phase === "complete" && allTranslatableResolved && result.translated !== ""
      ? result.translated
      : "";
  useEffect(() => {
    if (!completedCacheCandidate || fullCacheHit !== "") return;
    rememberClientTranslation(text, completedCacheCandidate);
  }, [text, completedCacheCandidate, fullCacheHit]);

  // Safety timeout 1: if initial translation stalls before any segment resolves,
  // drop `pending` so the user gracefully sees the original text.
  useEffect(() => {
    if (cacheOnly || !appActive || !result.pending) return;
    const waitMs = phase === "streaming" ? PENDING_FALLBACK_STREAMING_MS : settledFallbackMs;
    const timer = setTimeout(() => {
      setPlaceholderTimedOutState({ epoch: rowEpoch, timedOut: true });
    }, waitMs);
    return () => clearTimeout(timer);
  }, [cacheOnly, appActive, result.pending, phase, rowEpoch, settledFallbackMs]);

  // Safety timeout 2: when a thought has completed in incremental mode and some
  // segments are still unresolved (even though earlier segments resolved and
  // `result.pending` is false), guarantee fallback to verbatim source segments.
  const needsSettledFallbackTimer =
    !cacheOnly && appActive && useIncremental && phase === "complete" && !allTranslatableResolved && !settledTimedOut;
  useEffect(() => {
    if (!needsSettledFallbackTimer) return;
    const timer = setTimeout(() => {
      setSettledTimedOutState({ epoch: rowEpoch, timedOut: true });
    }, settledFallbackMs);
    return () => clearTimeout(timer);
  }, [needsSettledFallbackTimer, rowEpoch, settledFallbackMs]);

  return result;
}
