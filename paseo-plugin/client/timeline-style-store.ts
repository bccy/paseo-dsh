/**
 * Shared client-side store for `timelineStyleSettings` and window height.
 *
 * Previously every mounted timeline row (`InlineToolCall`, `InlineThinking`)
 * independently subscribed to `useSettings(timelineStyleSettings)` and
 * `useWindowDimensions()`, multiplying host setting queries and React Native
 * `Dimensions` listeners linearly with conversation length.
 *
 * This module centralizes both subscriptions:
 * - **Settings (single-leader bridge)**: at most one mounted timeline row at a
 *   time mounts the null-rendering `TimelineStyleSync` bridge calling
 *   `useSettings(timelineStyleSettings)` and publishing structurally canonical
 *   snapshots to a lightweight external store (`useSyncExternalStore`). All
 *   other rows share that single subscription and keep identical object
 *   references across unchanged renders so downstream `useMemo` styles stay warm.
 * - **Window height (single listener)**: one shared `Dimensions.addEventListener`
 *   subscription updates only when window height changes, automatically detaching
 *   when the last subscriber unmounts.
 * - **Offline harness safe**: degrades gracefully when minimal test stubs omit
 *   `React.memo`, `React.createElement`, `useSyncExternalStore`, `useSettings`,
 *   or `Dimensions`.
 *
 * @module dsh-paseo/client/timeline-style-store
 */
import { useSettings } from "@getpaseo/plugin/client";
import {
  createElement,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { Dimensions, useWindowDimensions } from "react-native";
import {
  EXPANDED_MAX_HEIGHT_DEFAULT,
  TIMELINE_STYLE_DEFAULTS,
  timelineStyleSettings,
  type TimelineStyleValues,
} from "../shared/settings";
import { ROW_LINE_HEIGHT } from "./tokens";

const useCommitEffect =
  typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

/**
 * Safe `React.memo` wrapper that falls back to the unwrapped component when
 * minimal headless test stubs omit `React.memo`.
 */
export function safeMemo<P extends object>(
  component: (props: P) => ReactElement | null,
): (props: P) => ReactElement | null {
  if (typeof memo === "function") {
    return memo(component) as unknown as (props: P) => ReactElement | null;
  }
  return component;
}

/**
 * Wrap a host-registered component (`addTimelineRenderer`, `addScreen`, etc.)
 * with `React.memo` while exposing a plain function wrapper (`typeof === "function"`),
 * because Paseo's host validator rejects React.memo exotic objects (`typeof === "object"`).
 */
export function memoHostComponent<P extends object>(
  component: (props: P) => ReactElement | null,
): (props: P) => ReactElement | null {
  if (typeof memo !== "function" || typeof createElement !== "function") {
    return component;
  }
  const Memoized = memo(component);
  function HostMemoWrapper(props: P): ReactElement | null {
    return createElement(Memoized, props);
  }
  return HostMemoWrapper;
}

/* -------------------------------------------------------------------------- */
/* Shared timeline style store                                                */
/* -------------------------------------------------------------------------- */

let cachedStyle: TimelineStyleValues = TIMELINE_STYLE_DEFAULTS;
const styleListeners = new Set<() => void>();
const mountedConsumers = new Map<symbol, () => void>();
let leaderToken: symbol | null = null;

function finiteOr(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

/** Merge a partial settings payload over defaults, reusing `cachedStyle` when unchanged. */
export function normalizeTimelineStyle(
  raw: Partial<TimelineStyleValues> | null | undefined,
): TimelineStyleValues {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return TIMELINE_STYLE_DEFAULTS;
  }
  const rowMarginY = finiteOr(raw.rowMarginY, TIMELINE_STYLE_DEFAULTS.rowMarginY);
  const toolRowPaddingY = finiteOr(raw.toolRowPaddingY, TIMELINE_STYLE_DEFAULTS.toolRowPaddingY);
  const toolRowMinHeight = finiteOr(raw.toolRowMinHeight, TIMELINE_STYLE_DEFAULTS.toolRowMinHeight);
  const toolRowGap = finiteOr(raw.toolRowGap, TIMELINE_STYLE_DEFAULTS.toolRowGap);
  const expandedMaxHeight = finiteOr(
    raw.expandedMaxHeight,
    EXPANDED_MAX_HEIGHT_DEFAULT,
  );
  const commandMaxHeightRatio = finiteOr(
    raw.commandMaxHeightRatio,
    TIMELINE_STYLE_DEFAULTS.commandMaxHeightRatio,
  );
  const commandMinHeight = finiteOr(raw.commandMinHeight, TIMELINE_STYLE_DEFAULTS.commandMinHeight);

  if (
    Object.is(cachedStyle.rowMarginY, rowMarginY) &&
    Object.is(cachedStyle.toolRowPaddingY, toolRowPaddingY) &&
    Object.is(cachedStyle.toolRowMinHeight, toolRowMinHeight) &&
    Object.is(cachedStyle.toolRowGap, toolRowGap) &&
    Object.is(cachedStyle.expandedMaxHeight, expandedMaxHeight) &&
    Object.is(cachedStyle.commandMaxHeightRatio, commandMaxHeightRatio) &&
    Object.is(cachedStyle.commandMinHeight, commandMinHeight)
  ) {
    return cachedStyle;
  }

  return {
    rowMarginY,
    toolRowPaddingY,
    toolRowMinHeight,
    toolRowGap,
    expandedMaxHeight,
    commandMaxHeightRatio,
    commandMinHeight,
  };
}

/** Read the latest canonical `TimelineStyleValues` snapshot synchronously. */
export function getTimelineStyleSnapshot(): TimelineStyleValues {
  return cachedStyle;
}

/** Subscribe to canonical `TimelineStyleValues` changes. */
export function subscribeTimelineStyle(listener: () => void): () => void {
  styleListeners.add(listener);
  return () => {
    styleListeners.delete(listener);
  };
}

/**
 * Publish new `timelineStyleSettings` values into the shared store.
 *
 * Structurally identical values are a no-op (zero listener notifications,
 * preserving object identity for downstream `useMemo` consumers).
 */
export function publishTimelineStyle(
  raw: Partial<TimelineStyleValues> | null | undefined,
): TimelineStyleValues {
  const next = normalizeTimelineStyle(raw);
  if (next === cachedStyle) return cachedStyle;
  cachedStyle = next;
  for (const listener of Array.from(styleListeners)) {
    listener();
  }
  return cachedStyle;
}

function useExternalStore<T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => T,
): T {
  if (typeof useSyncExternalStore === "function") {
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  }
  const [value, setValue] = useState<T>(getSnapshot);
  useEffect(() => {
    setValue(getSnapshot());
    return subscribe(() => {
      setValue(getSnapshot());
    });
  }, [subscribe, getSnapshot]);
  return value;
}

/**
 * Null-rendering bridge mounted by the single elected leader row so the entire
 * timeline shares one `useSettings(timelineStyleSettings)` subscription.
 */
export const TimelineStyleSync = safeMemo(function TimelineStyleSync(): ReactElement | null {
  const state =
    typeof useSettings === "function" ? useSettings(timelineStyleSettings) : null;
  const readyValues = state?.status === "ready" ? state.values : null;

  useCommitEffect(() => {
    if (readyValues !== null) {
      publishTimelineStyle(readyValues);
    }
  }, [readyValues]);

  return null;
});

function supportsLeaderBridge(): boolean {
  return (
    typeof memo === "function" &&
    typeof createElement === "function" &&
    typeof useSyncExternalStore === "function"
  );
}

/**
 * Subscribe to the shared `timelineStyleSettings` store.
 *
 * Returns `{ style, sync }` where `sync` is `<TimelineStyleSync />` for the
 * single elected leader row and `null` for every other mounted row. Render
 * `{sync}` inside the row's JSX tree so at most one `useSettings` subscription
 * stays alive across the whole timeline.
 */
export function useTimelineStyle(): {
  readonly style: TimelineStyleValues;
  readonly sync: ReactElement | null;
} {
  if (!supportsLeaderBridge()) {
    // Minimal headless test harnesses (`thinking-check.cjs`, `tool-call-check.cjs`)
    // stub `useSettings` as a pure synchronous reader and may not mount child
    // components; read synchronously and canonicalize against `cachedStyle`.
    const state =
      typeof useSettings === "function" ? useSettings(timelineStyleSettings) : null;
    if (state?.status === "ready") {
      cachedStyle = normalizeTimelineStyle(state.values);
    }
    return { style: cachedStyle, sync: null };
  }

  const style = useExternalStore(subscribeTimelineStyle, getTimelineStyleSnapshot);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("timeline-style-consumer");
  }
  const token = tokenRef.current;
  const [, setLeaderVersion] = useState(0);

  useEffect(() => {
    const bump = () => setLeaderVersion((version) => version + 1);
    mountedConsumers.set(token, bump);
    if (leaderToken === null) {
      leaderToken = token;
      bump();
    }
    return () => {
      mountedConsumers.delete(token);
      if (leaderToken === token) {
        leaderToken = null;
        const nextEntry = mountedConsumers.entries().next().value as
          | [symbol, () => void]
          | undefined;
        if (nextEntry !== undefined) {
          leaderToken = nextEntry[0];
          nextEntry[1]();
        }
      }
    };
  }, [token]);

  const sync = leaderToken === token ? createElement(TimelineStyleSync, null) : null;
  return { style, sync };
}

/** Derived row spacing metrics shared across DSH & Antigravity process rows. */
export interface ResolvedTimelineRowSpacing {
  readonly marginVertical: number;
  readonly paddingVertical: number;
  readonly minHeight: number;
  readonly gap: number;
  readonly lineHeight: number;
  readonly expandedMaxHeight: number;
}

/** Resolve unified process-row rhythm metrics from `TimelineStyleValues`. */
export function resolveTimelineRowSpacing(
  style: TimelineStyleValues,
): ResolvedTimelineRowSpacing {
  return {
    marginVertical: style.rowMarginY,
    paddingVertical: style.toolRowPaddingY,
    minHeight: style.toolRowMinHeight,
    gap: style.toolRowGap,
    lineHeight: Math.min(ROW_LINE_HEIGHT, style.toolRowMinHeight),
    expandedMaxHeight: style.expandedMaxHeight ?? EXPANDED_MAX_HEIGHT_DEFAULT,
  };
}

/* -------------------------------------------------------------------------- */
/* Shared window height store                                                 */
/* -------------------------------------------------------------------------- */

interface DimensionsChangeEvent {
  readonly window?: { readonly width?: number; readonly height?: number };
}

interface DimensionsLike {
  readonly get?: (dim: "window" | "screen") => { readonly width?: number; readonly height?: number } | undefined;
  readonly addEventListener?: (
    type: "change",
    handler: (event: DimensionsChangeEvent) => void,
  ) => { readonly remove?: () => void } | undefined;
}

function dimensionsApi(): DimensionsLike | null {
  const api = Dimensions as unknown as DimensionsLike | undefined;
  return api !== undefined && api !== null && typeof api.get === "function" ? api : null;
}

function readWindowHeightNow(): number {
  const api = dimensionsApi();
  if (api === null) return 0;
  try {
    const h = api.get?.("window")?.height;
    return typeof h === "number" && Number.isFinite(h) && h > 0 ? h : 0;
  } catch {
    return 0;
  }
}

let cachedWindowHeight = readWindowHeightNow();
const windowHeightListeners = new Set<() => void>();
let detachDimensionsListener: (() => void) | null = null;

function ensureDimensionsListener(): void {
  if (detachDimensionsListener !== null) return;
  cachedWindowHeight = readWindowHeightNow();
  const api = dimensionsApi();
  if (api === null || typeof api.addEventListener !== "function") return;
  const sub = api.addEventListener("change", (event) => {
    const rawHeight = event?.window?.height;
    const nextHeight =
      typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 0
        ? rawHeight
        : readWindowHeightNow();
    if (Math.round(nextHeight) === Math.round(cachedWindowHeight)) return;
    cachedWindowHeight = nextHeight;
    for (const listener of Array.from(windowHeightListeners)) {
      listener();
    }
  });
  if (sub && typeof sub.remove === "function") {
    detachDimensionsListener = () => {
      sub.remove?.();
    };
  }
}

function releaseDimensionsListenerIfIdle(): void {
  if (windowHeightListeners.size === 0 && detachDimensionsListener !== null) {
    const detach = detachDimensionsListener;
    detachDimensionsListener = null;
    detach();
  }
}

/** Read current window height synchronously (`0` when unavailable). */
export function getSharedWindowHeight(): number {
  return cachedWindowHeight;
}

/** Subscribe to window height changes via one shared `Dimensions` listener. */
export function subscribeSharedWindowHeight(listener: () => void): () => void {
  ensureDimensionsListener();
  windowHeightListeners.add(listener);
  return () => {
    windowHeightListeners.delete(listener);
    releaseDimensionsListenerIfIdle();
  };
}

/**
 * Subscribe to the shared window height without per-row `useWindowDimensions`.
 *
 * Falls back to `useWindowDimensions().height` only in minimal headless stubs
 * that mock `useWindowDimensions` without `Dimensions`.
 */
export function useSharedWindowHeight(): number {
  if (dimensionsApi() !== null) {
    return useExternalStore(subscribeSharedWindowHeight, getSharedWindowHeight);
  }
  if (typeof useWindowDimensions === "function") {
    const dims = useWindowDimensions();
    const h = dims?.height;
    return typeof h === "number" && Number.isFinite(h) && h > 0 ? h : 0;
  }
  return 0;
}

/** Combined shared style + window height hook for rows with dynamic command scroll caps. */
export function useTimelineStyleAndWindow(): {
  readonly style: TimelineStyleValues;
  readonly windowHeight: number;
  readonly sync: ReactElement | null;
} {
  const { style, sync } = useTimelineStyle();
  const windowHeight = useSharedWindowHeight();
  return { style, windowHeight, sync };
}

/** Reset module-level stores and listeners between isolated test runs. */
export function resetTimelineStyleStoreForTests(): void {
  cachedStyle = TIMELINE_STYLE_DEFAULTS;
  styleListeners.clear();
  mountedConsumers.clear();
  leaderToken = null;
  windowHeightListeners.clear();
  releaseDimensionsListenerIfIdle();
  cachedWindowHeight = readWindowHeightNow();
}
