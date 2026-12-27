/**
 * Client-side memory cache and React hook for automatic Chinese
 * translation of runtime errors across every provider (Claude, Codex, DSH,
 * Antigravity) when the plugin UI locale is `zh-CN`.
 *
 * Layer 1 runs synchronously from `shared/error-translate` (local rule table).
 * Only errors the local rules cannot render are sent to the daemon's fast
 * model through the `error.translate` RPC (Layer 2). Results stay in memory
 * for the lifetime of the client; the daemon's private disk cache is the
 * durable layer, so reopened sessions re-read cached translations without
 * another model call and browser storage never holds local paths.
 *
 * Deliberately imports zero `@getpaseo/plugin` modules so offline Node harnesses
 * can import this module without stubbing RPC helpers.
 *
 * @module dsh-paseo/client/error-translate
 */
import { useEffect, useMemo, useState } from "react";
import {
  needsErrorTranslation,
  splitErrorForTranslation,
  translateLocalError,
  validateTranslatedError,
  type LocalErrorTranslation,
} from "../shared/error-translate";
import type { Locale } from "./locale";

export type ErrorTranslatorFn = (request: {
  text: string;
  target: "zh-CN";
}) => Promise<string>;

export interface ErrorTranslationOptions {
  /**
   * Disables Layer 2 remote work only (e.g. rows that are not failures).
   * Layer 1 local rules still render synchronously when the locale is `zh-CN`.
   */
  readonly enabled?: boolean;
}

export interface ErrorTranslationState {
  /** Layer 1 Chinese rendering, only when the active locale is `zh-CN`. */
  readonly local: LocalErrorTranslation | undefined;
  /** Layer 2 translated full error text, or `undefined` until it arrives. */
  readonly remote: string | undefined;
  /**
   * True while a remote translation is in flight and still inside the short
   * anti-flash window; after that callers should fall back to the raw error.
   */
  readonly pending: boolean;
  /** True when the daemon RPC translator is registered. */
  readonly translatorRegistered: boolean;
}

const MAX_CLIENT_CACHE = 400;
const MAX_CLIENT_INFLIGHT = 3;
const MAX_RPC_TEXT = 3900;
const FAILURE_COOLDOWN_MS = 60_000;
const MAX_FAILURE_COOLDOWN = 200;
const PENDING_VISIBLE_MS = 2_200;

let activeTranslator: ErrorTranslatorFn | null = null;
let translatorVersion = 0;
let cacheVersion = 0;
let activeClientRequests = 0;
const clientWaiters: Array<() => void> = [];
const remoteCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | undefined>>();
/** When each in-flight request started, so the placeholder window is never restarted. */
const requestedAt = new Map<string, number>();
const failureCooldown = new Map<string, number>();
const listeners = new Set<() => void>();

/** Stable non-cryptographic key for the in-memory error translation cache. */
export function errorCacheKey(raw: string): string {
  const text = raw.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}:${text.length}`;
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

function storeTranslatedError(cacheKey: string, translated: string): void {
  const clean = translated.trim();
  if (clean === "") return;
  remoteCache.delete(cacheKey);
  remoteCache.set(cacheKey, clean);
  while (remoteCache.size > MAX_CLIENT_CACHE) {
    const oldest = remoteCache.keys().next().value;
    if (oldest === undefined) break;
    remoteCache.delete(oldest);
  }
  cacheVersion += 1;
  notifyListeners();
}

/** Synchronous cache lookup for 0ms hits across re-renders. */
export function getCachedErrorTranslation(cacheKey: string): string | undefined {
  return remoteCache.get(cacheKey);
}

/** True when a live Layer 2 translator is registered. */
export function isErrorTranslatorRegistered(): boolean {
  return activeTranslator !== null;
}

/** Register the live RPC-backed error translator (called from `index.client.tsx`). */
export function registerErrorTranslator(fn: ErrorTranslatorFn): () => void {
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

function rememberFailure(cacheKey: string): void {
  failureCooldown.delete(cacheKey);
  failureCooldown.set(cacheKey, Date.now());
  while (failureCooldown.size > MAX_FAILURE_COOLDOWN) {
    const oldest = failureCooldown.keys().next().value;
    if (oldest === undefined) break;
    failureCooldown.delete(oldest);
  }
  cacheVersion += 1;
  notifyListeners();
}

function isInFailureCooldown(cacheKey: string, now = Date.now()): boolean {
  const failedAt = failureCooldown.get(cacheKey);
  if (failedAt === undefined) return false;
  if (now - failedAt < FAILURE_COOLDOWN_MS) return true;
  failureCooldown.delete(cacheKey);
  return false;
}

/**
 * True when a partially localized message still carries untranslated English
 * prose (a provider detail tail). Identifiers, paths, URLs and short dynamic
 * tokens such as `boom` stay untouched.
 */
function hasUntranslatedEnglishProse(text: string): boolean {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/(?:~|\.{1,2})?(?:\/[\w.-]+)+/g, " ")
    .replace(/\b[A-Za-z]:\\[\w.\\-]+/g, " ")
    .replace(
      /\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|yaml|yml|py|rs|rb|go|java|cs|cpp|css|scss|html|md|txt|toml|sh|sql|lock|svg|png|jpg|pdf)\b/gi,
      " ",
    )
    .replace(
      /\b(?:[A-Za-z\d]+(?:_[A-Za-z\d]+)+|[a-z][a-z\d]*[A-Z][A-Za-z\d]*|[A-Z][a-z\d]+[A-Z][A-Za-z\d]*)\b/g,
      " ",
    );
  const words = stripped.match(/[A-Za-z]{3,}/g) ?? [];
  return words.length >= 2 || (words.length === 1 && words[0]!.length >= 8);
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

/**
 * Split an error into the part sent over RPC and the part re-appended verbatim
 * (stack frames, plus whatever exceeds the RPC limit), so nothing is dropped.
 */
function splitForRequest(text: string): { readonly head: string; readonly rest: string } {
  const { head, tail } = splitErrorForTranslation(text);
  let request = head;
  let overflow = "";
  if (head.length > MAX_RPC_TEXT) {
    // Cut at a line, else a word, so a token or surrogate pair is not halved.
    let cut = head.lastIndexOf("\n", MAX_RPC_TEXT);
    if (cut <= MAX_RPC_TEXT / 2) cut = head.lastIndexOf(" ", MAX_RPC_TEXT);
    if (cut <= MAX_RPC_TEXT / 2) {
      const last = head.charCodeAt(MAX_RPC_TEXT - 1);
      cut = last >= 0xd800 && last <= 0xdbff ? MAX_RPC_TEXT - 1 : MAX_RPC_TEXT;
    }
    request = head.slice(0, cut);
    overflow = head.slice(cut).replace(/^(?:\n+| )/, "");
  }
  return { head: request.trim(), rest: [overflow, tail].filter((part) => part !== "").join("\n") };
}

/**
 * Request a deduplicated, concurrency-bounded Layer 2 Chinese translation for
 * an English error. Resolves to `undefined` when no translator is registered,
 * the error is already Chinese/technical-only, or the request fails.
 */
export function requestErrorTranslation(raw: string): Promise<string | undefined> {
  const trimmed = raw.trim();
  if (trimmed === "") return Promise.resolve(undefined);
  const cacheKey = errorCacheKey(trimmed);
  const cached = remoteCache.get(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);
  const translator = activeTranslator;
  if (translator === null) return Promise.resolve(undefined);
  if (isInFailureCooldown(cacheKey)) return Promise.resolve(undefined);

  const pending = inflight.get(cacheKey);
  if (pending !== undefined) return pending;

  // A stack-only error, or a Chinese head over an English stack, has nothing to send.
  const { head, rest } = splitForRequest(trimmed);
  if (!needsErrorTranslation(head)) return Promise.resolve(undefined);
  requestedAt.set(cacheKey, Date.now());
  const promise = runWithClientSlot(() => translator({ text: head, target: "zh-CN" }))
    .then((translated) => {
      const clean = typeof translated === "string" ? translated.trim() : "";
      if (clean !== "" && clean !== head && validateTranslatedError(head, clean)) {
        const full = rest === "" ? clean : `${clean}\n${rest}`;
        failureCooldown.delete(cacheKey);
        storeTranslatedError(cacheKey, full);
        return full;
      }
      rememberFailure(cacheKey);
      return undefined;
    })
    .catch(() => {
      rememberFailure(cacheKey);
      return undefined;
    })
    .finally(() => {
      inflight.delete(cacheKey);
      requestedAt.delete(cacheKey);
    });

  inflight.set(cacheKey, promise);
  return promise;
}

/** First non-empty line of an error, used as the collapsed row headline. */
export function errorHeadline(text: string): string {
  const line = text
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part !== "");
  return line ?? "";
}

interface HookSnapshot {
  readonly cacheKey: string;
  readonly remote: string | undefined;
  readonly pending: boolean;
  /** The row already showed an outcome for `cacheKey`; never bring back the placeholder. */
  readonly settled: boolean;
}

/**
 * Subscribe a timeline row to Layer 1 (sync local rules) + Layer 2 (async fast
 * model fallback) Chinese error rendering. In `en` mode nothing is translated
 * and no RPC is issued, so switching `zh-CN <-> en` leaves no residue.
 */
export function useErrorTranslation(
  raw: string,
  locale: Locale,
  options: ErrorTranslationOptions = {},
): ErrorTranslationState {
  const enabled = options.enabled ?? true;
  const trimmed = raw.trim();
  const local = useMemo(() => {
    if (locale !== "zh-CN" || trimmed === "") return undefined;
    return translateLocalError(trimmed);
  }, [locale, trimmed]);
  const cacheKey = useMemo(() => (trimmed === "" ? "" : errorCacheKey(trimmed)), [trimmed]);
  const localStillNeedsRemote =
    local !== undefined &&
    local.complete === false &&
    hasUntranslatedEnglishProse(local.message);
  const requestHead = useMemo(() => splitForRequest(trimmed).head, [trimmed]);
  const wantsRemote =
    enabled &&
    locale === "zh-CN" &&
    needsErrorTranslation(requestHead) &&
    (local === undefined || localStillNeedsRemote);
  const [syncVersion, setSyncVersion] = useState<string>(
    () => `${translatorVersion}:${cacheVersion}`,
  );
  // Before the effect has run, report the placeholder already so the first
  // painted frame does not flash the English text.
  const awaitsRequest = (): boolean =>
    wantsRemote &&
    activeTranslator !== null &&
    !remoteCache.has(cacheKey) &&
    !isInFailureCooldown(cacheKey) &&
    Date.now() - (requestedAt.get(cacheKey) ?? Date.now()) < PENDING_VISIBLE_MS;
  const [snapshot, setSnapshot] = useState<HookSnapshot>(() => ({
    cacheKey,
    remote: cacheKey === "" ? undefined : getCachedErrorTranslation(cacheKey),
    pending: awaitsRequest(),
    settled: false,
  }));

  useEffect(() => {
    const sync = () => setSyncVersion(`${translatorVersion}:${cacheVersion}`);
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  useEffect(() => {
    // Keeps the previous object when nothing changes, so React can bail out.
    const commit = (translated: string | undefined, settle: boolean) =>
      setSnapshot((prev) => {
        const same = prev.cacheKey === cacheKey;
        // One cacheKey is one raw text, so a translation already shown stays valid
        // after the client cache evicts it.
        const remote = translated ?? (same ? prev.remote : undefined);
        const settled = settle || (same && prev.settled);
        return same && prev.remote === remote && !prev.pending && prev.settled === settled
          ? prev
          : { cacheKey, remote, pending: false, settled };
      });
    if (!wantsRemote || cacheKey === "") {
      commit(undefined, false);
      return undefined;
    }
    const cached = getCachedErrorTranslation(cacheKey);
    if (cached !== undefined) {
      commit(cached, true);
      return undefined;
    }
    if (activeTranslator === null) {
      commit(undefined, false);
      return undefined;
    }
    if (isInFailureCooldown(cacheKey)) {
      commit(undefined, true);
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const request = requestErrorTranslation(trimmed);
    // This effect re-runs whenever any row's translation settles; the window is
    // measured from the request, and a row that fell back retries quietly.
    const remaining = (requestedAt.get(cacheKey) ?? Date.now()) + PENDING_VISIBLE_MS - Date.now();
    setSnapshot((prev) => {
      const same = prev.cacheKey === cacheKey;
      const settled = same && prev.settled;
      return { cacheKey, remote: same ? prev.remote : undefined, pending: !settled && remaining > 0, settled };
    });
    if (remaining > 0) {
      timer = setTimeout(() => {
        timer = null;
        if (!cancelled) commit(undefined, true);
      }, remaining);
      (timer as { unref?: () => void }).unref?.();
    }
    void request.then((translated) => {
      if (cancelled) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      commit(translated, true);
    });
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [wantsRemote, cacheKey, trimmed, syncVersion]);

  // A recycled row renders once with the previous error's snapshot.
  const current = snapshot.cacheKey === cacheKey;
  const remote = !wantsRemote
    ? undefined
    : current
      ? snapshot.remote
      : getCachedErrorTranslation(cacheKey);
  const pending = wantsRemote && (current ? snapshot.pending : awaitsRequest());
  return {
    local,
    remote,
    pending,
    translatorRegistered: activeTranslator !== null,
  };
}
