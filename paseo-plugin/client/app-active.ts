/**
 * Shared foreground/visibility subscription for pausing continuous client
 * animations and timers while the app is backgrounded or the browser tab is
 * hidden, with zero visual impact on foreground rendering.
 *
 * - Native (iOS/Android): subscribes to `AppState.addEventListener("change")`
 *   via a single shared listener that detaches automatically when no active
 *   animation is mounted.
 * - Web: subscribes to `document`'s `visibilitychange` event via the same
 *   shared listener.
 * - Offline Node harnesses: safely guards missing `AppState` / `document` APIs
 *   and stays `true` without registering anything.
 *
 * @module dsh-paseo/client/app-active
 */
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

interface WebVisibilityDocument {
  readonly hidden?: boolean;
  readonly visibilityState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

interface NativeAppStateLike {
  readonly currentState?: string;
  addEventListener?: (
    type: string,
    listener: (nextState: string) => void,
  ) => { remove?: () => void } | undefined;
}

type Listener = (active: boolean) => void;

const listeners = new Set<Listener>();
let detachPlatformListener: (() => void) | null = null;
let cachedActive = true;

function webDoc(): WebVisibilityDocument | null {
  const doc = (globalThis as { document?: WebVisibilityDocument }).document;
  return doc && typeof doc === "object" ? doc : null;
}

function nativeAppState(): NativeAppStateLike | null {
  const state = AppState as unknown as NativeAppStateLike | undefined;
  return state && typeof state === "object" ? state : null;
}

/** Read current foreground/visible state synchronously; defaults to `true` in tests. */
export function isAppActiveNow(): boolean {
  if (Platform?.OS === "web") {
    const doc = webDoc();
    if (doc === null) return true;
    if (typeof doc.hidden === "boolean") return !doc.hidden;
    if (typeof doc.visibilityState === "string") return doc.visibilityState !== "hidden";
    return true;
  }
  const state = nativeAppState();
  if (state !== null && typeof state.currentState === "string" && state.currentState !== "") {
    return state.currentState === "active";
  }
  const doc = webDoc();
  if (doc !== null && typeof doc.hidden === "boolean") {
    return !doc.hidden;
  }
  return true;
}

function broadcast(nextActive: boolean): void {
  if (nextActive === cachedActive) return;
  cachedActive = nextActive;
  for (const listener of Array.from(listeners)) {
    listener(nextActive);
  }
}

function ensurePlatformListener(): void {
  if (detachPlatformListener !== null) return;
  cachedActive = isAppActiveNow();

  if (Platform?.OS === "web") {
    const doc = webDoc();
    if (
      doc !== null &&
      typeof doc.addEventListener === "function" &&
      typeof doc.removeEventListener === "function"
    ) {
      const onVisibility = () => broadcast(isAppActiveNow());
      doc.addEventListener("visibilitychange", onVisibility);
      detachPlatformListener = () => {
        doc.removeEventListener?.("visibilitychange", onVisibility);
      };
    }
    return;
  }

  const state = nativeAppState();
  if (state !== null && typeof state.addEventListener === "function") {
    const sub = state.addEventListener("change", (nextState: string) => {
      broadcast(nextState === "active");
    });
    if (sub && typeof sub.remove === "function") {
      detachPlatformListener = () => {
        sub.remove?.();
      };
    }
  }
}

function releasePlatformListenerIfIdle(): void {
  if (listeners.size === 0 && detachPlatformListener !== null) {
    const detach = detachPlatformListener;
    detachPlatformListener = null;
    detach();
  }
}

/**
 * Subscribe a plain callback (non-React code, e.g. the Antigravity polling
 * controller) to foreground/visibility changes. The platform listener is shared with `useAppActive` and detaches
 * again when the last subscriber of either kind leaves.
 */
export function subscribeAppActive(listener: Listener): () => void {
  ensurePlatformListener();
  cachedActive = isAppActiveNow();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    releasePlatformListenerIfIdle();
  };
}

/**
 * Subscribe to foreground/visibility state only while `enabled` is `true` so
 * settled/historic timeline rows incur zero subscription overhead.
 */
export function useAppActive(enabled = true): boolean {
  const [active, setActive] = useState<boolean>(() => (enabled ? isAppActiveNow() : true));

  useEffect(() => {
    if (!enabled) {
      setActive((prev) => (prev ? prev : true));
      return;
    }
    ensurePlatformListener();
    const current = isAppActiveNow();
    cachedActive = current;
    setActive((prev) => (prev === current ? prev : current));
    const onChange: Listener = (next) => {
      setActive((prev) => (prev === next ? prev : next));
    };
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
      releasePlatformListenerIfIdle();
    };
  }, [enabled]);

  return enabled ? active : true;
}

/** Test-only helper to clear shared listeners between isolated harness runs. */
export function resetAppActiveForTests(): void {
  listeners.clear();
  releasePlatformListenerIfIdle();
  cachedActive = true;
}
