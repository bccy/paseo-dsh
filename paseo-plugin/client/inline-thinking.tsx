/**
 * Inline reasoning row for the Paseo timeline, shaped like dsh web's.
 *
 * dsh web shows a thought as one line: a small label and the current line of
 * the thought together, scrolling while the model thinks, expanding to the
 * full text only when clicked. Paseo's stock reasoning row is a collapsed
 * tool-like row labelled "Thinking".
 *
 * The host's transformer `phase` is not a reliable "still streaming" signal:
 * a thought is `streaming` only while its render-model status is `loading`, so
 * it flips back and forth as chunks settle and would make this row open and
 * close repeatedly. Instead the row watches the text itself grow: while it grows
 * the row stays in its scrolling state, and it settles once the text has stopped
 * arriving and `complete` has held for a short window (`useGrowing`).
 *
 * The text is used **as it arrives**, never through the host's paced reveal
 * (`useRevealedText`). That hook re-plays the reasoning at a rate it owns — its
 * signature takes no speed — so the collapsed preview trailed the expanded one,
 * which always read the raw text. dsh web applies the same preview rule to the
 * live text; this row now does too.
 *
 * @module dsh-paseo/client/inline-thinking
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  Animated,
  Image,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { EXPANDED_MAX_HEIGHT_DEFAULT } from "../shared/settings";
import { notifyAntigravityReplyActivity } from "./antigravity/background-tasks";
import { isAppActiveNow, useAppActive } from "./app-active";
import { isAgentTabVisibleNow, useAgentTabVisible } from "./agent-visibility";
import { animateNativeValue, nativeFrameTime as nowMonotonicMs } from "./native-frames";
import { subscribeDurationTick } from "./shared-duration-ticker";
import {
  getAgentRunningState,
  hasRowAnimated,
  normalizeRowTimestamp,
  noteRender,
  useIsPulseOwner,
} from "./newest";
import { hasRecentLiveActivity } from "./row-cascade";
import {
  AnimatedBodyParagraph,
  RowEntrance,
  SCROLL_BOX_TEST_ID,
  renderInkTrailText,
  shouldCollapseOnBodyPress,
  useInkStreamReveal,
} from "./row-entrance";
import { RowStatusIcon, resolveThinkingIconStatus } from "./row-status-icon";
import { TextShimmer } from "./text-shimmer";
import { currentLocale } from "./locale";
import {
  hasThinkingTranslator,
  prefetchThinkingTranslation,
  useStreamingTranslatedThinking,
  useTranslatedThinking,
} from "./thinking-translate";
import { isPreviewReadyForTranslation, needsChineseTranslation } from "../shared/translate-text";
import {
  EXPANDED_BLOOM_WAVE_WIDTH,
  MARQUEE_LEFT_FADE_PX,
  MARQUEE_RIGHT_FADE_PX,
  SMOOTH_MARQUEE_MIN_PX_PER_SEC,
  advanceLeftScrollCursor,
  advanceSmoothPixelOffset,
  buildExpandedBloomSegments,
  buildHermiteEdgeFadeAlphas,
  buildSmoothMarqueeMask,
  computeAdaptiveNativeWindowSize,
  computeBucketedTrackWidth,
  computePacedMarqueeStep,
  countCodePoints,
  createMarqueeLineFilter,
  findSettledBodySplit,
  formatThinkingDuration,
  normalizeMarqueeUpdate,
  reasoningPreview,
  splitNativeMarqueeChunks,
  stepExpandedInkPacer,
  stepLinearScrollGlide,
  streamingTail,
} from "./thinking-text";
import {
  INDICATOR_STEP_MS,
  MAX_60HZ_FRAME_INTERVAL_MS,
  STREAM_FRAME_INTERVAL_MS,
  advanceFrameBudget,
  type FrameBudgetState,
} from "./stream-reveal";
import { useTimelineStyle } from "./timeline-style-store";
import {
  BODY_INDENT,
  FRAMELESS_BORDER_WIDTH,
  FRAMELESS_PADDING_LEFT,
  ROW_FONT_SIZE,
  ROW_GAP,
  ROW_LINE_HEIGHT,
  withAlpha,
} from "./tokens";
import { useLocaleText } from "./use-locale";

/**
 * DSH's thinking icon (`PROCESS_ICONS.thinking` = `IconThinkOutlineRegular`:
 * two petals crossed on the diagonal plus a filled centre dot, `viewBox 16`,
 * 1px stroke, drawn at 16). Rasterized at exactly 4x and shown at 16 so the
 * stroke lands on whole pixels; `tintColor` replaces `currentColor`.
 */
const THINK_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAIVUlEQVR4nOxbe5COVRh/JCnjUkREucWEyCSFmtKs2RQ2urikxpZmkqaZYlaUqVQyUVNRqZFGUaJdy5CIbrpglEs2xnXEooTUZlUq/X7e85l3n+/9vnPOu+qPvv3NPHP2Pec8l/N85z3nOc959xTJcJwiGY4KB0iGo8IBkuGocIBkOE6VcuLYsWMXo2gPagg6CDoA2lupUqXP5SQCeq5E0QBUB1QbtBu0Bnq+kXKgksQAjMlC8SSoU5puh0CFoAIY+Z7E09MLxU2gPqCaabquAI2Enk/FE14OgEG1UDwPyhU/7Ae9CJoII3+y6OAvfB/oXtDZ4mEe6DVQHnT87Mrk7AAYVh/FagmmYVz8BpoKmgAjv1Pym6EYDroTdLrEB1+NDpD/g0tnHwcsRHFdRNM2CRzDsr4hvhpnWkS+BHrU2MDX6W5Lf86claDvQXtALUAdQM0i+i6AA3qJA5wcgMEPQTFZVS8BDYei9Sl4uE7w3e0LqivROGLKM1K0/wiaBSqEno9S6GmH4llQN9V0F3imigWuDtiBonGoKh/Cb3HkrYriNtADoDbihiLQC6Dp0PO7CwP0zJHA4QlsBW8LG5/VAebd3xuqKgVdAOF7xROQda0EM6lpii58jYZC9gfiL5vb8BYpO5vqQtb+dHwugVBX9bw85uC5JnB1b5qmW3PQPehbUzwBm7j4rVLVV9v4XBygV/014gkM6AoUG0A9VNPfhsLoDSoyPL7QttW3Mbg4oFQ9/yoewED6oVgmyY7cKcEqTtqt2s4jD3hvFT9o247YGOI4oKE4AgNgMDMzQs9SUFtM27Uk/m3qtG0zzA7kCm1bqY0hjgPOFQfA8McliP7CCy2nO/f+bAz8l0SliQ6zQY9J2VeCvJMha7S4QdtmdYDLLsCtqyhUtQ8Gn2PheUaCqE6jD3jnWngZ++dHNDF6HGHh5YpfJ1TVEjxb0vFYZwAEfItiX6iqHhRdLqmNGCXJgy8BdbYN3ugrQHEN6LBqyoPskZJaL0+L4cEX2wZPuOYD3lfPN0i0EYNQPKWqGc11gjErxBHo+wkKDmifahoHHQNTsGmbFokDXB2wRD3frjvAMG5f01Q1B89ffoN4wiyO3Aq1E7gw5kSw9FfPTsGUqwMWq+dGMOJEKIy/u0pw9g+DW1I3DGSbxAR4t0qwOOrtbZ6Z8gn9HHwj1edDcYCTA0w4+baqvt8o58qrB89jb3Z5szVG9zoU3UF/qKb5JvwlRqm2GeA7KA7wyQlOUM9dYACDGC5s4aPvX6AcGLBcThIg6wsUNxvZCVDnHBMxtlMs48URvhkhGtIlVMWkRmPVbRgMfk7ssngmYGj8J2ipme42njxJHlyxlJ3+yyDLegZIwNcBfO9np+kyH8pzxC4nF8UroKqmikfeIeCd5sDLHal7mi7WWCMM76QoDOA72S6iibOhDZQftvDzl98syRnpo6ALwb/dws+8JHeIJhHNX4G/o3ggzr3A4Ig6TuNetsEbMIiKSsdXAV1m4RWT8OSer0+RTIreIZ6I44ADEcopp6r8d6gmwYDD4LNzNjiBOA6YEsHH57mYnrUd+Lk/l0TUl4jD3m108B2vHGHDy+IJLwdA+VUoslI0c0/Ot8nAFGZ0OFSChS8B/j3UtKXTzzWLZ4VUh7Ge6HOpeMB3F1ggZbM6OyR5MXoEA3lC7LKYzmaUx/VgoW3xMzxjKF9V6614HmT1Fkf43Asww7pJ8fBekBFiONvL9aE3jJgvJxHQz0BottLPMwazRmvDXSXYTTY7iPV6BR5Wyj82oS69Xapk5sfM6UUCsng8nqn0U2eOCZU/C9WzzwhxhJMDYADv6Aap6knHtQURXF/VdhpoEfjaSzkBGZeg4Kunt84bQwetSaptsLljtMJ1BmSr5z1QfuIAZG5/dQKzugROaCYxYXh5rq+mmvpB5+KQ/ncluC4Lo5s4IK4D3tIdYASnqE5gcrVejoFcJJ4AT2sJrr31tVoudEWF49qmbHGAqwOuV88LozrBsFcleZWuB/oSA+oijkBfXq5GDX40dLyRgk1ngHqKA+IkRUtgRE0LD09seRFNObbdwWSWCiOaxoP3QQsvg6nqoSruBpvS8bjMgNbqeZ2NwWRvoxxQCCMfiuJhkAPi7CmIaB5pG7yBvqluZWNwcUB19bzTgYdOYGqcO0f43MDwdSy/NQjf/+HvsyTI4Y1RNjEBMhCynhY37JL0tifB5SOpGurZyQEEDH8Tg+Phib9q+LDEDy3Wo62HsYHbnL7VYVqtJ2Q45fZS2FbDxuAyA7QQr1Of2SK5qGnjzpcggvtakgfPvh09Bx9lm3UGuDigWD23FU+kuf+rHGEDMz68NywSf2jbim0MLrsAt6Jwbp6Zm+YwcJd4ArKaSPCup/pyg/F7FmRbDY+QzUwTV/wqoepa4TvIKLhcjfGIujFURQUTxREwrDK/9zOfsHCA6T5baQnajr4FXB/IK+6YImUHv842eML1GyFeR81Q1Yz8eIY/lIKHeQOmrnhOSHuZmgb8Ioxh7tw0H0kxPc5EyADV1B88s8QCn+PwPBQ5EQYy/884nI7gYub6mRyzOowXOAt552D7rC38mdxuI5/6Okuyg50/4vJxAE+EDIKcvg9Ig3ckuOpereQzmztMku/4fMEfox3kH3Dp7JwPMNdjjAqniT/IOxbUAHIG6MEb+avYJsGvOk6C5KsvXqeNroM/rldiwFyGTpfkC8kEeI/Hwwz3cb67K2HUUfHTwQWNKfQsQ3ytqqTozrRYrrlW90IsByRgtjV+2saVnaEtP6bYDkM2yr8A6Gtl9PGAxhT4ZqNvh8REuRzwf0DFv8xIhqPCAZLhqHCAZDgy3gH/AAAA//8ppP2oAAAABklEQVQDAGWdwCsoF2nyAAAAAElFTkSuQmCC";

/** The row icon is drawn at 16, matching every other row head. */
const THINK_ICON_SIZE = 16;

export interface InlineThinkingData {
  text: string;
  phase: "streaming" | "complete";
}



/**
 * How long `complete` has to hold before the row stops scrolling.
 *
 * `phase` is derived from a per-item status that flips between loading and
 * ready as chunks settle (`docs/FIELD-NOTES.md` #26), so a **single** complete
 * frame is not proof the thought is over: settling on it makes the sweep stop
 * and restart while the model is still thinking. A short stable window is the
 * middle ground — a further frame clears it, and once the text really has
 * stopped the timer itself settles the row, without needing one more host
 * update (which is the defect this replaced: the effect deps only change when
 * text or phase changes, so a `grew && complete` last frame latched the row on
 * forever).
 */
const SETTLE_WINDOW_MS = 300;

/**
 * Track "still producing text" without trusting the flickering `phase`.
 *
 * Any growth latches the row on. It settles when the text stopped growing and
 * `complete` has held for {@link SETTLE_WINDOW_MS}; every new frame re-runs the
 * effect, which cancels the pending settle and demands the window again.
 */
interface GrowingState {
  identity: string | undefined;
  hostId: string;
  agentId: string | undefined;
  rowAt: number;
  text: string;
  growing: boolean;
  lastActivityAt: number;
}

interface GrowingResult {
  growing: boolean;
  lastActivityAt: number;
  continuedKeyShift: boolean;
}

/**
 * Distinguish a host merge-timestamp advance on the *same* live thought from a
 * virtual-list in-place recycle onto a different row.
 *
 * Paseo's timeline projection can overwrite a merged row's `timestamp` with the
 * latest chunk's record time (`docs/FIELD-NOTES.md` #26 / `client/newest.ts`).
 * When that happens mid-stream, on the final `complete` frame, or after a brief
 * >300ms pause that already settled the previous key, the same mounted
 * component sees a newer timestamp for the same host/agent with monotonic
 * prefix growth and an unseen key — carry the timer forward instead of
 * resetting to 0 or dropping the duration.
 */
function isSameThoughtKeyShift(
  prev: {
    identity: string | undefined;
    hostId: string;
    agentId: string | undefined;
    rowAt: number;
    text: string;
    growing: boolean;
  },
  next: {
    identity: string | undefined;
    hostId: string;
    agentId: string | undefined;
    rowAt: number;
    text: string;
    phase: "streaming" | "complete";
  },
): boolean {
  if (prev.identity === next.identity) return false;
  const prevTracked =
    prev.growing || (prev.identity !== undefined && durationRecords.has(prev.identity));
  if (!prevTracked) return false;
  if (prev.hostId !== next.hostId) return false;
  if (prev.agentId !== next.agentId) return false;
  if (next.rowAt < prev.rowAt) return false;
  if (next.identity !== undefined && durationRecords.has(next.identity)) return false;
  if (prev.growing) {
    return prev.text.length > 0 ? next.text.startsWith(prev.text) : next.phase === "streaming";
  }
  if (prev.text.length > 0) {
    return (
      next.text.startsWith(prev.text) &&
      (next.text.length > prev.text.length || next.phase === "streaming")
    );
  }
  return next.phase === "streaming";
}

function useGrowing(
  text: string,
  phase: "streaming" | "complete",
  rowIdentity: string | undefined,
  hostId: string,
  agentId: string | undefined,
  rowAt: number,
): GrowingResult {
  const [state, setState] = useState<GrowingState>(() => ({
    identity: rowIdentity,
    hostId,
    agentId,
    rowAt,
    text,
    growing: phase === "streaming",
    lastActivityAt: Date.now(),
  }));
  const prevIdentity = useRef<string | undefined>(rowIdentity);
  const prevHostId = useRef<string>(hostId);
  const prevAgentId = useRef<string | undefined>(agentId);
  const prevRowAt = useRef<number>(rowAt);
  const prevText = useRef<string>(text);
  const prevPhase = useRef<"streaming" | "complete">(phase);
  const prevGrowing = useRef<boolean>(phase === "streaming");
  const lastActivityAtRef = useRef<number>(state.lastActivityAt);

  const continuedKeyShift = isSameThoughtKeyShift(state, {
    identity: rowIdentity,
    hostId,
    agentId,
    rowAt,
    text,
    phase,
  });

  useEffect(() => {
    const switched = prevIdentity.current !== rowIdentity;
    const isContinuation =
      switched &&
      isSameThoughtKeyShift(
        {
          identity: prevIdentity.current,
          hostId: prevHostId.current,
          agentId: prevAgentId.current,
          rowAt: prevRowAt.current,
          text: prevText.current,
          growing: prevGrowing.current,
        },
        { identity: rowIdentity, hostId, agentId, rowAt, text, phase },
      );

    if (switched && !isContinuation) {
      const now = Date.now();
      prevIdentity.current = rowIdentity;
      prevHostId.current = hostId;
      prevAgentId.current = agentId;
      prevRowAt.current = rowAt;
      prevText.current = text;
      prevPhase.current = phase;
      prevGrowing.current = phase === "streaming";
      lastActivityAtRef.current = now;
      setState({
        identity: rowIdentity,
        hostId,
        agentId,
        rowAt,
        text,
        growing: phase === "streaming",
        lastActivityAt: now,
      });
      return;
    }

    const grew = text.length > prevText.current.length;
    const becameComplete = prevPhase.current === "streaming" && phase === "complete";
    const nextActivityAt =
      phase === "streaming" || grew || becameComplete ? Date.now() : lastActivityAtRef.current;

    prevIdentity.current = rowIdentity;
    prevHostId.current = hostId;
    prevAgentId.current = agentId;
    prevRowAt.current = rowAt;
    prevText.current = text;
    prevPhase.current = phase;
    lastActivityAtRef.current = nextActivityAt;

    const nextGrowing = grew || phase === "streaming" ? true : prevGrowing.current;
    prevGrowing.current = nextGrowing;

    setState((prev) =>
      prev.identity === rowIdentity &&
      prev.hostId === hostId &&
      prev.agentId === agentId &&
      prev.rowAt === rowAt &&
      prev.text === text &&
      prev.growing === nextGrowing &&
      prev.lastActivityAt === nextActivityAt
        ? prev
        : {
            identity: rowIdentity,
            hostId,
            agentId,
            rowAt,
            text,
            growing: nextGrowing,
            lastActivityAt: nextActivityAt,
          },
    );

    if (phase !== "complete" || !nextGrowing) return;
    const timer = setTimeout(() => {
      prevGrowing.current = false;
      setState((prev) =>
        prev.identity === rowIdentity && !prev.growing ? prev : { ...prev, growing: false },
      );
    }, SETTLE_WINDOW_MS);
    // Runs on unmount and before the next frame's effect, so a timer never
    // outlives the row and a stream that continues never settles.
    return () => clearTimeout(timer);
  }, [text, phase, rowIdentity, hostId, agentId, rowAt]);

  const sameOrContinued = state.identity === rowIdentity || continuedKeyShift;
  const resumedOnRender =
    sameOrContinued &&
    !state.growing &&
    (phase === "streaming" || text.length > state.text.length);
  return {
    growing: sameOrContinued ? state.growing || resumedOnRender : phase === "streaming",
    lastActivityAt:
      sameOrContinued && !resumedOnRender ? state.lastActivityAt : Date.now(),
    continuedKeyShift,
  };
}

const useCommitLayoutEffect =
  typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

/** Maximum trailing characters kept in Native fallback / Web marquee text node. */
const LEFT_SCROLL_DOM_WINDOW_CHARS = 180;
const WEB_MARQUEE_MAX_CHARS = 24000;
const NATIVE_LEFT_FADE_ALPHAS = buildHermiteEdgeFadeAlphas(16, "left");
const NATIVE_RIGHT_FADE_ALPHAS = buildHermiteEdgeFadeAlphas(14, "right");

interface WebMarqueeDomNode {
  clientWidth?: number;
  scrollWidth?: number;
  style?: {
    width?: string;
    transform?: string;
    maskImage?: string;
    webkitMaskImage?: string;
  };
}

interface WebMarqueeSlot {
  outer: WebMarqueeDomNode | null;
  clip: WebMarqueeDomNode | null;
  inner: WebMarqueeDomNode | null;
}

interface SmoothMarqueeController {
  readonly text: string;
  readonly active: boolean;
  readonly lineWidth: number;
  readonly register: (slot: WebMarqueeSlot) => () => void;
}

interface WebMarqueeSlotMetrics {
  outerW: number;
  contentW: number;
  clipWidth: string;
  transform: string;
  outerMask: string;
  clipMask: string;
}

function setDomMask(node: WebMarqueeDomNode, mask: string): void {
  if (!node.style) return;
  if ((node.style.maskImage ?? "") !== mask) {
    node.style.maskImage = mask;
    node.style.webkitMaskImage = mask;
  }
}

function useNormalizedMarquee(source: string, finished: boolean): string {
  const cache = useRef<{ source: string; normalized: string } | null>(null);
  const enabled = source !== "";
  const filter = useMemo(() => enabled ? createMarqueeLineFilter() : null, [enabled]);
  return useMemo(() => {
    const preview = filter?.(source, finished) ?? "";
    const normalized = normalizeMarqueeUpdate(preview, cache.current);
    cache.current = source ? { source: preview, normalized } : null;
    return normalized;
  }, [source, finished, filter]);
}

/**
 * Drives up-to-60fps sub-pixel GPU `translate3d` leftward marquee scrolling on
 * Web/Safari with ZERO React re-renders per frame. Both layers rendered by
 * `TextShimmer` register their DOM refs here and stay sub-pixel synchronized.
 */
function useSmoothWebMarquee(
  normalized: string,
  active: boolean,
  keepAlive: boolean,
  lineWidth: number,
  resetKey: string | number,
  draining = false,
  onDrainComplete?: () => void,
  agentId?: string,
): SmoothMarqueeController {
  const isWeb =
    Platform?.OS === "web" &&
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function";
  const text =
    normalized.length > WEB_MARQUEE_MAX_CHARS
      ? normalized.slice(normalized.length - WEB_MARQUEE_MAX_CHARS)
      : normalized;

  const slotsRef = useRef<Map<WebMarqueeSlot, WebMarqueeSlotMetrics>>(new Map());
  const maxContentWRef = useRef<number>(0);
  const revealedPxRef = useRef<number>(0);
  const velocityPxRef = useRef<number>(0);
  const lastFrameRef = useRef<number>(0);
  const lastEmitRef = useRef<FrameBudgetState | null>(null);
  const rafRef = useRef<number | null>(null);
  const lineWidthRef = useRef<number>(lineWidth);
  lineWidthRef.current = lineWidth;
  const drainingRef = useRef<boolean>(draining);
  drainingRef.current = draining;
  const onDrainCompleteRef = useRef<(() => void) | undefined>(onDrainComplete);
  onDrainCompleteRef.current = onDrainComplete;
  const effectiveActive = isWeb && active && text !== "";
  const fgActive = useAppActive(effectiveActive);
  const tabVisible = useAgentTabVisible(agentId, effectiveActive && fgActive);
  const appActive = fgActive && tabVisible;
  const activeRef = useRef<boolean>(effectiveActive && appActive);
  const prevResetKeyRef = useRef<string | number>(resetKey);
  const prevKeepAliveRef = useRef<boolean>(keepAlive);

  if (prevResetKeyRef.current !== resetKey || (!keepAlive && prevKeepAliveRef.current)) {
    prevResetKeyRef.current = resetKey;
    prevKeepAliveRef.current = keepAlive;
    revealedPxRef.current = 0;
    velocityPxRef.current = 0;
    lastFrameRef.current = 0;
    maxContentWRef.current = 0;
  } else {
    prevKeepAliveRef.current = keepAlive;
  }

  activeRef.current = effectiveActive && appActive;

  const measureSlot = (slot: WebMarqueeSlot, metrics: WebMarqueeSlotMetrics): void => {
    metrics.outerW = slot.outer?.clientWidth ?? 0;
    metrics.contentW = slot.inner?.scrollWidth ?? 0;
  };

  const measureAllSlots = (): number => {
    let maxW = 0;
    for (const [slot, metrics] of slotsRef.current) {
      measureSlot(slot, metrics);
      if (metrics.contentW > maxW) maxW = metrics.contentW;
    }
    maxContentWRef.current = maxW;
    return maxW;
  };

  const applyToSlot = (
    slot: WebMarqueeSlot,
    metrics: WebMarqueeSlotMetrics,
    revealedPx: number,
  ) => {
    const outer = slot.outer;
    const clip = slot.clip;
    const inner = slot.inner;
    if (!outer || !clip || !inner || !clip.style || !inner.style || !outer.style) return;
    if (metrics.outerW <= 0 || metrics.contentW <= 0) {
      measureSlot(slot, metrics);
    }
    const containerW = metrics.outerW > 0 ? metrics.outerW : lineWidthRef.current;
    const contentW = metrics.contentW;
    if (containerW <= 0 || contentW <= 0) return;

    const maxLeft = Math.min(MARQUEE_LEFT_FADE_PX, Math.max(12, Math.floor(containerW * 0.28)));
    const maxRight = Math.min(MARQUEE_RIGHT_FADE_PX, Math.max(12, Math.floor(containerW * 0.24)));
    const clampedRevealed = Math.min(contentW, Math.max(0, revealedPx));

    if (clampedRevealed <= containerW) {
      const nextWidth = `${clampedRevealed.toFixed(2)}px`;
      if (metrics.clipWidth !== nextWidth) {
        metrics.clipWidth = nextWidth;
        clip.style.width = nextWidth;
      }
      if (metrics.transform !== "translate3d(0px, 0, 0)") {
        metrics.transform = "translate3d(0px, 0, 0)";
        inner.style.transform = metrics.transform;
      }
      if (metrics.outerMask !== "") {
        metrics.outerMask = "";
        setDomMask(outer, "");
      }
      const revealRightFade = Math.min(maxRight, clampedRevealed * 0.72);
      const nextClipMask = buildSmoothMarqueeMask(0, revealRightFade);
      if (metrics.clipMask !== nextClipMask) {
        metrics.clipMask = nextClipMask;
        setDomMask(clip, nextClipMask);
      }
    } else {
      const offsetPx = clampedRevealed - containerW;
      if (metrics.clipWidth !== "100%") {
        metrics.clipWidth = "100%";
        clip.style.width = "100%";
      }
      const nextTransform = `translate3d(${(-offsetPx).toFixed(2)}px, 0, 0)`;
      if (metrics.transform !== nextTransform) {
        metrics.transform = nextTransform;
        inner.style.transform = nextTransform;
      }
      if (metrics.clipMask !== "") {
        metrics.clipMask = "";
        setDomMask(clip, "");
      }
      const leftFade = Math.min(maxLeft, offsetPx);
      const nextOuterMask = buildSmoothMarqueeMask(leftFade, maxRight);
      if (metrics.outerMask !== nextOuterMask) {
        metrics.outerMask = nextOuterMask;
        setDomMask(outer, nextOuterMask);
      }
    }
  };

  const syncAllSlots = (): number => {
    const targetW = measureAllSlots();
    if (targetW > 0 && revealedPxRef.current > targetW) {
      revealedPxRef.current = targetW;
    }
    for (const [slot, metrics] of slotsRef.current) {
      applyToSlot(slot, metrics, revealedPxRef.current);
    }
    return targetW;
  };

  const startLoopRef = useRef<() => void>(() => undefined);
  startLoopRef.current = () => {
    if (!activeRef.current) return;
    // Always synchronize every registered TextShimmer slot (`SHIMMER_CONTENT` +
    // `SHIMMER_HIGHLIGHT`) before paint, even when `rafRef` is already running,
    // so newly mounted highlight overlays or `lineWidth` updates never paint out of alignment.
    const targetW = syncAllSlots();
    if (rafRef.current !== null) return;
    if (targetW <= 0 || revealedPxRef.current >= targetW - 0.25) {
      lastFrameRef.current = 0;
      if (drainingRef.current) onDrainCompleteRef.current?.();
      return;
    }
    if (velocityPxRef.current <= 0) {
      velocityPxRef.current = SMOOTH_MARQUEE_MIN_PX_PER_SEC;
    }
    const tick = (now: number) => {
      rafRef.current = null;
      if (!activeRef.current) {
        lastFrameRef.current = 0;
        lastEmitRef.current = null;
        return;
      }
      const frame = advanceFrameBudget(lastEmitRef.current, now, MAX_60HZ_FRAME_INTERVAL_MS);
      if (!frame) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
        return;
      }
      lastEmitRef.current = frame.state;
      const curTargetW = maxContentWRef.current > 0 ? maxContentWRef.current : measureAllSlots();
      if (curTargetW <= 0) {
        lastFrameRef.current = 0;
        lastEmitRef.current = null;
        return;
      }
      if (revealedPxRef.current > curTargetW) {
        revealedPxRef.current = curTargetW;
      }
      const dt = lastFrameRef.current === 0 ? 16 : Math.max(1, now - lastFrameRef.current);
      lastFrameRef.current = now;
      const prevPx = revealedPxRef.current;
      const nextPx = advanceSmoothPixelOffset(
        prevPx,
        curTargetW,
        dt,
        velocityPxRef.current,
        true,
        drainingRef.current,
      );
      const clampedDt = Math.min(dt, 50);
      velocityPxRef.current = clampedDt > 0 ? ((nextPx - prevPx) / clampedDt) * 1000 : 0;
      revealedPxRef.current = nextPx;
      for (const [slot, metrics] of slotsRef.current) {
        applyToSlot(slot, metrics, revealedPxRef.current);
      }
      if (revealedPxRef.current < curTargetW - 0.25) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
      } else {
        revealedPxRef.current = curTargetW;
        velocityPxRef.current = 0;
        for (const [slot, metrics] of slotsRef.current) {
          applyToSlot(slot, metrics, curTargetW);
        }
        lastFrameRef.current = 0;
        lastEmitRef.current = null;
        if (drainingRef.current) onDrainCompleteRef.current?.();
      }
    };
    lastFrameRef.current = 0;
    lastEmitRef.current = null;
    rafRef.current = globalThis.requestAnimationFrame(tick);
  };

  // Cancel running rAF in the same layout phase as startLoop so switching
  // `resetKey` never lets a deferred passive cleanup cancel the newly started loop.
  useCommitLayoutEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      lastEmitRef.current = null;
    };
  }, [resetKey]);

  // Synchronously sync newly measured text width before paint and wake rAF if needed.
  useCommitLayoutEffect(() => {
    if (!effectiveActive || !appActive) {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      if (!keepAlive) {
        revealedPxRef.current = 0;
        velocityPxRef.current = 0;
        maxContentWRef.current = 0;
      }
      return;
    }
    startLoopRef.current();
  }, [effectiveActive, appActive, keepAlive, text, lineWidth, resetKey, draining]);

  const register = useMemo(
    () => (slot: WebMarqueeSlot) => {
      const metrics: WebMarqueeSlotMetrics = {
        outerW: 0,
        contentW: 0,
        clipWidth: "",
        transform: "",
        outerMask: "",
        clipMask: "",
      };
      slotsRef.current.set(slot, metrics);
      if (activeRef.current) {
        measureSlot(slot, metrics);
        if (metrics.contentW > maxContentWRef.current) {
          maxContentWRef.current = metrics.contentW;
        }
        applyToSlot(slot, metrics, revealedPxRef.current);
        startLoopRef.current();
      }
      return () => {
        slotsRef.current.delete(slot);
      };
    },
    [],
  );

  return useMemo(
    () => ({ text, active: effectiveActive, lineWidth, register }),
    [text, effectiveActive, lineWidth, register],
  );
}

function SmoothMarqueeLine({
  controller,
  style,
}: {
  controller: SmoothMarqueeController;
  style: StyleProp<TextStyle>;
}) {
  const slotRef = useRef<WebMarqueeSlot>({ outer: null, clip: null, inner: null });

  useCommitLayoutEffect(() => {
    return controller.register(slotRef.current);
  }, [controller.register]);

  return (
    <View
      ref={(node) => {
        slotRef.current.outer = node as unknown as WebMarqueeDomNode | null;
      }}
      style={{
        ...(controller.lineWidth > 0 ? { width: controller.lineWidth } : { flex: 1 }),
        flexShrink: 1,
        minWidth: 0,
        overflow: "hidden",
        flexDirection: "row",
        alignItems: "center",
      }}
    >
      <View
        ref={(node) => {
          slotRef.current.clip = node as unknown as WebMarqueeDomNode | null;
        }}
        style={{
          overflow: "hidden",
          flexDirection: "row",
          alignItems: "center",
          maxWidth: "100%",
        }}
      >
        <Text
          ref={(node) => {
            slotRef.current.inner = node as unknown as WebMarqueeDomNode | null;
          }}
          style={[
            style,
            {
              flexGrow: 0,
              flexShrink: 0,
              flexBasis: "auto",
              paddingRight: MARQUEE_RIGHT_FADE_PX,
              whiteSpace: "nowrap",
              willChange: "transform",
            } as unknown as TextStyle,
          ]}
        >
          {controller.text}
        </Text>
      </View>
    </View>
  );
}

const NATIVE_MARQUEE_CHUNK_CHARS = 24;
/** Base 4 chunks (~96 chars ≈ 1248pt for CJK); expands adaptively when narrow Latin chunks cannot clear the retirement threshold. */
const NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS = 4;
const NATIVE_MARQUEE_MAX_MOUNTED_CHUNKS = 8;
const NATIVE_MARQUEE_RETIRE_MARGIN_PX = 48;
/** Wake up before the active native timing ends so deferred targets hand off seamlessly without stalling. */
const NATIVE_MARQUEE_HANDOFF_LEAD_MS = 140;
const NATIVE_MARQUEE_KEEP_RUNNING_MIN_MS = 160;

type MarqueeEdge = Animated.AnimatedInterpolation<number> | number | null;

function createMarqueePosition(initial = 0) {
  const node = new Animated.Value(initial, { useNativeDriver: true });
  return {
    node,
    current: initial,
    setValue(position: number) {
      if (position === this.current) return;
      node.setValue(position);
      this.current = position;
    },
  };
}

interface NativeMarqueeController {
  readonly active: boolean;
  readonly resetKey: string | number;
  readonly lineWidth: number;
  readonly rowLineHeight: number;
  readonly retiredCount: number;
  readonly retiredWidth: number;
  readonly mountedChunks: readonly string[];
  readonly hasTailPad: boolean;
  readonly trackWidth: number;
  readonly clipX: MarqueeEdge;
  readonly innerX: Animated.AnimatedInterpolation<number> | null;
  readonly leftFadeOpacity: MarqueeEdge;
  readonly rightFadeOpacity: MarqueeEdge;
  readonly onChunkLayout: (chunkIndex: number, width: number) => void;
}

/**
 * Uses dynamic backlog catch-up (including estimated off-window queued chunks)
 * so fast reasoning stays near the live tail, drains remaining tail smoothly on
 * settle before switching to static preview, freezes mounted-window/chunk
 * references across all 25 SweepNative copies, coalesces layout kicks, and
 * adaptively expands narrow-Latin windows to avoid retirement deadlocks.
 */
function useNativeSmoothMarquee(
  normalized: string,
  active: boolean,
  keepAlive: boolean,
  lineWidth: number,
  rowLineHeight: number,
  resetKey: string | number,
  draining = false,
  onDrainComplete?: () => void,
  agentId?: string,
): NativeMarqueeController {
  const canUseNative =
    typeof Platform?.OS === "string" &&
    Platform.OS !== "web" &&
    typeof Animated?.Value === "function" &&
    typeof Animated.Value.prototype?.setValue === "function" &&
    typeof Animated?.View !== "undefined";

  const chunkCacheRef = useRef<{ source: string; chunks: { text: string; end: number }[] }>({
    source: "",
    chunks: [],
  });
  const allChunks = useMemo(() => {
    const prev = chunkCacheRef.current;
    if (prev.source === normalized) return prev.chunks;
    const chunks = normalized.startsWith(prev.source) ? prev.chunks.slice(0, -1) : [];
    let end = chunks[chunks.length - 1]?.end ?? 0;
    for (const text of splitNativeMarqueeChunks(normalized.slice(end), NATIVE_MARQUEE_CHUNK_CHARS)) {
      end += text.length;
      chunks.push({ text, end });
    }
    chunkCacheRef.current = { source: normalized, chunks };
    return chunks;
  }, [normalized]);
  const effectiveActive = canUseNative && active && lineWidth > 0 && allChunks.length > 0;
  const fgActive = useAppActive(effectiveActive);
  const tabVisible = useAgentTabVisible(agentId, effectiveActive && fgActive);
  const appActive = fgActive && tabVisible;

  const cancelMotion = useRef<(() => void) | null>(null);

  const chunkWidthsRef = useRef<number[]>([]);
  const maxTargetWRef = useRef<number>(0);
  const prevNormalizedRef = useRef<string>("");
  const runIdRef = useRef<number>(0);
  const animStateRef = useRef({
    runId: 0,
    fromPx: 0,
    toPx: 0,
    startedAt: 0,
    durationMs: 0,
    velocityPxPerSec: 0,
    lastVelocityAt: 0,
    running: false,
  });
  const [savedRetireState, setRetireState] = useState<{
    epoch: string | number;
    retiredCount: number;
    retiredWidth: number;
    windowSize: number;
  }>({
    epoch: resetKey,
    retiredCount: 0,
    retiredWidth: 0,
    windowSize: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
  });
  const retireStateRef = useRef({
    retiredCount: 0,
    retiredWidth: 0,
    windowSize: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
  });
  const retireTimerRef = useRef<{ handle: ReturnType<typeof setTimeout>; deadline: number } | null>(null);
  const handoffTimerRef = useRef<{
    handle: ReturnType<typeof setTimeout>;
    deadline: number;
    runId: number;
  } | null>(null);
  const kickScheduledRef = useRef<boolean>(false);
  const kickTokenRef = useRef<number>(0);
  const prevResetKeyRef = useRef<string | number>(resetKey);
  const prevKeepAliveRef = useRef<boolean>(keepAlive);

  const resetKeyRef = useRef<string | number>(resetKey);
  resetKeyRef.current = resetKey;
  const lineWidthRef = useRef<number>(lineWidth);
  lineWidthRef.current = lineWidth;
  const allChunksRef = useRef(allChunks);
  const previousChunks = allChunksRef.current;
  allChunksRef.current = allChunks;
  const effectiveActiveRef = useRef<boolean>(effectiveActive && appActive);
  effectiveActiveRef.current = effectiveActive && appActive;
  const drainingRef = useRef<boolean>(draining);
  drainingRef.current = draining;
  const onDrainCompleteRef = useRef<(() => void) | undefined>(onDrainComplete);
  onDrainCompleteRef.current = onDrainComplete;

  const needsReset =
    prevResetKeyRef.current !== resetKey || (!keepAlive && prevKeepAliveRef.current);
  const revisionRef = useRef(0);
  const previousPosition = useRef<ReturnType<typeof createMarqueePosition> | null>(null);
  const estimateRevealedPx = (): number => {
    const st = animStateRef.current;
    if (!st.running) return st.toPx;
    const elapsed = Math.max(0, nowMonotonicMs() - st.startedAt);
    const frac = st.durationMs > 0 ? Math.min(1, elapsed / st.durationMs) : 1;
    return st.fromPx + (st.toPx - st.fromPx) * frac;
  };
  const currentRevealedPositionPx = (fallbackPx: number): number => {
    const st = animStateRef.current;
    if (st.running || st.startedAt > 0) return estimateRevealedPx();
    return fallbackPx;
  };
  let retireState = savedRetireState;
  let restartAt = 0;
  if (needsReset) {
    prevResetKeyRef.current = resetKey;
    prevKeepAliveRef.current = keepAlive;
    chunkWidthsRef.current = [];
    maxTargetWRef.current = 0;
    prevNormalizedRef.current = normalized;
    retireStateRef.current = {
      retiredCount: 0,
      retiredWidth: 0,
      windowSize: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
    };
    runIdRef.current += 1;
    animStateRef.current = {
      runId: runIdRef.current,
      fromPx: 0,
      toPx: 0,
      startedAt: 0,
      durationMs: 0,
      velocityPxPerSec: 0,
      lastVelocityAt: 0,
      running: false,
    };
  } else {
    prevKeepAliveRef.current = keepAlive;
    if (keepAlive && !normalized.startsWith(prevNormalizedRef.current)) {
      const widths = chunkWidthsRef.current;
      let common = 0;
      let commonWidth = 0;
      while (common < allChunks.length && previousChunks[common]?.text === allChunks[common]!.text) {
        const width = widths[common];
        if (width === undefined) break;
        commonWidth += width;
        common += 1;
      }
      widths.length = common;
      restartAt = Math.min(currentRevealedPositionPx(previousPosition.current?.current ?? 0), commonWidth);
      const retiredCount = Math.min(common, retireState.retiredCount, Math.max(0, allChunks.length - 2));
      if (retiredCount < retireState.retiredCount) {
        const retiredWidth = widths.slice(0, retiredCount).reduce((sum, width) => sum + width, 0);
        retireState = { ...retireState, retiredCount, retiredWidth };
      }
      runIdRef.current += 1;
      animStateRef.current = {
        runId: runIdRef.current,
        fromPx: restartAt,
        toPx: restartAt,
        startedAt: 0,
        durationMs: 0,
        velocityPxPerSec: 0,
        lastVelocityAt: 0,
        running: false,
      };
      revisionRef.current += 1;
      maxTargetWRef.current = 0;
    } else if (chunkWidthsRef.current.length > allChunks.length) {
      chunkWidthsRef.current.length = allChunks.length;
      maxTargetWRef.current = 0;
    }
    prevNormalizedRef.current = normalized;
  }

  const revision = revisionRef.current;
  const revealed = useMemo(
    () => canUseNative && keepAlive ? createMarqueePosition(restartAt) : null,
    [canUseNative, keepAlive, resetKey, revision],
  );
  previousPosition.current = revealed;
  useCommitLayoutEffect(() => {
    if (retireState !== savedRetireState) setRetireState(retireState);
  }, [retireState, savedRetireState]);

  const retireOutOfRange =
    retireState.epoch === resetKey &&
    retireState.retiredCount > 0 &&
    retireState.retiredCount >= allChunks.length;
  const effectiveRetiredCount =
    !needsReset && !retireOutOfRange && keepAlive && retireState.epoch === resetKey
      ? retireState.retiredCount
      : 0;
  const effectiveRetiredWidth =
    !needsReset &&
    !retireOutOfRange &&
    keepAlive &&
    retireState.epoch === resetKey &&
    effectiveRetiredCount > 0
      ? retireState.retiredWidth
      : 0;
  const baseWindowSize =
    !needsReset && !retireOutOfRange && keepAlive && retireState.epoch === resetKey
      ? Math.max(NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS, retireState.windowSize)
      : NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS;
  const adaptiveWindowSize = computeAdaptiveNativeWindowSize({
    retiredCount: effectiveRetiredCount,
    totalChunks: allChunks.length,
    chunkWidths: chunkWidthsRef.current,
    lineWidth,
    retireMarginPx: NATIVE_MARQUEE_RETIRE_MARGIN_PX,
    minWindow: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
    maxWindow: NATIVE_MARQUEE_MAX_MOUNTED_CHUNKS,
  });
  const effectiveWindowSize = Math.max(baseWindowSize, adaptiveWindowSize);
  retireStateRef.current = {
    retiredCount: effectiveRetiredCount,
    retiredWidth: effectiveRetiredWidth,
    windowSize: effectiveWindowSize,
  };

  const clearRetireTimer = () => {
    if (retireTimerRef.current !== null) {
      clearTimeout(retireTimerRef.current.handle);
      retireTimerRef.current = null;
    }
  };
  const clearHandoffTimer = () => {
    if (handoffTimerRef.current !== null) {
      clearTimeout(handoffTimerRef.current.handle);
      handoffTimerRef.current = null;
    }
  };
  const clearAllTimers = () => {
    clearRetireTimer();
    clearHandoffTimer();
    kickScheduledRef.current = false;
    kickTokenRef.current += 1;
  };

  const computeMeasuredTotalWidth = (): {
    readonly targetW: number;
    readonly queuedEstimatePx: number;
    readonly hasQueuedTail: boolean;
  } => {
    const chunks = allChunksRef.current;
    const {
      retiredCount: rCount,
      retiredWidth: rWidth,
      windowSize: winSize,
    } = retireStateRef.current;
    const endIdx = Math.min(chunks.length, rCount + winSize);
    let contentSum = rWidth;
    let measuredCount = 0;
    let measuredW = 0;
    let measuredChars = 0;
    for (let i = rCount; i < endIdx; i += 1) {
      const w = chunkWidthsRef.current[i];
      if (typeof w === "number" && Number.isFinite(w) && w >= 0) {
        contentSum += w;
        measuredCount += 1;
        measuredW += w;
        measuredChars += chunks[i]!.text.length;
      }
    }
    const hasQueuedTail = endIdx < chunks.length;
    let sum = contentSum;
    if (contentSum > 0 && measuredCount > 0 && !hasQueuedTail) {
      sum += MARQUEE_RIGHT_FADE_PX;
    }
    if (sum > maxTargetWRef.current) {
      maxTargetWRef.current = sum;
    }
    let queuedEstimatePx = 0;
    if (hasQueuedTail) {
      const avgCharPx =
        measuredChars > 0 && measuredW > 0
          ? Math.max(4, Math.min(24, measuredW / measuredChars))
          : ROW_FONT_SIZE;
      const queuedChars = chunks[chunks.length - 1]!.end - (chunks[endIdx - 1]?.end ?? 0);
      queuedEstimatePx = queuedChars * avgCharPx + MARQUEE_RIGHT_FADE_PX;
    }
    return { targetW: maxTargetWRef.current, queuedEstimatePx, hasQueuedTail };
  };

  const ensureAdaptiveWindowRef = useRef<() => boolean>(() => false);
  const tryRetireRef = useRef<() => void>(() => undefined);
  const scheduleRetireRef = useRef<() => void>(() => undefined);
  const scheduleHandoffRef = useRef<(remainingMs: number) => void>(() => undefined);
  const kickAnimationRef = useRef<() => void>(() => undefined);
  const scheduleCoalescedKickRef = useRef<() => void>(() => undefined);

  ensureAdaptiveWindowRef.current = (): boolean => {
    if (!effectiveActiveRef.current) return false;
    const {
      retiredCount: rCount,
      retiredWidth: rWidth,
      windowSize: curWin,
    } = retireStateRef.current;
    const neededWin = computeAdaptiveNativeWindowSize({
      retiredCount: rCount,
      totalChunks: allChunksRef.current.length,
      chunkWidths: chunkWidthsRef.current,
      lineWidth: lineWidthRef.current,
      retireMarginPx: NATIVE_MARQUEE_RETIRE_MARGIN_PX,
      minWindow: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
      maxWindow: NATIVE_MARQUEE_MAX_MOUNTED_CHUNKS,
    });
    if (neededWin > curWin) {
      retireStateRef.current = { retiredCount: rCount, retiredWidth: rWidth, windowSize: neededWin };
      setRetireState({
        epoch: resetKeyRef.current,
        retiredCount: rCount,
        retiredWidth: rWidth,
        windowSize: neededWin,
      });
      return true;
    }
    return false;
  };

  tryRetireRef.current = () => {
    if (!effectiveActiveRef.current) return;
    const totalChunks = allChunksRef.current.length;
    const { retiredCount: rCount, retiredWidth: rWidth } = retireStateRef.current;
    const maxRetirable = Math.max(0, totalChunks - 2);
    if (rCount >= maxRetirable) return;

    const currentPx = estimateRevealedPx();
    const viewportLeftWorldPx = currentPx - lineWidthRef.current - NATIVE_MARQUEE_RETIRE_MARGIN_PX;
    let nextCount = rCount;
    let nextWidth = rWidth;
    while (nextCount < maxRetirable) {
      const w = chunkWidthsRef.current[nextCount];
      if (!(typeof w === "number" && Number.isFinite(w) && w >= 0)) break;
      if (nextWidth + w <= viewportLeftWorldPx) {
        nextWidth += w;
        nextCount += 1;
      } else {
        break;
      }
    }
    if (nextCount > rCount) {
      const nextWin = Math.max(
        NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
        computeAdaptiveNativeWindowSize({
          retiredCount: nextCount,
          totalChunks,
          chunkWidths: chunkWidthsRef.current,
          lineWidth: lineWidthRef.current,
          retireMarginPx: NATIVE_MARQUEE_RETIRE_MARGIN_PX,
          minWindow: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
          maxWindow: NATIVE_MARQUEE_MAX_MOUNTED_CHUNKS,
        }),
      );
      retireStateRef.current = {
        retiredCount: nextCount,
        retiredWidth: nextWidth,
        windowSize: nextWin,
      };
      setRetireState({
        epoch: resetKeyRef.current,
        retiredCount: nextCount,
        retiredWidth: nextWidth,
        windowSize: nextWin,
      });
      scheduleCoalescedKickRef.current();
    } else {
      ensureAdaptiveWindowRef.current();
      scheduleRetireRef.current();
    }
  };

  scheduleRetireRef.current = () => {
    if (!effectiveActiveRef.current) return clearRetireTimer();
    const {
      retiredCount: rCount,
      retiredWidth: rWidth,
      windowSize: curWin,
    } = retireStateRef.current;
    const totalChunks = allChunksRef.current.length;
    if (totalChunks - rCount <= curWin) return clearRetireTimer();
    const maxRetirable = Math.max(0, totalChunks - 2);
    if (rCount >= maxRetirable) return clearRetireTimer();
    const oldestW = chunkWidthsRef.current[rCount];
    if (!(typeof oldestW === "number" && Number.isFinite(oldestW) && oldestW >= 0)) return clearRetireTimer();

    const thresholdPx = rWidth + oldestW + lineWidthRef.current + NATIVE_MARQUEE_RETIRE_MARGIN_PX;
    const currentPx = estimateRevealedPx();
    if (currentPx >= thresholdPx) {
      clearRetireTimer();
      tryRetireRef.current();
      return;
    }
    const st = animStateRef.current;
    if (!st.running || st.toPx < thresholdPx) {
      clearRetireTimer();
      ensureAdaptiveWindowRef.current();
      return;
    }
    const speedPxPerMs =
      st.durationMs > 0 ? Math.max(0.05, (st.toPx - st.fromPx) / st.durationMs) : 0.3;
    const etaMs = Math.min(2000, Math.max(24, Math.ceil((thresholdPx - currentPx) / speedPxPerMs)));
    const deadline = Math.floor(nowMonotonicMs()) + etaMs;
    if (retireTimerRef.current?.deadline === deadline) return;
    clearRetireTimer();
    const capturedResetKey = resetKeyRef.current;
    const handle = setTimeout(() => {
      if (retireTimerRef.current?.handle !== handle) return;
      retireTimerRef.current = null;
      if (!effectiveActiveRef.current || resetKeyRef.current !== capturedResetKey) return;
      tryRetireRef.current();
    }, etaMs);
    retireTimerRef.current = { handle, deadline };
  };

  scheduleHandoffRef.current = (remainingMs: number) => {
    if (!effectiveActiveRef.current) return clearHandoffTimer();
    const delayMs = Math.min(
      2000,
      Math.max(16, Math.ceil(remainingMs - NATIVE_MARQUEE_HANDOFF_LEAD_MS)),
    );
    const capturedResetKey = resetKeyRef.current;
    const capturedRunId = animStateRef.current.runId;
    const deadline = Math.floor(nowMonotonicMs()) + delayMs;
    const pending = handoffTimerRef.current;
    if (pending?.deadline === deadline && pending.runId === capturedRunId) return;
    clearHandoffTimer();
    const handle = setTimeout(() => {
      if (handoffTimerRef.current?.handle !== handle) return;
      handoffTimerRef.current = null;
      if (
        !effectiveActiveRef.current ||
        resetKeyRef.current !== capturedResetKey ||
        animStateRef.current.runId !== capturedRunId
      ) {
        return;
      }
      kickAnimationRef.current();
    }, delayMs);
    handoffTimerRef.current = { handle, deadline, runId: capturedRunId };
  };

  scheduleCoalescedKickRef.current = () => {
    if (!effectiveActiveRef.current || kickScheduledRef.current) return;
    kickScheduledRef.current = true;
    const capturedToken = kickTokenRef.current;
    const capturedResetKey = resetKeyRef.current;
    void Promise.resolve().then(() => {
      if (kickTokenRef.current !== capturedToken || resetKeyRef.current !== capturedResetKey) {
        return;
      }
      kickScheduledRef.current = false;
      if (!effectiveActiveRef.current) return;
      kickAnimationRef.current();
    });
  };

  kickAnimationRef.current = () => {
    if (!revealed || !effectiveActiveRef.current) return;
    ensureAdaptiveWindowRef.current();
    const { targetW, queuedEstimatePx, hasQueuedTail } = computeMeasuredTotalWidth();
    if (targetW <= 0) return;

    const now = nowMonotonicMs();
    const currentPx = estimateRevealedPx();
    const prevState = animStateRef.current;
    if (targetW < currentPx - 0.5) {
      clearHandoffTimer();
      runIdRef.current += 1;
      animStateRef.current = {
        runId: runIdRef.current,
        fromPx: targetW,
        toPx: targetW,
        startedAt: now,
        durationMs: 0,
        velocityPxPerSec: 0,
        lastVelocityAt: now,
        running: false,
      };
      cancelMotion.current?.();
      cancelMotion.current = animateNativeValue(revealed, currentPx, targetW, 0);
      scheduleRetireRef.current();
      if (drainingRef.current && !hasQueuedTail) onDrainCompleteRef.current?.();
      return;
    }

    const remainingPx = targetW - currentPx;
    if (remainingPx < 0.5) {
      clearHandoffTimer();
      if (prevState.running && Math.abs(prevState.toPx - targetW) >= 0.5) {
        runIdRef.current += 1;
        animStateRef.current = {
          runId: runIdRef.current,
          fromPx: targetW,
          toPx: targetW,
          startedAt: now,
          durationMs: 0,
          velocityPxPerSec: 0,
          lastVelocityAt: now,
          running: false,
        };
        cancelMotion.current?.();
        cancelMotion.current = animateNativeValue(revealed, currentPx, targetW, 0);
      }
      scheduleRetireRef.current();
      if (drainingRef.current && !hasQueuedTail) onDrainCompleteRef.current?.();
      return;
    }

    const totalBacklogPx = remainingPx + queuedEstimatePx;
    const dtSinceVel =
      prevState.lastVelocityAt > 0 ? Math.max(0, now - prevState.lastVelocityAt) : 0;
    const pacedStep = computePacedMarqueeStep(
      remainingPx,
      dtSinceVel,
      prevState.velocityPxPerSec,
      totalBacklogPx,
      drainingRef.current,
    );

    if (prevState.running) {
      const curSpeedPxPerSec =
        prevState.velocityPxPerSec > 0
          ? prevState.velocityPxPerSec
          : prevState.durationMs > 0
            ? ((prevState.toPx - prevState.fromPx) / prevState.durationMs) * 1000
            : 0;
      const speedSimilar =
        curSpeedPxPerSec > 0 &&
        Math.abs(pacedStep.velocityPxPerSec - curSpeedPxPerSec) / curSpeedPxPerSec < 0.16;
      const needsSpeedBoost =
        curSpeedPxPerSec > 0 && pacedStep.velocityPxPerSec > curSpeedPxPerSec * 1.25;

      if (Math.abs(prevState.toPx - targetW) < 0.5 && !needsSpeedBoost) {
        clearHandoffTimer();
        scheduleRetireRef.current();
        return;
      }
      if (targetW > prevState.toPx + 0.5 && speedSimilar) {
        const prevRunwayPx = Math.max(0, prevState.toPx - currentPx);
        const prevRemainingMs =
          curSpeedPxPerSec > 0 ? (prevRunwayPx / curSpeedPxPerSec) * 1000 : 0;
        if (prevRemainingMs > NATIVE_MARQUEE_KEEP_RUNNING_MIN_MS) {
          scheduleHandoffRef.current(prevRemainingMs);
          scheduleRetireRef.current();
          return;
        }
      }
    }

    clearHandoffTimer();
    const durationMs = pacedStep.durationMs;
    const nextRunId = runIdRef.current + 1;
    runIdRef.current = nextRunId;
    const capturedResetKey = resetKeyRef.current;
    animStateRef.current = {
      runId: nextRunId,
      fromPx: currentPx,
      toPx: targetW,
      startedAt: now,
      durationMs,
      velocityPxPerSec: pacedStep.velocityPxPerSec,
      lastVelocityAt: now,
      running: true,
    };
    cancelMotion.current?.();
    cancelMotion.current = animateNativeValue(revealed, currentPx, targetW, durationMs, undefined, () => {
      if (
        runIdRef.current !== nextRunId ||
        animStateRef.current.runId !== nextRunId ||
        resetKeyRef.current !== capturedResetKey
      ) {
        return;
      }
      cancelMotion.current = null;
      const doneAt = nowMonotonicMs();
      const carryVelocity = animStateRef.current.velocityPxPerSec;
      animStateRef.current = {
        runId: nextRunId,
        fromPx: targetW,
        toPx: targetW,
        startedAt: doneAt,
        durationMs: 0,
        velocityPxPerSec: carryVelocity,
        lastVelocityAt: doneAt,
        running: false,
      };
      if (!effectiveActiveRef.current) return;
      tryRetireRef.current();
      const after = computeMeasuredTotalWidth();
      if (Math.abs(after.targetW - targetW) > 0.5) {
        kickAnimationRef.current();
      } else {
        animStateRef.current = { ...animStateRef.current, velocityPxPerSec: 0 };
        if (drainingRef.current && !after.hasQueuedTail) {
          onDrainCompleteRef.current?.();
        }
      }
    });
    scheduleRetireRef.current();
  };

  useEffect(() => {
    const initial = revealed?.current ?? 0;
    animStateRef.current = { ...animStateRef.current, fromPx: initial, toPx: initial };
    return () => {
      effectiveActiveRef.current = false;
      clearAllTimers();
      runIdRef.current += 1;
      animStateRef.current = {
        runId: runIdRef.current,
        fromPx: 0,
        toPx: 0,
        startedAt: 0,
        durationMs: 0,
        velocityPxPerSec: 0,
        lastVelocityAt: 0,
        running: false,
      };
      cancelMotion.current?.();
      cancelMotion.current = null;
    };
  }, [revealed]);

  useEffect(() => {
    if (!canUseNative) return;
    effectiveActiveRef.current = effectiveActive && appActive;
    if (!keepAlive && !needsReset && retireState.epoch === resetKey) return;
    if (!keepAlive || retireOutOfRange || retireState.epoch !== resetKey) {
      setRetireState((prev) =>
        prev.epoch === resetKey &&
        prev.retiredCount === 0 &&
        prev.retiredWidth === 0 &&
        prev.windowSize === NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS
          ? prev
          : {
              epoch: resetKey,
              retiredCount: 0,
              retiredWidth: 0,
              windowSize: NATIVE_MARQUEE_MIN_MOUNTED_CHUNKS,
            },
      );
      if (!keepAlive) return;
    }
    if (!effectiveActive || !appActive) {
      clearAllTimers();
      cancelMotion.current?.();
      cancelMotion.current = null;
      if (animStateRef.current.running) {
        const pausedPx = estimateRevealedPx();
        const pausedAt = nowMonotonicMs();
        runIdRef.current += 1;
        animStateRef.current = {
          runId: runIdRef.current,
          fromPx: pausedPx,
          toPx: pausedPx,
          startedAt: pausedAt,
          durationMs: 0,
          velocityPxPerSec: 0,
          lastVelocityAt: pausedAt,
          running: false,
        };
      }
      return;
    }
    kickAnimationRef.current();
  }, [
    canUseNative,
    effectiveActive,
    appActive,
    keepAlive,
    revealed,
    allChunks.length,
    lineWidth,
    resetKey,
    retireOutOfRange,
    draining,
  ]);

  const onChunkLayout = useMemo(
    () => (chunkIndex: number, width: number) => {
      if (resetKeyRef.current !== resetKey || revisionRef.current !== revision) return;
      if (chunkIndex < 0 || chunkIndex >= allChunksRef.current.length) return;
      if (!Number.isFinite(width) || width < 0) return;
      const prev = chunkWidthsRef.current[chunkIndex];
      if (typeof prev === "number" && Math.abs(prev - width) < 0.25) return;
      chunkWidthsRef.current[chunkIndex] = width;
      ensureAdaptiveWindowRef.current();
      scheduleCoalescedKickRef.current();
    },
    [resetKey, revision],
  );

  const interpolations = useMemo(() => {
    if (!canUseNative || !revealed || lineWidth <= 0) {
      return {
        clipX: null,
        innerX: null,
        leftFadeOpacity: null,
        rightFadeOpacity: null,
      };
    }
    const leftEdgeW = Math.min(MARQUEE_LEFT_FADE_PX, Math.max(12, Math.floor(lineWidth * 0.28)));
    const rightEdgeW = Math.min(MARQUEE_RIGHT_FADE_PX, Math.max(12, Math.floor(lineWidth * 0.24)));
    const clipX = revealed.node.interpolate({
      inputRange: [0, lineWidth],
      outputRange: [-lineWidth, 0],
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    const innerX = revealed.node.interpolate({
      inputRange: [0, lineWidth],
      outputRange: [lineWidth, 0],
      extrapolateLeft: "extend",
      extrapolateRight: "extend",
    });
    const leftFadeOpacity = revealed.node.interpolate({
      inputRange: [lineWidth, lineWidth + leftEdgeW],
      outputRange: [0, 1],
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    const rightFadeOpacity = revealed.node.interpolate({
      inputRange: [0, rightEdgeW],
      outputRange: [0, 1],
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    return { clipX, innerX, leftFadeOpacity, rightFadeOpacity };
  }, [canUseNative, revealed, lineWidth]);

  const edgeLimit = lineWidth + MARQUEE_LEFT_FADE_PX;
  const fixedEdges =
    effectiveRetiredWidth >= edgeLimit &&
    currentRevealedPositionPx(revealed?.current ?? 0) >= edgeLimit;

  // Stabilize the mounted window array reference so off-screen tail appends
  // never trigger reconciliation across the 25 mounted SweepNative marquee trees.
  const mountedChunksCacheRef = useRef<readonly string[]>([]);
  const mountedChunks = useMemo(() => {
    if (!effectiveActive) {
      if (mountedChunksCacheRef.current.length !== 0) {
        mountedChunksCacheRef.current = [];
      }
      return mountedChunksCacheRef.current;
    }
    const end = Math.min(allChunks.length, effectiveRetiredCount + effectiveWindowSize);
    const prev = mountedChunksCacheRef.current;
    if (
      prev.length === end - effectiveRetiredCount &&
      prev.every((text, index) => text === allChunks[effectiveRetiredCount + index]!.text)
    ) {
      return prev;
    }
    const next = allChunks.slice(effectiveRetiredCount, end).map((chunk) => chunk.text);
    mountedChunksCacheRef.current = next;
    return next;
  }, [effectiveActive, allChunks, effectiveRetiredCount, effectiveWindowSize]);

  const hasTailPad =
    effectiveActive &&
    mountedChunks.length > 0 &&
    effectiveRetiredCount + mountedChunks.length >= allChunks.length;

  const trackWidth = computeBucketedTrackWidth(
    effectiveRetiredWidth,
    effectiveWindowSize,
    NATIVE_MARQUEE_CHUNK_CHARS,
    ROW_FONT_SIZE,
    lineWidth,
    MARQUEE_RIGHT_FADE_PX,
  );

  return useMemo(
    () => ({
      active: effectiveActive && interpolations.clipX !== null && interpolations.innerX !== null,
      resetKey: `${resetKey}:${revision}`,
      lineWidth,
      rowLineHeight,
      retiredCount: effectiveRetiredCount,
      retiredWidth: effectiveRetiredWidth,
      mountedChunks,
      hasTailPad,
      trackWidth,
      clipX: fixedEdges ? 0 : interpolations.clipX,
      innerX: interpolations.innerX,
      leftFadeOpacity: fixedEdges ? 1 : interpolations.leftFadeOpacity,
      rightFadeOpacity: fixedEdges ? 1 : interpolations.rightFadeOpacity,
      onChunkLayout,
    }),
    [
      effectiveActive,
      resetKey,
      revision,
      interpolations,
      fixedEdges,
      lineWidth,
      rowLineHeight,
      effectiveRetiredCount,
      effectiveRetiredWidth,
      mountedChunks,
      hasTailPad,
      trackWidth,
      onChunkLayout,
    ],
  );
}

/**
 * Smoothly reveals a growing single-line stream character-by-character so that
 * once the text fills the row width, older characters glide smoothly leftward
 * one character at a time — identical physics for both DSH native chunks and
 * Antigravity translated sentences.
 *
 * Never resets the cursor mid-thought on markdown/tail revisions (eliminating
 * flash-backs to char 1) and never tears down rAF on chunk arrivals.
 *
 * Falls back synchronously to `source` in headless environments without
 * `requestAnimationFrame` (e.g. Node unit harnesses).
 */
function useLeftScrollText(
  source: string,
  normalized: string,
  active: boolean,
  keepAlive: boolean,
  resetKey: string | number,
  agentId?: string,
): { text: string; active: boolean } {
  const hasRaf =
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function";
  const chars = useMemo(() => (normalized ? Array.from(normalized) : []), [normalized]);
  const targetLen = chars.length;

  const fgActive = useAppActive(active);
  const tabVisible = useAgentTabVisible(agentId, active && fgActive);
  const appActive = fgActive && tabVisible;
  const effectiveActive = active && appActive;
  const cursorRef = useRef<number>(0);
  const targetRef = useRef<number>(targetLen);
  const activeRef = useRef<boolean>(effectiveActive);
  const lastFrameRef = useRef<number>(0);
  const lastEmitRef = useRef<FrameBudgetState | null>(null);
  const rafRef = useRef<number | null>(null);
  const prevResetKeyRef = useRef<string | number>(resetKey);
  const prevKeepAliveRef = useRef<boolean>(keepAlive);

  const [shownLen, setShownLen] = useState<number>(0);

  if (prevResetKeyRef.current !== resetKey || (!keepAlive && prevKeepAliveRef.current)) {
    prevResetKeyRef.current = resetKey;
    prevKeepAliveRef.current = keepAlive;
    cursorRef.current = 0;
    lastFrameRef.current = 0;
    lastEmitRef.current = null;
  } else {
    prevKeepAliveRef.current = keepAlive;
    // Never rewind to 0 mid-thought when markdown markers (`**`) or liveTail
    // wording shift slightly — only clamp down if the string shrank.
    if (targetLen < cursorRef.current) {
      cursorRef.current = targetLen;
    }
  }
  targetRef.current = targetLen;
  activeRef.current = effectiveActive;

  // Effect 1: Cancel any running rAF only on unmount or row switch (never on chunk arrival!).
  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      lastEmitRef.current = null;
    };
  }, [resetKey]);

  // Effect 2: Start or pause the persistent rAF loop without tearing it down on new chunks.
  useEffect(() => {
    if (!hasRaf || !effectiveActive || targetLen === 0) {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      lastEmitRef.current = null;
      if (!keepAlive || targetLen === 0) {
        cursorRef.current = 0;
        setShownLen(0);
      }
      return;
    }

    // Seed at least 1 char immediately so the line never flashes empty on frame 1.
    if (cursorRef.current < 1 && targetLen >= 1) {
      cursorRef.current = 1;
      setShownLen(1);
    }

    const tick = (now: number) => {
      rafRef.current = null;
      if (!activeRef.current) {
        lastFrameRef.current = 0;
        lastEmitRef.current = null;
        return;
      }
      // Cap fallback React-state left-scroll loop to Paseo's 30Hz step cadence.
      const frame = advanceFrameBudget(lastEmitRef.current, now, INDICATOR_STEP_MS);
      if (!frame) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
        return;
      }
      lastEmitRef.current = frame.state;
      const dt = lastFrameRef.current === 0 ? 33 : Math.max(1, now - lastFrameRef.current);
      lastFrameRef.current = now;

      const nextCursor = advanceLeftScrollCursor(cursorRef.current, targetRef.current, dt);
      cursorRef.current = nextCursor;
      const nextInt = Math.min(targetRef.current, Math.max(1, Math.floor(nextCursor)));
      setShownLen((prev) => (prev === nextInt ? prev : nextInt));

      if (cursorRef.current < targetRef.current) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
      } else {
        lastFrameRef.current = 0;
        lastEmitRef.current = null;
      }
    };

    if (cursorRef.current < targetRef.current && rafRef.current === null) {
      lastFrameRef.current = 0;
      lastEmitRef.current = null;
      rafRef.current = globalThis.requestAnimationFrame(tick);
    } else if (cursorRef.current >= targetRef.current) {
      const clamped = Math.min(targetLen, Math.max(1, Math.floor(cursorRef.current)));
      setShownLen((prev) => (prev === clamped ? prev : clamped));
    }
  }, [hasRaf, effectiveActive, keepAlive, targetLen, normalized, resetKey]);

  if (!active || targetLen === 0) {
    return { text: "", active: false };
  }
  if (!hasRaf) {
    return { text: source, active: false };
  }
  const visibleCount = Math.min(targetLen, Math.max(1, shownLen || Math.floor(cursorRef.current) || 1));
  const sliceStart = Math.max(0, visibleCount - LEFT_SCROLL_DOM_WINDOW_CHARS);
  return { text: chars.slice(sliceStart, visibleCount).join(""), active: true };
}

/** Max unbroken single-paragraph tail size before bypassing per-frame ink-trail splits. */
const EXPANDED_INK_MAX_ACTIVE_CHARS = 3200;

type ExpandedBodyContentKind = "placeholder" | "preview" | "raw" | "translated";

const EXPANDED_ALPHA_LUT_MAX_BASES = 16;
const expandedAlphaColorCache = new Map<string, readonly string[]>();

function expandedColorWithAlpha(baseColor: string, alpha: number): string {
  const idx = Math.max(0, Math.min(100, Math.round(alpha * 100)));
  if (idx <= 0) return "transparent";
  if (idx >= 100) return baseColor;
  let table = expandedAlphaColorCache.get(baseColor);
  if (table === undefined) {
    if (expandedAlphaColorCache.size >= EXPANDED_ALPHA_LUT_MAX_BASES) {
      const oldest = expandedAlphaColorCache.keys().next().value;
      if (oldest !== undefined) expandedAlphaColorCache.delete(oldest);
    }
    const built = new Array<string>(101);
    built[0] = "transparent";
    built[100] = baseColor;
    for (let step = 1; step < 100; step += 1) {
      built[step] = withAlpha(baseColor, step / 100);
    }
    table = built;
    expandedAlphaColorCache.set(baseColor, table);
  }
  return table[idx]!;
}

interface ExpandedBodyInkState {
  readonly active: boolean;
  readonly frozenText: string;
  readonly activeText: string;
  readonly localProgress: number;
  readonly localSettledFloor: number;
  readonly gapLines: number;
  /** Increments each time a brand-new paragraph begins so it can gently float up as a whole block. */
  readonly paragraphIndex: number;
}

function commonUtf16PrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  if (i > 0 && i < max) {
    const prev = a.charCodeAt(i - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) i -= 1;
  }
  return i;
}

/** Emit cadence (~30fps) for expanded thinking body ink reveal. */
const EXPANDED_INK_FRAME_INTERVAL_MS = 33;

/**
 * Streams newly arriving text inside an expanded thinking box using fixed-grid
 * 60Hz continuous ink-bloom (`buildExpandedBloomSegments`).
 *
 * - Text already present when the user expands appears immediately (0ms).
 * - Transitioning from a loading placeholder (or timed-out raw text) into a
 *   freshly arrived translation always blooms smoothly from char 0, even on
 *   completed historical rows (`growing === false`).
 * - Live-tail wording revisions preserve the already-visible coverage length
 *   instead of rewinding back to `commonPrefix` and blanking out text.
 * - Completed paragraphs above the active ink tail freeze into a memoized
 *   static `<Text>` so even 30k+ character thoughts only re-layout the active
 *   trailing paragraph at 60Hz while hitting RN `TextMeasureCache`.
 */
function useExpandedBodyInkReveal(
  text: string,
  growing: boolean,
  isPlaceholder: boolean,
  resetKey: string | number,
  contentKind: ExpandedBodyContentKind = isPlaceholder ? "placeholder" : "raw",
  jitterBuffered = false,
  agentId?: string,
): ExpandedBodyInkState {
  const hasRaf =
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function";

  const prevResetKeyRef = useRef<string | number>(resetKey);
  const prevTextRef = useRef<string>(text);
  const prevPlaceholderRef = useRef<boolean>(isPlaceholder);
  const prevContentKindRef = useRef<ExpandedBodyContentKind>(contentKind);
  const prevGrowingRef = useRef<boolean>(growing);
  const totalCpRef = useRef<number>(-1);
  if (totalCpRef.current === -1) {
    totalCpRef.current = countCodePoints(text);
  }
  const cursorRef = useRef<number>(totalCpRef.current + EXPANDED_BLOOM_WAVE_WIDTH);
  const rateRef = useRef<number>(0);
  const settledFloorRef = useRef<number>(totalCpRef.current);
  const frozenRef = useRef<{
    text: string;
    activeStartUtf16: number;
    activeCpOffset: number;
    gapLines: number;
    paragraphIndex: number;
  }>({ text: "", activeStartUtf16: 0, activeCpOffset: 0, gapLines: 0, paragraphIndex: 0 });
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const [, setTick] = useState(0);

  const snapSettled = (nextText: string) => {
    const total = countCodePoints(nextText);
    totalCpRef.current = total;
    cursorRef.current = total + EXPANDED_BLOOM_WAVE_WIDTH;
    rateRef.current = 0;
    settledFloorRef.current = total;
    frozenRef.current = {
      text: "",
      activeStartUtf16: 0,
      activeCpOffset: 0,
      gapLines: 0,
      paragraphIndex: 0,
    };
  };

  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    prevTextRef.current = text;
    prevPlaceholderRef.current = isPlaceholder;
    prevContentKindRef.current = contentKind;
    prevGrowingRef.current = growing;
    snapSettled(text);
  } else if (text !== prevTextRef.current) {
    const prevText = prevTextRef.current;
    const wasPlaceholder = prevPlaceholderRef.current;
    const prevKind = prevContentKindRef.current;
    const wasGrowing = prevGrowingRef.current;
    prevTextRef.current = text;
    prevPlaceholderRef.current = isPlaceholder;
    prevContentKindRef.current = contentKind;
    prevGrowingRef.current = growing;

    const arrivedFromPlaceholderOrRaw =
      (wasPlaceholder && !isPlaceholder) ||
      (prevKind === "raw" && contentKind === "translated");
    const arrivedFromPreview = prevKind === "preview" && contentKind === "translated";

    if (!hasRaf || isPlaceholder || contentKind === "preview") {
      snapSettled(text);
    } else if (arrivedFromPreview) {
      // Transitioning from a visible translated preview (`preview\n\n…`) into
      // the full translation preserves any shared leading prefix without
      // flashing white, and blooms only the remaining unseen content.
      const cleanPrev = prevText.endsWith("\n\n…") ? prevText.slice(0, -3) : prevText;
      const commonUtf16 = commonUtf16PrefixLength(cleanPrev, text);
      const commonCp = countCodePoints(text.slice(0, commonUtf16));
      totalCpRef.current = countCodePoints(text);
      settledFloorRef.current = commonCp;
      cursorRef.current = commonCp;
      frozenRef.current = {
        text: "",
        activeStartUtf16: 0,
        activeCpOffset: 0,
        gapLines: 0,
        paragraphIndex: 1,
      };
    } else if (arrivedFromPlaceholderOrRaw) {
      // Fresh translation arriving after a loading placeholder (or replacing
      // timed-out raw fallback) always blooms cleanly from char 0, even on
      // completed historical rows where `growing` is false.
      totalCpRef.current = countCodePoints(text);
      cursorRef.current = 0;
      settledFloorRef.current = 0;
      frozenRef.current = {
        text: "",
        activeStartUtf16: 0,
        activeCpOffset: 0,
        gapLines: 0,
        paragraphIndex: 1,
      };
    } else if (!growing && !wasGrowing && cursorRef.current >= totalCpRef.current + EXPANDED_BLOOM_WAVE_WIDTH) {
      snapSettled(text);
    } else if (text.startsWith(prevText)) {
      const prevTotal = totalCpRef.current;
      totalCpRef.current += countCodePoints(text.slice(prevText.length));
      if (cursorRef.current > prevTotal) {
        settledFloorRef.current = Math.max(settledFloorRef.current, prevTotal);
        cursorRef.current = prevTotal;
      }
    } else if (prevText.endsWith("…") && text.startsWith(prevText.slice(0, -1))) {
      const commonUtf16 = prevText.length - 1;
      const commonCp = Math.max(0, totalCpRef.current - 1);
      totalCpRef.current = commonCp + countCodePoints(text.slice(commonUtf16));
      if (cursorRef.current > commonCp) {
        settledFloorRef.current = Math.min(commonCp, Math.max(settledFloorRef.current, commonCp));
        cursorRef.current = commonCp;
      } else {
        settledFloorRef.current = Math.min(settledFloorRef.current, commonCp);
      }
      if (frozenRef.current.activeStartUtf16 > commonUtf16) {
        frozenRef.current = {
          text: "",
          activeStartUtf16: 0,
          activeCpOffset: 0,
          gapLines: 0,
          paragraphIndex: frozenRef.current.paragraphIndex,
        };
      }
    } else {
      // Non-prefix revision (e.g. live-tail Chinese wording polish or finalized
      // closed sentence replacing draft translation): keep cursor monotonic
      // without snapping unreached text opaque or blanking already-lit text.
      const prevTotal = totalCpRef.current;
      const prevCursor = cursorRef.current;
      const commonUtf16 = commonUtf16PrefixLength(prevText, text);
      const commonCp = countCodePoints(text.slice(0, commonUtf16));
      const nextTotal = commonCp + countCodePoints(text.slice(commonUtf16));
      totalCpRef.current = nextTotal;

      if (prevCursor >= prevTotal + EXPANDED_BLOOM_WAVE_WIDTH) {
        if (nextTotal <= prevTotal) {
          cursorRef.current = nextTotal + EXPANDED_BLOOM_WAVE_WIDTH;
          settledFloorRef.current = nextTotal;
        } else {
          const keepVisible = Math.min(nextTotal, prevTotal);
          settledFloorRef.current = keepVisible;
          cursorRef.current = keepVisible;
        }
      } else if (prevCursor > prevTotal) {
        if (nextTotal <= prevTotal) {
          cursorRef.current = Math.min(prevCursor, nextTotal + EXPANDED_BLOOM_WAVE_WIDTH);
          settledFloorRef.current = Math.min(settledFloorRef.current, nextTotal);
        } else {
          settledFloorRef.current = Math.max(settledFloorRef.current, prevTotal);
          cursorRef.current = prevTotal;
        }
      } else {
        const keepCursor = Math.min(nextTotal, prevCursor);
        settledFloorRef.current = Math.min(settledFloorRef.current, commonCp, keepCursor);
        cursorRef.current = keepCursor;
      }
      if (frozenRef.current.activeStartUtf16 > commonUtf16) {
        frozenRef.current = {
          text: "",
          activeStartUtf16: 0,
          activeCpOffset: 0,
          gapLines: 0,
          paragraphIndex: frozenRef.current.paragraphIndex,
        };
      }
    }
  } else {
    prevPlaceholderRef.current = isPlaceholder;
    prevContentKindRef.current = contentKind;
    prevGrowingRef.current = growing;
  }

  if (hasRaf && !isPlaceholder && cursorRef.current < totalCpRef.current + EXPANDED_BLOOM_WAVE_WIDTH) {
    const f = frozenRef.current;
    const currentActive = text.slice(f.activeStartUtf16);
    const settledGlobalCp = Math.max(
      settledFloorRef.current,
      Math.floor(cursorRef.current - EXPANDED_BLOOM_WAVE_WIDTH) - 1,
    );
    const settledLocalCp = settledGlobalCp - f.activeCpOffset;
    if (settledLocalCp > 0) {
      const advance = findSettledBodySplit(currentActive, settledLocalCp);
      if (advance !== null) {
        const prefixSep = f.text !== "" ? "\n".repeat(f.gapLines + 1) : "";
        frozenRef.current = {
          text: f.text + prefixSep + advance.frozenDelta,
          activeStartUtf16: f.activeStartUtf16 + advance.nextActiveStart,
          activeCpOffset: f.activeCpOffset + advance.consumedCodePoints,
          gapLines: advance.gapLines,
          paragraphIndex: f.paragraphIndex + 1,
        };
      }
    }
  }

  const f = frozenRef.current;
  const activeText = text.slice(f.activeStartUtf16);
  const settledTarget = totalCpRef.current + EXPANDED_BLOOM_WAVE_WIDTH;
  const needsAnim =
    hasRaf &&
    !isPlaceholder &&
    text.length > 0 &&
    cursorRef.current < settledTarget - 0.05 &&
    activeText.length <= EXPANDED_INK_MAX_ACTIVE_CHARS;

  if (!needsAnim && cursorRef.current < settledTarget) {
    cursorRef.current = settledTarget;
    rateRef.current = 0;
    settledFloorRef.current = totalCpRef.current;
    frozenRef.current = {
      text: "",
      activeStartUtf16: 0,
      activeCpOffset: 0,
      gapLines: 0,
      paragraphIndex: 0,
    };
  }

  const fgActive = useAppActive(needsAnim);
  const tabVisible = useAgentTabVisible(agentId, needsAnim && fgActive);
  const appActive = fgActive && tabVisible;
  const needsAnimRef = useRef<boolean>(needsAnim && appActive);
  needsAnimRef.current = needsAnim && appActive;
  const jitterBufferedRef = useRef<boolean>(jitterBuffered);
  jitterBufferedRef.current = jitterBuffered;

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      rateRef.current = 0;
    };
  }, [resetKey]);

  useEffect(() => {
    if (!needsAnim || !appActive) {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      rateRef.current = 0;
      return;
    }
    if (rafRef.current !== null) return;

    let budgetState: FrameBudgetState | null = null;
    const tick = (now: number) => {
      rafRef.current = null;
      if (!needsAnimRef.current) {
        lastFrameRef.current = 0;
        rateRef.current = 0;
        budgetState = null;
        return;
      }
      // Drive expanded thinking fixed-grid ink at exact 60.000Hz (`1000/60`)
      // via phase-anchor budget while hitting RN `TextMeasureCache`.
      const frame = advanceFrameBudget(budgetState, now, MAX_60HZ_FRAME_INTERVAL_MS);
      if (!frame) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
        return;
      }
      budgetState = frame.state;
      const dt =
        lastFrameRef.current === 0
          ? MAX_60HZ_FRAME_INTERVAL_MS
          : Math.max(1, now - lastFrameRef.current);
      lastFrameRef.current = now;
      const target = totalCpRef.current;
      const step = stepExpandedInkPacer(cursorRef.current, rateRef.current, target, dt, {
        waveWidth: EXPANDED_BLOOM_WAVE_WIDTH,
        buffered: jitterBufferedRef.current,
      });
      cursorRef.current = step.cursor;
      rateRef.current = step.rateCps;
      const done = step.cursor >= target + EXPANDED_BLOOM_WAVE_WIDTH - 0.05;
      if (done) {
        cursorRef.current = target + EXPANDED_BLOOM_WAVE_WIDTH;
        rateRef.current = 0;
        settledFloorRef.current = target;
        frozenRef.current = {
          text: "",
          activeStartUtf16: 0,
          activeCpOffset: 0,
          gapLines: 0,
          paragraphIndex: 0,
        };
        lastFrameRef.current = 0;
        budgetState = null;
        setTick((v) => (v + 1) & 0x7fffffff);
        return;
      }
      setTick((v) => (v + 1) & 0x7fffffff);
      rafRef.current = globalThis.requestAnimationFrame(tick);
    };

    lastFrameRef.current = 0;
    rafRef.current = globalThis.requestAnimationFrame(tick);
  }, [needsAnim, appActive, text, resetKey]);

  if (!needsAnim) {
    return {
      active: false,
      frozenText: "",
      activeText: "",
      localProgress: Number.POSITIVE_INFINITY,
      localSettledFloor: 0,
      gapLines: 0,
      paragraphIndex: 0,
    };
  }

  return {
    active: true,
    frozenText: frozenRef.current.text,
    activeText,
    localProgress: Math.max(0, cursorRef.current - frozenRef.current.activeCpOffset),
    localSettledFloor: Math.max(0, settledFloorRef.current - frozenRef.current.activeCpOffset),
    gapLines: frozenRef.current.gapLines,
    paragraphIndex: frozenRef.current.paragraphIndex,
  };
}

/**
 * Render an expanded thinking tail using true `rgba(...)` text colors so iOS
 * React Native `NSAttributedString` (which ignores `opacity` on nested `<Text>`)
 * fades newly arrived phrases smoothly from their front half to their tail.
 */
function renderExpandedBloomText(
  chars: readonly string[],
  progress: number,
  baseColor: string,
  settledFloor: number,
) {
  const segments = buildExpandedBloomSegments(
    chars,
    progress,
    EXPANDED_BLOOM_WAVE_WIDTH,
    settledFloor,
  );
  if (segments.length === 0) return "";
  if (segments.length === 1 && segments[0]!.alpha >= 0.995) {
    return segments[0]!.text;
  }
  return segments.map((seg, idx) => {
    if (seg.alpha >= 0.995) return seg.text;
    if (seg.alpha <= 0.005) {
      return (
        <Text key={idx} style={{ color: "transparent" }}>
          {seg.text}
        </Text>
      );
    }
    const tinted = expandedColorWithAlpha(baseColor, seg.alpha);
    return (
      <Text
        key={idx}
        style={tinted !== "transparent" ? { color: tinted } : { opacity: seg.alpha }}
      >
        {seg.text}
      </Text>
    );
  });
}

const EXPANDED_INNER_ABS_STYLE: ViewStyle = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
};
const EXPANDED_NATIVE_HEIGHT_MIN_STEP_PT = 0.6;
const EXPANDED_SCROLL_GLIDE_MAX_DELTA_PT = 360;

function roundExpandedPhysicalPx(height: number): number {
  return Math.round(height * 3) / 3;
}

function ExpandedThinkingBody({
  agentId,
  text,
  growing,
  isPlaceholder,
  contentKind,
  jitterBuffered = false,
  trailingEllipsis = false,
  maxHeight = 0,
  resetKey,
  style,
}: {
  agentId?: string;
  text: string;
  growing: boolean;
  isPlaceholder: boolean;
  contentKind?: ExpandedBodyContentKind;
  jitterBuffered?: boolean;
  trailingEllipsis?: boolean;
  maxHeight?: number;
  resetKey: string;
  style: TextStyle & { color: string; lineHeight: number };
}) {
  const hasRaf =
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function";
  const ink = useExpandedBodyInkReveal(
    text,
    growing,
    isPlaceholder,
    resetKey,
    contentKind,
    jitterBuffered,
    agentId,
  );
  const chars = useMemo(() => Array.from(ink.activeText), [ink.activeText]);
  const frozen = useMemo(
    () => ink.frozenText !== "" ? (
      <Text style={style} selectable>
        {ink.frozenText}
      </Text>
    ) : null,
    [ink.frozenText, style],
  );

  // Smooth pixel-level height glider while the expanded box is still growing
  // below `maxHeight` (e.g. 21pt -> 260pt): eliminates discrete +21pt/+42pt
  // main-timeline jumps and hands off seamlessly at `maxHeight` to the
  // ScrollView's 60Hz `scrollTo` glider with 0pt outer height jump.
  const heightStateRef = useRef<{
    resetKey: string;
    everGrew: boolean;
    reachedMax: boolean;
    measuredHeight: number;
    displayHeight: number;
    lastRenderedHeight: number;
    velocity: number;
    rafId: number | null;
    lastTs: number;
    budget: FrameBudgetState | null;
  }>({
    resetKey,
    everGrew: growing || ink.active || isPlaceholder,
    reachedMax: false,
    measuredHeight: 0,
    displayHeight: 0,
    lastRenderedHeight: 0,
    velocity: 0,
    rafId: null,
    lastTs: 0,
    budget: null,
  });
  const hs = heightStateRef.current;
  const [, setHeightTick] = useState(0);

  const stopHeightGlide = () => {
    if (hs.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(hs.rafId);
      hs.rafId = null;
    }
    hs.velocity = 0;
    hs.lastTs = 0;
    hs.budget = null;
  };

  if (hs.resetKey !== resetKey) {
    stopHeightGlide();
    hs.resetKey = resetKey;
    hs.everGrew = growing || ink.active || isPlaceholder;
    hs.reachedMax = false;
    hs.measuredHeight = 0;
    hs.displayHeight = 0;
    hs.lastRenderedHeight = 0;
  } else if (growing || ink.active || isPlaceholder) {
    hs.everGrew = true;
  }

  const heightTarget =
    maxHeight > 0 && hs.measuredHeight > 0 ? Math.min(hs.measuredHeight, maxHeight) : 0;
  const heightNeedsAnim =
    hasRaf &&
    maxHeight > 0 &&
    hs.everGrew &&
    !hs.reachedMax &&
    heightTarget > 0 &&
    hs.displayHeight > 0 &&
    hs.displayHeight < heightTarget - 0.35;
  const heightFgActive = useAppActive(heightNeedsAnim);
  const heightTabVisible = useAgentTabVisible(agentId, heightNeedsAnim && heightFgActive);
  const heightAppActive = heightFgActive && heightTabVisible;
  const heightActiveRef = useRef<boolean>(heightNeedsAnim && heightAppActive);
  heightActiveRef.current = heightNeedsAnim && heightAppActive;
  const maxHeightRef = useRef<number>(maxHeight);
  maxHeightRef.current = maxHeight;

  useEffect(() => {
    return () => {
      stopHeightGlide();
    };
  }, [resetKey]);

  useEffect(() => {
    if (!heightNeedsAnim || !heightAppActive) {
      stopHeightGlide();
      if (!heightAppActive && heightTarget > 0 && hs.displayHeight < heightTarget) {
        hs.displayHeight = heightTarget;
        hs.lastRenderedHeight = roundExpandedPhysicalPx(heightTarget);
        if (maxHeight > 0 && heightTarget >= maxHeight - 0.5) hs.reachedMax = true;
        setHeightTick((v) => (v + 1) & 0x7fffffff);
      }
      return;
    }
    if (hs.rafId !== null) return;

    const tick = (now: number) => {
      hs.rafId = null;
      if (!heightActiveRef.current) {
        stopHeightGlide();
        return;
      }
      const frame = advanceFrameBudget(hs.budget, now, MAX_60HZ_FRAME_INTERVAL_MS);
      if (!frame) {
        hs.rafId = globalThis.requestAnimationFrame(tick);
        return;
      }
      hs.budget = frame.state;
      const dt =
        hs.lastTs === 0 ? MAX_60HZ_FRAME_INTERVAL_MS : Math.max(1, now - hs.lastTs);
      hs.lastTs = now;
      const limitH = maxHeightRef.current;
      const targetH = limitH > 0 ? Math.min(hs.measuredHeight, limitH) : hs.measuredHeight;
      const step = stepLinearScrollGlide(hs.displayHeight, hs.velocity, targetH, dt);
      hs.displayHeight = step.value;
      hs.velocity = step.velocity;
      const nextRounded = roundExpandedPhysicalPx(step.value);
      const reachedCap = limitH > 0 && step.value >= limitH - 0.5;
      if (reachedCap) {
        hs.displayHeight = limitH;
        hs.lastRenderedHeight = roundExpandedPhysicalPx(limitH);
        hs.reachedMax = true;
        stopHeightGlide();
        setHeightTick((v) => (v + 1) & 0x7fffffff);
        return;
      }
      const minStep = Platform?.OS === "web" ? 0.1 : EXPANDED_NATIVE_HEIGHT_MIN_STEP_PT;
      const changed =
        step.settled || Math.abs(nextRounded - hs.lastRenderedHeight) >= minStep;
      if (changed) {
        hs.lastRenderedHeight = nextRounded;
        setHeightTick((v) => (v + 1) & 0x7fffffff);
      }
      if (step.settled) {
        stopHeightGlide();
        return;
      }
      hs.rafId = globalThis.requestAnimationFrame(tick);
    };

    hs.lastTs = 0;
    hs.rafId = globalThis.requestAnimationFrame(tick);
  }, [heightNeedsAnim, heightAppActive, heightTarget, maxHeight, resetKey]);

  const handleInnerLayout = (event: { nativeEvent?: { layout?: { height?: number } } }) => {
    const nextH = event?.nativeEvent?.layout?.height;
    if (typeof nextH !== "number" || !Number.isFinite(nextH) || nextH <= 0) return;
    if (Math.abs(nextH - hs.measuredHeight) < 0.25) return;
    const prevMeasured = hs.measuredHeight;
    hs.measuredHeight = nextH;
    if (prevMeasured === 0) {
      // First measurement on open: adopt immediately (no animation from 0).
      const initialH = maxHeight > 0 ? Math.min(nextH, maxHeight) : nextH;
      hs.displayHeight = initialH;
      hs.lastRenderedHeight = roundExpandedPhysicalPx(initialH);
      if (maxHeight > 0 && nextH >= maxHeight - 0.5) {
        hs.reachedMax = true;
      }
      return;
    }
    if (hs.reachedMax) return;
    if (nextH < hs.displayHeight) {
      hs.displayHeight = nextH;
      hs.lastRenderedHeight = roundExpandedPhysicalPx(nextH);
      hs.velocity = 0;
      setHeightTick((v) => (v + 1) & 0x7fffffff);
      return;
    }
    if (maxHeight > 0 && nextH > hs.displayHeight + 0.35) {
      setHeightTick((v) => (v + 1) & 0x7fffffff);
    }
  };

  let bodyContent: ReactElement;
  if (!ink.active) {
    if (trailingEllipsis && text !== "") {
      const mutedEllipsis = expandedColorWithAlpha(style.color, 0.55);
      bodyContent = (
        <Text style={style} selectable>
          {text}
          <Text style={mutedEllipsis !== "transparent" ? { color: mutedEllipsis } : { opacity: 0.55 }}>
            {"…"}
          </Text>
        </Text>
      );
    } else {
      bodyContent = (
        <Text style={style} selectable>
          {text}
        </Text>
      );
    }
  } else {
    bodyContent = (
      <>
        {frozen}
        <Text
          style={frozen && ink.gapLines > 0 ? [style, { marginTop: ink.gapLines * style.lineHeight }] : style}
          selectable
        >
          {renderExpandedBloomText(chars, ink.localProgress, style.color, ink.localSettledFloor)}
        </Text>
      </>
    );
  }

  const trackHeight = hasRaf && maxHeight > 0 && hs.everGrew;
  const keepHeightClip =
    trackHeight &&
    !hs.reachedMax &&
    hs.measuredHeight > 0 &&
    (heightNeedsAnim || growing || ink.active || isPlaceholder);
  if (!trackHeight) {
    return bodyContent;
  }
  const clippedHeight =
    hs.lastRenderedHeight > 0
      ? hs.lastRenderedHeight
      : roundExpandedPhysicalPx(hs.displayHeight);
  return (
    <View
      style={
        keepHeightClip && clippedHeight > 0
          ? { position: "relative", height: clippedHeight, overflow: "hidden" }
          : undefined
      }
    >
      <View
        onLayout={handleInnerLayout}
        style={keepHeightClip && clippedHeight > 0 ? EXPANDED_INNER_ABS_STYLE : undefined}
      >
        {bodyContent}
      </View>
    </View>
  );
}

/** Distance (px) from the bottom edge that still counts as following the tail. */
const STICK_TO_BOTTOM_THRESHOLD = 24;

interface BodyScrollTracker {
  stickToBottom: boolean;
  lastScrollY: number | null;
  lastMaxReachableY: number | null;
  stickyAnchorY: number | null;
  /** Pre-growth bottom edge preserved across multi-frame iOS bottom overscroll bounces. */
  overscrollReturnFloorY: number | null;
  userDragging: boolean;
  userMomentum: boolean;
  awaitingMomentum: boolean;
  endDragTimer: ReturnType<typeof setTimeout> | null;
  pendingFollow: boolean;
  viewportHeight: number;
  contentHeight: number;
  glideY: number | null;
  glideVel: number;
  glideTargetY: number;
  glideRafId: number | null;
  glideLastTs: number;
  glideBudget: FrameBudgetState | null;
  lastProgrammaticY: number | null;
  initialOpenSnapPending: boolean;
}

function createBodyScrollTracker(): BodyScrollTracker {
  return {
    stickToBottom: true,
    lastScrollY: null,
    lastMaxReachableY: null,
    stickyAnchorY: null,
    overscrollReturnFloorY: null,
    userDragging: false,
    userMomentum: false,
    awaitingMomentum: false,
    endDragTimer: null,
    pendingFollow: false,
    viewportHeight: 0,
    contentHeight: 0,
    glideY: null,
    glideVel: 0,
    glideTargetY: 0,
    glideRafId: null,
    glideLastTs: 0,
    glideBudget: null,
    lastProgrammaticY: null,
    initialOpenSnapPending: true,
  };
}

function stopScrollGlide(tracker: BodyScrollTracker): void {
  if (tracker.glideRafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(tracker.glideRafId);
    tracker.glideRafId = null;
  }
  tracker.glideY = null;
  tracker.glideVel = 0;
  tracker.glideLastTs = 0;
  tracker.glideBudget = null;
}

function clearEndDragTimer(tracker: BodyScrollTracker): void {
  if (tracker.endDragTimer !== null) {
    clearTimeout(tracker.endDragTimer);
    tracker.endDragTimer = null;
  }
}


/** Bounded cache so virtual-list recycles keep an observed thought's duration. */
const MAX_DURATION_RECORDS = 500;

/** Test ID for the right-aligned thinking duration text. */
export const THINKING_DURATION_TEST_ID = "dsh-thinking-duration";

interface DurationRecord {
  elapsedMs: number;
  settled: boolean;
  text: string;
}

const durationRecords = new Map<string, DurationRecord>();
const collisionSlotsByBaseKey = new Map<string, Set<string>>();
const collisionSlotToBaseKey = new Map<string, string>();

function mergeAnchorText(existingText: string | undefined, nextText: string): string {
  if (existingText === undefined || existingText === "") return nextText;
  if (nextText === "") return existingText;
  return nextText.length >= existingText.length ? nextText : existingText;
}

function isCompatibleThoughtText(
  record: DurationRecord,
  currentText: string,
  currentPhase: "streaming" | "complete",
): boolean {
  const cachedText = record.text;
  if (cachedText === currentText) return true;
  if (cachedText === "") return currentPhase === "streaming" || !record.settled;
  if (currentText === "") return !record.settled;
  if (record.settled && currentPhase === "complete") return false;
  if (record.settled) return currentText.startsWith(cachedText);
  return currentText.startsWith(cachedText) || cachedText.startsWith(currentText);
}

function deleteDurationRecord(key: string): void {
  durationRecords.delete(key);
  const baseKey = collisionSlotToBaseKey.get(key);
  if (baseKey !== undefined) {
    collisionSlotToBaseKey.delete(key);
    const slots = collisionSlotsByBaseKey.get(baseKey);
    if (slots !== undefined) {
      slots.delete(key);
      if (slots.size === 0) collisionSlotsByBaseKey.delete(baseKey);
    }
  }
}

function rememberDuration(key: string, record: DurationRecord, baseKey?: string): void {
  if (!durationRecords.has(key) && durationRecords.size >= MAX_DURATION_RECORDS) {
    const oldest = durationRecords.keys().next().value;
    if (oldest !== undefined) deleteDurationRecord(oldest);
  }
  durationRecords.set(key, record);
  if (baseKey !== undefined && baseKey !== key) {
    collisionSlotToBaseKey.set(key, baseKey);
    let slots = collisionSlotsByBaseKey.get(baseKey);
    if (slots === undefined) {
      slots = new Set<string>();
      collisionSlotsByBaseKey.set(baseKey, slots);
    }
    slots.add(key);
  }
}

/**
 * Resolve the storage slot for `(baseKey, text)` so two unrelated thoughts
 * sharing the exact same millisecond timestamp never collide or reuse each
 * other's cached duration.
 */
function resolveDurationKey(
  baseKey: string | undefined,
  text: string,
  phase: "streaming" | "complete",
): string | undefined {
  if (baseKey === undefined) return undefined;
  const primary = durationRecords.get(baseKey);
  if (primary !== undefined && isCompatibleThoughtText(primary, text, phase)) {
    return baseKey;
  }
  const slots = collisionSlotsByBaseKey.get(baseKey);
  if (slots !== undefined) {
    for (const slotKey of slots) {
      const record = durationRecords.get(slotKey);
      if (record !== undefined && isCompatibleThoughtText(record, text, phase)) {
        return slotKey;
      }
    }
  }
  if (primary === undefined) return baseKey;
  let slotIndex = 1;
  while (durationRecords.has(`${baseKey}\0#${slotIndex}`)) {
    slotIndex += 1;
  }
  return `${baseKey}\0#${slotIndex}`;
}

const seenBurstKeys = new Set<string>();

function rememberSeenBurstKey(key: string): void {
  if (seenBurstKeys.has(key)) return;
  if (seenBurstKeys.size >= MAX_DURATION_RECORDS) {
    const oldest = seenBurstKeys.values().next().value;
    if (oldest !== undefined) seenBurstKeys.delete(oldest);
  }
  seenBurstKeys.add(key);
}

/** Clear cached thinking durations; test-only helper. */
export function resetThinkingDurationsForTests(): void {
  durationRecords.clear();
  collisionSlotsByBaseKey.clear();
  collisionSlotToBaseKey.clear();
  seenBurstKeys.clear();
}

/**
 * Observe live elapsed duration strictly when the row is seen streaming.
 *
 * Historic / replayed rows that mount already settled keep `0` so the UI never
 * invents a fake elapsed time. Active duration is accumulated as
 * `baseElapsedMs + (now - segmentStartedAt)` so unmounting or pausing past the
 * 300ms settle window never inflates elapsed time with idle/unmounted gaps,
 * resuming a stream continues monotonically from the saved total, and system
 * clock rollbacks never move the reading backwards.
 */
function useThinkingDuration(
  growing: boolean,
  phase: "streaming" | "complete",
  cacheKey: string | undefined,
  baseKey: string | undefined,
  text: string,
  lastActivityAt: number,
  continuedKeyShift: boolean,
  agentId?: string,
): number {
  const cached = cacheKey === undefined ? undefined : durationRecords.get(cacheKey);
  const prevKeyRef = useRef<string | undefined>(cacheKey);
  const baseElapsedRef = useRef<number>(cached?.elapsedMs ?? 0);
  const segmentStartedAtRef = useRef<number | null>(null);
  const maxElapsedRef = useRef<number>(cached?.elapsedMs ?? 0);
  const wasGrowingRef = useRef<boolean>(false);
  const boundKeyRef = useRef<string | undefined>(cacheKey);
  const boundTextRef = useRef<string>(text);
  if (boundKeyRef.current === cacheKey) {
    boundTextRef.current = text;
  }
  const [state, setState] = useState<{ key: string | undefined; elapsedMs: number }>(() => ({
    key: cacheKey,
    elapsedMs: cached?.elapsedMs ?? 0,
  }));
  const durationActive = growing && phase === "streaming";
  const fgActive = useAppActive(durationActive);
  const tabVisible = useAgentTabVisible(agentId, durationActive && fgActive);
  const appActive = fgActive && tabVisible;
  const appActiveRef = useRef<boolean>(appActive);
  appActiveRef.current = appActive;
  const growingRef = useRef<boolean>(growing);
  growingRef.current = growing;
  const phaseRef = useRef<"streaming" | "complete">(phase);
  phaseRef.current = phase;
  const unmountedRef = useRef<boolean>(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (cacheKey === undefined) return;
    const existing = durationRecords.get(cacheKey);
    if (existing === undefined) return;
    const merged = mergeAnchorText(existing.text, text);
    if (merged !== existing.text) {
      rememberDuration(cacheKey, { ...existing, text: merged }, baseKey);
    }
  }, [cacheKey, baseKey, text]);

  useEffect(() => {
    boundKeyRef.current = cacheKey;
    boundTextRef.current = text;

    const commit = (nextElapsed: number) => {
      setState((prev) =>
        prev.key === cacheKey &&
        (prev.elapsedMs === nextElapsed ||
          formatThinkingDuration(prev.elapsedMs) === formatThinkingDuration(nextElapsed))
          ? prev
          : { key: cacheKey, elapsedMs: nextElapsed },
      );
    };

    const computeElapsedAt = (sampleAt: number): number => {
      if (segmentStartedAtRef.current === null) return maxElapsedRef.current;
      const delta = Math.max(0, sampleAt - segmentStartedAtRef.current);
      return Math.max(maxElapsedRef.current, baseElapsedRef.current + delta);
    };

    const flushSegmentAt = (sampleAt: number): number => {
      const total = computeElapsedAt(sampleAt);
      maxElapsedRef.current = total;
      baseElapsedRef.current = total;
      segmentStartedAtRef.current = null;
      return total;
    };

    if (prevKeyRef.current !== cacheKey) {
      const oldKey = prevKeyRef.current;
      prevKeyRef.current = cacheKey;
      if (continuedKeyShift) {
        const oldCached = oldKey === undefined ? undefined : durationRecords.get(oldKey);
        const carried = Math.max(flushSegmentAt(Date.now()), oldCached?.elapsedMs ?? 0);
        baseElapsedRef.current = carried;
        maxElapsedRef.current = carried;
        segmentStartedAtRef.current = null;
        if (oldKey !== undefined) {
          deleteDurationRecord(oldKey);
        }
        if (cacheKey !== undefined) {
          rememberDuration(
            cacheKey,
            {
              elapsedMs: carried,
              settled: false,
              text: mergeAnchorText(oldCached?.text, boundTextRef.current),
            },
            baseKey,
          );
        }
        commit(carried);
      } else {
        wasGrowingRef.current = false;
        segmentStartedAtRef.current = null;
        const keyCached = cacheKey === undefined ? undefined : durationRecords.get(cacheKey);
        baseElapsedRef.current = keyCached?.elapsedMs ?? 0;
        maxElapsedRef.current = keyCached?.elapsedMs ?? 0;
        commit(maxElapsedRef.current);
      }
    }

    const currentCached = cacheKey === undefined ? undefined : durationRecords.get(cacheKey);

    if (growing) {
      wasGrowingRef.current = true;
      const resumeBase = Math.max(maxElapsedRef.current, currentCached?.elapsedMs ?? 0);
      if (segmentStartedAtRef.current === null) {
        baseElapsedRef.current = resumeBase;
        maxElapsedRef.current = resumeBase;
      } else if (resumeBase > maxElapsedRef.current) {
        maxElapsedRef.current = resumeBase;
      }

      const recordSample = (sampleAt: number) => {
        const next = computeElapsedAt(sampleAt);
        maxElapsedRef.current = next;
        if (cacheKey !== undefined) {
          const existing = durationRecords.get(cacheKey);
          rememberDuration(
            cacheKey,
            {
              elapsedMs: next,
              settled: false,
              text: mergeAnchorText(existing?.text, boundTextRef.current),
            },
            baseKey,
          );
        }
        commit(next);
      };

      if (phase === "streaming") {
        if (segmentStartedAtRef.current === null) {
          segmentStartedAtRef.current = Date.now();
        }
        if (!appActive) {
          // Pause the UI tick interval while backgrounded, keeping
          // `segmentStartedAtRef` intact so real server thinking time is
          // preserved seamlessly upon returning to the foreground.
          return () => {
            if (
              unmountedRef.current &&
              segmentStartedAtRef.current !== null
            ) {
              const flushed = flushSegmentAt(Date.now());
              if (cacheKey !== undefined) {
                const existing = durationRecords.get(cacheKey);
                if (existing === undefined || !existing.settled) {
                  rememberDuration(
                    cacheKey,
                    {
                      elapsedMs: flushed,
                      settled: false,
                      text: mergeAnchorText(existing?.text, boundTextRef.current),
                    },
                    baseKey,
                  );
                }
              }
            }
          };
        }
        const tick = () => recordSample(Date.now());
        tick();
        // One 100ms ticker app-wide (see `shared-duration-ticker`): N live rows
        // subscribe to one interval, and it drains to zero when none is live.
        const unsubscribe = subscribeDurationTick(tick);
        return () => {
          unsubscribe();
          const pausingForBackground =
            !unmountedRef.current &&
            !appActiveRef.current &&
            growingRef.current &&
            phaseRef.current === "streaming";
          if (!pausingForBackground && segmentStartedAtRef.current !== null) {
            const flushed = flushSegmentAt(Date.now());
            if (cacheKey !== undefined) {
              const existing = durationRecords.get(cacheKey);
              if (existing === undefined || !existing.settled) {
                rememberDuration(
                  cacheKey,
                  {
                    elapsedMs: flushed,
                    settled: false,
                    text: mergeAnchorText(existing?.text, boundTextRef.current),
                  },
                  baseKey,
                );
              }
            }
          }
        };
      }

      // Inside the settle debounce window (`phase === "complete"`): anchor to
      // the last real activity moment rather than ticking through the 300ms wait.
      const settledSample = flushSegmentAt(lastActivityAt);
      if (cacheKey !== undefined) {
        const existing = durationRecords.get(cacheKey);
        rememberDuration(
          cacheKey,
          {
            elapsedMs: settledSample,
            settled: false,
            text: mergeAnchorText(existing?.text, boundTextRef.current),
          },
          baseKey,
        );
      }
      commit(settledSample);
      return undefined;
    }

    if (wasGrowingRef.current) {
      wasGrowingRef.current = false;
      const finalMs = flushSegmentAt(lastActivityAt);
      if (cacheKey !== undefined) {
        const existing = durationRecords.get(cacheKey);
        rememberDuration(
          cacheKey,
          {
            elapsedMs: finalMs,
            settled: true,
            text: mergeAnchorText(existing?.text, boundTextRef.current),
          },
          baseKey,
        );
      }
      commit(finalMs);
      return undefined;
    }

    if (currentCached?.settled) {
      segmentStartedAtRef.current = null;
      baseElapsedRef.current = currentCached.elapsedMs;
      maxElapsedRef.current = currentCached.elapsedMs;
      commit(currentCached.elapsedMs);
      return undefined;
    }

    if (cacheKey !== undefined && currentCached !== undefined && !currentCached.settled) {
      rememberDuration(
        cacheKey,
        {
          elapsedMs: currentCached.elapsedMs,
          settled: true,
          text: mergeAnchorText(currentCached.text, boundTextRef.current),
        },
        baseKey,
      );
      baseElapsedRef.current = currentCached.elapsedMs;
      maxElapsedRef.current = currentCached.elapsedMs;
      commit(currentCached.elapsedMs);
    }
    return undefined;
  }, [growing, phase, appActive, cacheKey, baseKey, lastActivityAt, continuedKeyShift]);

  if (state.key === cacheKey || continuedKeyShift) return state.elapsedMs;
  return cached?.elapsedMs ?? 0;
}

/**
 * A thought this young translates on its own even when it first mounts already
 * finished: Claude and Codex deliver reasoning in one block, and a background or
 * unopened session only mounts its rows after the fact. Older rows stay
 * cache-only so reopening a long history costs no model requests.
 */
const RECENT_THOUGHT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Longer recent thoughts translate only their collapsed preview until opened. */
const RECENT_FULL_TRANSLATE_MAX_CHARS = 1_500;
/** Expanded-body loading budget for a recent settled translation started on mount. */
const RECENT_PENDING_FALLBACK_MS = 6_000;
/** Max age for a single-shot completed thought (e.g. Claude) to enter with live fade & ink bloom. */
const LIVE_BURST_FRESH_MS = 60_000;
/** Max wait while a live single-shot English thought holds its collapsed summary blank for Chinese translation. */
const LIVE_BURST_HOLD_MS = 2_200;

export function InlineThinking({
  theme,
  host,
  layout,
  agentId,
  timestamp,
  item,
}: PluginTimelineItemProps<InlineThinkingData>) {
  const { text, phase } = item.data;
  const rowAt = normalizeRowTimestamp(timestamp);
  const hostId = typeof host?.id === "string" ? host.id : "";
  const rowKey = rowAt !== 0 ? `thinking:${rowAt}` : undefined;
  const baseDurationKey =
    typeof agentId === "string" && agentId !== "" && rowKey !== undefined
      ? `${hostId}\0${agentId}\0${rowKey}`
      : undefined;
  const durationKey = resolveDurationKey(baseDurationKey, text, phase);
  const hasCommittedRenderRef = useRef(false);
  const renderIdentityRef = useRef<object | null>(null);
  if (renderIdentityRef.current === null) {
    renderIdentityRef.current = {};
  }
  useEffect(() => {
    hasCommittedRenderRef.current = true;
  }, []);
  if (typeof agentId === "string" && agentId !== "" && rowAt !== 0) {
    noteRender(
      agentId,
      rowAt,
      !hasCommittedRenderRef.current,
      renderIdentityRef.current,
    );
  }
  const { growing, lastActivityAt, continuedKeyShift } = useGrowing(
    text,
    phase,
    durationKey,
    hostId,
    agentId,
    rowAt,
  );
  // The duration badge owns its tick state (see `ThinkingDuration`); the row
  // only mirrors whether it is present and how wide it measured, so neither the
  // 100ms tick nor a width change repaints the whole thinking row subtree.
  const [hasDuration, setHasDuration] = useState(false);
  const [durationWidth, setDurationWidth] = useState(0);
  // The width the preview line has to work with, derived from its ancestors.
  //
  // Measuring the line itself does not work: the sweep container is
  // content-sized (the web build pins `width: max-content` on it, the native
  // sweep is sized by its content), so a `flex: 1` child inside it has no
  // definite basis and reports its own content width — a feedback loop that
  // collapsed the window to a couple of characters on the desktop client while
  // the settled row (which needs no width) looked fine. The row, the label, and
  // the trailing duration box are all definite, so the line is what is left over.
  const { style, sync: styleSync } = useTimelineStyle();
  const expandedMaxHeight =
    "expandedMaxHeight" in style &&
    typeof (style as { expandedMaxHeight?: unknown }).expandedMaxHeight === "number"
      ? (style as { expandedMaxHeight: number }).expandedMaxHeight
      : EXPANDED_MAX_HEIGHT_DEFAULT;
  const [rowWidth, setRowWidth] = useState(0);
  const [labelWidth, setLabelWidth] = useState(0);
  const reservedDurationWidth = hasDuration ? durationWidth + style.toolRowGap : 0;
  const lineWidth = Math.max(
    0,
    rowWidth -
      THINK_ICON_SIZE -
      style.toolRowGap -
      labelWidth -
      style.toolRowGap -
      reservedDurationWidth,
  );
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? false;
  const collapseBody = (event?: unknown) => {
    if (shouldCollapseOnBodyPress(event)) setManual(false);
  };
  const scrollRef = useRef<ScrollView | null>(null);
  const scrollTrackerRef = useRef<BodyScrollTracker>(createBodyScrollTracker());
  const prevOpenRef = useRef<boolean>(open);
  const prevScrollKeyRef = useRef<string | undefined>(durationKey);
  const continuedKeyShiftRef = useRef<boolean>(continuedKeyShift);
  continuedKeyShiftRef.current = continuedKeyShift;
  const everStreamedWhileOpenRef = useRef<boolean>(false);
  const activeStreamNowRef = useRef<boolean>(growing);
  const expandedMaxHeightRef = useRef<number>(expandedMaxHeight);
  expandedMaxHeightRef.current = expandedMaxHeight;

  const startSmoothScrollGlide = (tracker: BodyScrollTracker, nextTargetY: number) => {
    const currentY =
      tracker.glideY ??
      Math.max(tracker.lastScrollY ?? 0, tracker.lastProgrammaticY ?? 0);
    tracker.glideTargetY = nextTargetY;
    if (tracker.glideY === null) {
      tracker.glideY = currentY;
    }
    if (tracker.glideRafId !== null) return;

    const tick = (now: number) => {
      tracker.glideRafId = null;
      if (
        scrollTrackerRef.current !== tracker ||
        !tracker.stickToBottom ||
        tracker.userDragging ||
        tracker.userMomentum ||
        tracker.awaitingMomentum
      ) {
        stopScrollGlide(tracker);
        return;
      }
      const node = scrollRef.current;
      if (node === null || typeof node.scrollTo !== "function") {
        stopScrollGlide(tracker);
        return;
      }
      if (!isAppActiveNow() || !isAgentTabVisibleNow(agentId)) {
        const finalY = roundExpandedPhysicalPx(tracker.glideTargetY);
        stopScrollGlide(tracker);
        tracker.lastProgrammaticY = finalY;
        node.scrollTo({ y: finalY, animated: false });
        return;
      }
      const frame = advanceFrameBudget(tracker.glideBudget, now, MAX_60HZ_FRAME_INTERVAL_MS);
      if (!frame) {
        tracker.glideRafId = globalThis.requestAnimationFrame(tick);
        return;
      }
      tracker.glideBudget = frame.state;
      const dt =
        tracker.glideLastTs === 0
          ? MAX_60HZ_FRAME_INTERVAL_MS
          : Math.max(1, now - tracker.glideLastTs);
      tracker.glideLastTs = now;
      const step = stepLinearScrollGlide(
        tracker.glideY ?? 0,
        tracker.glideVel,
        tracker.glideTargetY,
        dt,
      );
      tracker.glideY = step.value;
      tracker.glideVel = step.velocity;
      const roundedY = roundExpandedPhysicalPx(step.value);
      tracker.lastProgrammaticY = roundedY;
      node.scrollTo({ y: roundedY, animated: false });
      if (step.settled) {
        stopScrollGlide(tracker);
        return;
      }
      tracker.glideRafId = globalThis.requestAnimationFrame(tick);
    };

    tracker.glideLastTs = 0;
    tracker.glideRafId = globalThis.requestAnimationFrame(tick);
  };

  const scrollBodyToBottom = (immediate = false) => {
    const tracker = scrollTrackerRef.current;
    if (!tracker.stickToBottom) {
      tracker.pendingFollow = false;
      stopScrollGlide(tracker);
      return;
    }
    if (tracker.userDragging || tracker.userMomentum || tracker.awaitingMomentum) {
      tracker.pendingFollow = true;
      stopScrollGlide(tracker);
      return;
    }
    const node = scrollRef.current;
    if (node === null) return;
    tracker.pendingFollow = false;
    tracker.overscrollReturnFloorY = null;
    if (tracker.lastScrollY !== null) {
      const clampedLastY =
        tracker.lastMaxReachableY !== null
          ? Math.min(tracker.lastScrollY, tracker.lastMaxReachableY)
          : tracker.lastScrollY;
      tracker.stickyAnchorY =
        tracker.stickyAnchorY === null
          ? clampedLastY
          : Math.max(tracker.stickyAnchorY, clampedLastY);
    }

    const effectiveViewportH =
      tracker.viewportHeight > 0 && expandedMaxHeightRef.current > 0
        ? Math.max(
            tracker.viewportHeight,
            Math.min(tracker.contentHeight, expandedMaxHeightRef.current),
          )
        : tracker.viewportHeight;

    const canSmooth =
      !immediate &&
      !tracker.initialOpenSnapPending &&
      typeof globalThis.requestAnimationFrame === "function" &&
      typeof globalThis.cancelAnimationFrame === "function" &&
      typeof node.scrollTo === "function" &&
      effectiveViewportH > 0 &&
      tracker.contentHeight > effectiveViewportH &&
      everStreamedWhileOpenRef.current &&
      isAppActiveNow() &&
      isAgentTabVisibleNow(agentId);

    if (canSmooth) {
      const nextTargetY = Math.max(0, tracker.contentHeight - effectiveViewportH);
      const currentY =
        tracker.glideY ??
        Math.max(tracker.lastScrollY ?? 0, tracker.lastProgrammaticY ?? 0);
      const deltaY = nextTargetY - currentY;
      if (deltaY > 0.5 && deltaY <= EXPANDED_SCROLL_GLIDE_MAX_DELTA_PT) {
        startSmoothScrollGlide(tracker, nextTargetY);
        return;
      }
      if (deltaY <= 0.5) {
        if (tracker.glideY !== null && tracker.glideY > nextTargetY + 0.5) {
          const clampedY = roundExpandedPhysicalPx(nextTargetY);
          stopScrollGlide(tracker);
          tracker.lastProgrammaticY = clampedY;
          node.scrollTo({ y: clampedY, animated: false });
        } else {
          stopScrollGlide(tracker);
        }
        return;
      }
    }

    stopScrollGlide(tracker);
    tracker.lastProgrammaticY = null;
    if (typeof node.scrollToEnd === "function") {
      node.scrollToEnd({ animated: false });
    }
  };

  const flushPendingFollow = () => {
    const tracker = scrollTrackerRef.current;
    if (
      !tracker.userDragging &&
      !tracker.userMomentum &&
      !tracker.awaitingMomentum &&
      tracker.pendingFollow &&
      tracker.stickToBottom
    ) {
      tracker.pendingFollow = false;
      scrollBodyToBottom(false);
    }
  };

  // Opening an expanded thought starts at the latest (bottom) content; live
  // follow during streaming is driven by `onContentSizeChange`/`onLayout` so we
  // do not fire duplicate pre-layout `scrollToEnd` calls per chunk. Only reset
  // on expand/collapse or a genuine row switch (never on a merge-timestamp shift).
  useEffect(() => {
    const openChanged = prevOpenRef.current !== open;
    const keySwitched = prevScrollKeyRef.current !== durationKey && !continuedKeyShiftRef.current;
    prevOpenRef.current = open;
    prevScrollKeyRef.current = durationKey;

    if (openChanged || keySwitched) {
      clearEndDragTimer(scrollTrackerRef.current);
      stopScrollGlide(scrollTrackerRef.current);
      scrollTrackerRef.current = createBodyScrollTracker();
      everStreamedWhileOpenRef.current = open && activeStreamNowRef.current;
      if (open) {
        scrollBodyToBottom(true);
      }
    }
  }, [open, durationKey]);

  useEffect(
    () => () => {
      clearEndDragTimer(scrollTrackerRef.current);
      stopScrollGlide(scrollTrackerRef.current);
    },
    [],
  );

  const handleScrollLayout = (event?: { nativeEvent?: { layout?: { height?: number } } }) => {
    const tracker = scrollTrackerRef.current;
    const nextViewportH = event?.nativeEvent?.layout?.height;
    if (typeof nextViewportH === "number" && Number.isFinite(nextViewportH) && nextViewportH > 0) {
      tracker.viewportHeight = nextViewportH;
    }
    const wasInitialSnap = tracker.initialOpenSnapPending;
    if (tracker.viewportHeight > 0 && tracker.contentHeight > 0) {
      tracker.initialOpenSnapPending = false;
    }
    scrollBodyToBottom(wasInitialSnap);
  };

  const handleContentSizeChange = (_contentWidth?: number, nextContentH?: number) => {
    const tracker = scrollTrackerRef.current;
    if (typeof nextContentH === "number" && Number.isFinite(nextContentH) && nextContentH > 0) {
      tracker.contentHeight = nextContentH;
    }
    const wasInitialSnap = tracker.initialOpenSnapPending;
    if (tracker.viewportHeight > 0 && tracker.contentHeight > 0) {
      tracker.initialOpenSnapPending = false;
    }
    scrollBodyToBottom(wasInitialSnap);
  };

  const handleScrollBeginDrag = () => {
    const tracker = scrollTrackerRef.current;
    clearEndDragTimer(tracker);
    stopScrollGlide(tracker);
    tracker.lastProgrammaticY = null;
    tracker.awaitingMomentum = false;
    tracker.userDragging = true;
    tracker.userMomentum = false;
  };

  const handleScrollEndDrag = (event?: {
    nativeEvent?: {
      velocity?: { y?: number };
      contentOffset?: { y?: number };
      targetContentOffset?: { y?: number };
    };
  }) => {
    const tracker = scrollTrackerRef.current;
    tracker.userDragging = false;
    clearEndDragTimer(tracker);
    if (tracker.userMomentum) {
      tracker.awaitingMomentum = false;
      return;
    }

    const velocityY = event?.nativeEvent?.velocity?.y;
    const hasVelocity = typeof velocityY === "number" && Number.isFinite(velocityY);
    const offsetY = event?.nativeEvent?.contentOffset?.y;
    const targetY = event?.nativeEvent?.targetContentOffset?.y;
    const hasTargetOffset =
      typeof offsetY === "number" &&
      Number.isFinite(offsetY) &&
      typeof targetY === "number" &&
      Number.isFinite(targetY);
    const expectsMomentum =
      (hasVelocity && Math.abs(velocityY) > 0.01) ||
      (hasTargetOffset && Math.abs(targetY - offsetY) > 1);
    const confirmedStationary =
      hasVelocity &&
      Math.abs(velocityY) <= 0.01 &&
      (!hasTargetOffset || Math.abs(targetY - offsetY) <= 1);

    if (confirmedStationary) {
      tracker.awaitingMomentum = false;
      flushPendingFollow();
      return;
    }

    tracker.awaitingMomentum = true;
    const delayMs = expectsMomentum ? 120 : 0;
    tracker.endDragTimer = setTimeout(() => {
      tracker.endDragTimer = null;
      if (scrollTrackerRef.current !== tracker) return;
      tracker.awaitingMomentum = false;
      flushPendingFollow();
    }, delayMs);
  };

  const handleMomentumScrollBegin = () => {
    const tracker = scrollTrackerRef.current;
    clearEndDragTimer(tracker);
    stopScrollGlide(tracker);
    tracker.lastProgrammaticY = null;
    tracker.awaitingMomentum = false;
    tracker.userMomentum = true;
  };

  const handleMomentumScrollEnd = () => {
    const tracker = scrollTrackerRef.current;
    if (!tracker.userMomentum && !tracker.awaitingMomentum) {
      return;
    }
    clearEndDragTimer(tracker);
    tracker.awaitingMomentum = false;
    tracker.userMomentum = false;
    tracker.overscrollReturnFloorY = null;
    flushPendingFollow();
  };

  const handleBodyScroll = (event: {
    nativeEvent?: {
      contentOffset?: { y?: number };
      layoutMeasurement?: { height?: number };
      contentSize?: { height?: number };
    };
  }) => {
    const native = event?.nativeEvent;
    const y = native?.contentOffset?.y;
    const viewportH = native?.layoutMeasurement?.height;
    const contentH = native?.contentSize?.height;
    if (
      typeof y !== "number" ||
      !Number.isFinite(y) ||
      typeof viewportH !== "number" ||
      !Number.isFinite(viewportH) ||
      typeof contentH !== "number" ||
      !Number.isFinite(contentH)
    ) {
      return;
    }

    const tracker = scrollTrackerRef.current;
    if (viewportH > 0) tracker.viewportHeight = viewportH;
    if (contentH > 0) tracker.contentHeight = contentH;
    const distanceFromBottom = contentH - (y + viewportH);
    const atBottom = distanceFromBottom <= STICK_TO_BOTTOM_THRESHOLD;
    const maxReachableY = Math.max(0, contentH - viewportH);
    if (tracker.stickyAnchorY !== null && tracker.stickyAnchorY > maxReachableY) {
      tracker.stickyAnchorY = maxReachableY;
    }
    if (tracker.lastProgrammaticY !== null) {
      if (y < tracker.lastProgrammaticY - 1) {
        tracker.lastProgrammaticY = null;
      } else if (tracker.lastProgrammaticY > maxReachableY) {
        tracker.lastProgrammaticY = maxReachableY;
      }
    }
    const overscrolledBottomNow = y > maxReachableY + 1;
    if (overscrolledBottomNow) {
      tracker.overscrollReturnFloorY =
        tracker.overscrollReturnFloorY === null
          ? maxReachableY
          : Math.min(tracker.overscrollReturnFloorY, maxReachableY);
    }
    const activeOverscrollFloor = tracker.overscrollReturnFloorY;
    const movedDown = tracker.lastScrollY !== null && y > tracker.lastScrollY;
    const movedUp = tracker.lastScrollY !== null && y < tracker.lastScrollY;
    const inOverscrollBounce =
      activeOverscrollFloor !== null && !movedDown && y >= activeOverscrollFloor - 1;
    const effectiveY =
      overscrolledBottomNow || inOverscrollBounce
        ? Math.min(y, maxReachableY, activeOverscrollFloor ?? maxReachableY)
        : Math.min(y, maxReachableY);
    // Never classify duplicate identical-y `onScroll` events (which iOS RN 0.86
    // `_handleFinishedScrolling` emits after every non-animated `scrollTo`) as
    // upward user scrolling against a stale `stickyAnchorY`.
    const scrolledUp = inOverscrollBounce
      ? false
      : tracker.lastScrollY !== null &&
        (y < tracker.lastScrollY - 1 ||
          (movedUp && tracker.stickyAnchorY !== null && y < tracker.stickyAnchorY - 1));

    // On iOS/Android, genuine user scrolling always passes through drag/momentum
    // lifecycle hooks; gating detachment prevents passive layout/clamp dips
    // during 60Hz glide from permanently disabling auto-follow.
    const isNativeTouchPlatform = Platform?.OS === "ios" || Platform?.OS === "android";
    const userScrollGestureActive =
      tracker.userDragging || tracker.userMomentum || tracker.awaitingMomentum;
    const canDetachFromScroll = !isNativeTouchPlatform || userScrollGestureActive;

    if (scrolledUp && distanceFromBottom > 1 && canDetachFromScroll) {
      // Any explicit upward movement off the bottom edge — including repeated
      // small (-1px) wheel ticks on Web — disengages auto-follow immediately,
      // while iOS overscroll bounce back to `distanceFromBottom <= 1` stays sticky.
      stopScrollGlide(tracker);
      tracker.lastProgrammaticY = null;
      tracker.stickToBottom = false;
      tracker.pendingFollow = false;
      tracker.stickyAnchorY = null;
      tracker.overscrollReturnFloorY = null;
    } else if (atBottom && (tracker.stickToBottom || movedDown || distanceFromBottom <= 1)) {
      if (!tracker.stickToBottom) {
        tracker.stickyAnchorY = effectiveY;
      } else {
        tracker.stickyAnchorY =
          tracker.stickyAnchorY === null
            ? effectiveY
            : Math.max(tracker.stickyAnchorY, effectiveY);
      }
      tracker.stickToBottom = true;
    } else if (tracker.stickToBottom) {
      tracker.stickyAnchorY =
        tracker.stickyAnchorY === null
          ? effectiveY
          : Math.max(tracker.stickyAnchorY, effectiveY);
      if (tracker.userDragging || tracker.userMomentum || tracker.awaitingMomentum) {
        tracker.pendingFollow = true;
      }
    }

    if (
      !overscrolledBottomNow &&
      tracker.overscrollReturnFloorY !== null &&
      (y <= tracker.overscrollReturnFloorY + 1 || movedDown || scrolledUp)
    ) {
      tracker.overscrollReturnFloorY = null;
    }

    tracker.lastScrollY = y;
    tracker.lastMaxReachableY = maxReachableY;
  };
  // Subscribe via `useLocaleText()` so host-relayed or settings-driven locale
  // changes re-render the label and screen-reader strings live.
  const copy = useLocaleText();
  const isStreamingThinking = phase === "streaming" || growing;
  // Dismiss any settled background-command footer as soon as the model wakes up
  // and begins streaming reasoning, rather than waiting for final body text.
  useEffect(() => {
    if (isStreamingThinking && typeof agentId === "string" && agentId !== "") {
      notifyAntigravityReplyActivity(agentId);
    }
  }, [isStreamingThinking, agentId, rowKey]);
  const isZhLocale = currentLocale() === "zh-CN";
  const translationWatchEnabled =
    isZhLocale && (phase === "streaming" || growing || !isAppActiveNow() || !isAgentTabVisibleNow(agentId));
  const translationFgActive = useAppActive(translationWatchEnabled);
  const translationTabVisible = useAgentTabVisible(
    agentId,
    translationWatchEnabled && translationFgActive,
  );
  const translationAppActive = translationFgActive && translationTabVisible;
  const settledPreview = useMemo(() => reasoningPreview(text, false), [text]);
  const isSingleLineThought = text.trim() === settledPreview.trim();
  const effectivePhase: "streaming" | "complete" = growing ? "streaming" : phase;
  const wasStreamingTranslateRef = useRef<boolean>(phase === "streaming" || effectivePhase === "streaming");
  const prevTranslateKeyRef = useRef<string | undefined>(durationKey);
  const translateRowEpochRef = useRef<number>(0);
  if (prevTranslateKeyRef.current !== durationKey) {
    if (!continuedKeyShift) {
      wasStreamingTranslateRef.current = phase === "streaming" || effectivePhase === "streaming";
      translateRowEpochRef.current += 1;
    }
    prevTranslateKeyRef.current = durationKey;
  }
  if (phase === "streaming" || effectivePhase === "streaming") {
    wasStreamingTranslateRef.current = true;
  }
  const translateRowEpoch = translateRowEpochRef.current;
  const translateRowKey = durationKey !== undefined ? `${translateRowEpoch}` : undefined;
  // Decided once per row, so a row cannot age out while its translation is in
  // flight. A row with no timestamp counts as old. The difference is absolute:
  // small daemon/client clock skew stays recent, a wildly wrong stamp does not.
  const recentRowRef = useRef<{ epoch: number; recent: boolean } | null>(null);
  if (recentRowRef.current?.epoch !== translateRowEpoch) {
    recentRowRef.current = {
      epoch: translateRowEpoch,
      recent: rowAt !== 0 && Math.abs(Date.now() - rowAt) < RECENT_THOUGHT_WINDOW_MS,
    };
  }
  const recentRow = recentRowRef.current.recent;
  // Detect a fresh single-shot completed thought arriving during an active turn
  // (e.g. Claude, where Paseo holds thinking deltas until the completed block):
  // let it fade and ink-bloom smoothly like a live tool row instead of popping in.
  // Remounted rows (already committed once) never re-enter the blank hold.
  const burstSeenKey =
    typeof agentId === "string" && agentId !== "" && rowAt !== 0
      ? `${durationKey ?? `${agentId}\0${rowAt}`}\0${text.slice(0, 64)}`
      : undefined;
  const liveBurstRef = useRef<{ epoch: number; live: boolean } | null>(null);
  if (liveBurstRef.current?.epoch !== translateRowEpoch) {
    const alreadyMounted =
      (burstSeenKey !== undefined && seenBurstKeys.has(burstSeenKey)) ||
      (typeof agentId === "string" &&
        agentId !== "" &&
        typeof hasRowAnimated === "function" &&
        hasRowAnimated(agentId, rowAt, rowKey));
    const live =
      !alreadyMounted &&
      phase === "complete" &&
      !growing &&
      !wasStreamingTranslateRef.current &&
      typeof agentId === "string" &&
      agentId !== "" &&
      rowAt !== 0 &&
      Math.abs(Date.now() - rowAt) <= LIVE_BURST_FRESH_MS &&
      ((typeof getAgentRunningState === "function" && getAgentRunningState(agentId) === true) ||
        (typeof hasRecentLiveActivity === "function" && hasRecentLiveActivity(agentId)));
    liveBurstRef.current = { epoch: translateRowEpoch, live };
  }
  useEffect(() => {
    if (burstSeenKey !== undefined) {
      rememberSeenBurstKey(burstSeenKey);
    }
  }, [burstSeenKey]);
  const liveBurstArrival = liveBurstRef.current.live && !wasStreamingTranslateRef.current;
  // Live/just-streamed, expanded and short recent thoughts translate upstream
  // immediately. Older collapsed thoughts are strictly cache-only (zero upstream
  // model requests across full text, preview, hover, and press-in); upstream
  // translation starts only when the user actually expands the row.
  const allowUpstreamFull =
    isZhLocale &&
    (effectivePhase === "streaming" ||
      open ||
      wasStreamingTranslateRef.current ||
      (recentRow && text.length <= RECENT_FULL_TRANSLATE_MAX_CHARS));
  const cacheOnlyFull = isZhLocale && !allowUpstreamFull && effectivePhase === "complete";
  const {
    translated: liveTranslatedFull,
    marqueeTranslated,
    latestTranslatedLine,
    pending: translationPending,
    failedCount = 0,
    retryFailed,
    cacheLookupSettled = true,
    translating: liveTranslating = false,
    hasPendingTail: liveHasPendingTail = false,
  } = useStreamingTranslatedThinking(
    text,
    effectivePhase,
    allowUpstreamFull || cacheOnlyFull,
    translateRowKey,
    translationAppActive,
    {
      cacheOnly: cacheOnlyFull,
      pendingFallbackMs:
        recentRow && !wasStreamingTranslateRef.current ? RECENT_PENDING_FALLBACK_MS : undefined,
    },
  );
  const [burstHoldTimedOutEpoch, setBurstHoldTimedOutEpoch] = useState(-1);
  const previewReady =
    isZhLocale &&
    !allowUpstreamFull &&
    liveTranslatedFull === "" &&
    (!cacheOnlyFull || cacheLookupSettled) &&
    isPreviewReadyForTranslation(text, settledPreview, effectivePhase);
  const fallbackTranslatedPreview = useTranslatedThinking(
    settledPreview,
    previewReady,
    translationAppActive,
    {
      cacheOnly: cacheOnlyFull && !recentRow,
      onUnavailable: () => setBurstHoldTimedOutEpoch(translateRowEpoch),
    },
  );
  const translatedPreview = useMemo(
    () =>
      liveTranslatedFull !== ""
        ? reasoningPreview(liveTranslatedFull, false)
        : fallbackTranslatedPreview,
    [liveTranslatedFull, fallbackTranslatedPreview],
  );
  const effectiveFullTranslation =
    liveTranslatedFull !== ""
      ? liveTranslatedFull
      : isSingleLineThought
        ? fallbackTranslatedPreview
        : "";
  const [showOriginal, setShowOriginal] = useState(false);
  useEffect(() => {
    setShowOriginal(false);
  }, [translateRowEpoch]);
  // For a live single-shot English thought arriving mid-turn, briefly keep the
  // collapsed summary blank while the translation is in flight (showing only
  // the softly faded icon + "思考" label, never "正在加载译文…"), then ink-bloom
  // the Chinese summary as soon as it lands (or release at once on failure / 2.2s timeout).
  const burstTranslationActive = allowUpstreamFull
    ? translationPending
    : !cacheLookupSettled || previewReady;
  const holdingBurstSummary =
    liveBurstArrival &&
    isZhLocale &&
    !open &&
    !showOriginal &&
    !growing &&
    translatedPreview === "" &&
    burstTranslationActive &&
    burstHoldTimedOutEpoch !== translateRowEpoch &&
    typeof hasThinkingTranslator === "function" &&
    hasThinkingTranslator() &&
    needsChineseTranslation(settledPreview);
  useEffect(() => {
    if (!holdingBurstSummary || !translationAppActive) return;
    const timer = setTimeout(() => setBurstHoldTimedOutEpoch(translateRowEpoch), LIVE_BURST_HOLD_MS);
    return () => clearTimeout(timer);
  }, [holdingBurstSummary, translationAppActive, translateRowEpoch]);
  const pendingPlaceholder =
    translationPending && !showOriginal
      ? effectivePhase === "streaming"
        ? "推理中…"
        : "正在加载译文…"
      : "";
  const usingTranslatedBody = effectiveFullTranslation !== "" && !showOriginal;
  const showTrailingEllipsis =
    usingTranslatedBody &&
    liveTranslatedFull !== "" &&
    liveHasPendingTail;
  const cleanTranslatedBody = (
    showTrailingEllipsis && effectiveFullTranslation.endsWith("…")
      ? effectiveFullTranslation.slice(0, -1)
      : effectiveFullTranslation
  ).replace(/(?:\r?\n)+$/, "");
  const displayText = usingTranslatedBody
    ? cleanTranslatedBody
    : pendingPlaceholder !== ""
      ? fallbackTranslatedPreview !== ""
        ? `${fallbackTranslatedPreview}\n\n…`
        : pendingPlaceholder
      : text;
  const isBodyPlaceholder =
    !usingTranslatedBody && pendingPlaceholder !== "" && fallbackTranslatedPreview === "";
  const isBodyPreview =
    !usingTranslatedBody && pendingPlaceholder !== "" && fallbackTranslatedPreview !== "";
  const bodyContentKind: ExpandedBodyContentKind = isBodyPlaceholder
    ? "placeholder"
    : isBodyPreview
      ? "preview"
      : usingTranslatedBody
        ? "translated"
        : "raw";
  const translationActive = !showOriginal && (translationPending || liveTranslating);
  activeStreamNowRef.current = growing || translationActive;
  if (open && activeStreamNowRef.current) {
    everStreamedWhileOpenRef.current = true;
  }

  // While streaming the collapsed line is a **tail window** advancing character
  // by character to the left — identical for both DSH native streams and
  // Antigravity translated Chinese streams. Keyed on `growing` (not the host's
  // flickering `phase`) on real devices so brief chunk-settle `complete` frames
  // never reset the scroll cursor or skip mid-thought characters.
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";
  const isWebSmoothMarquee = Platform?.OS === "web" && hasRaf;
  const isNativeSmoothMarquee =
    typeof Platform?.OS === "string" &&
    Platform.OS !== "web" &&
    typeof Animated?.Value === "function" &&
    typeof Animated.Value.prototype?.setValue === "function" &&
    typeof Animated?.View !== "undefined";
  const hasLiveMarquee = hasRaf || isNativeSmoothMarquee;
  // Ownership flips to `false` immediately when a newer tool row, thinking row,
  // or assistant reply mounts below this row (or when the agent turns idle).
  const thinkingPulseOwner = useIsPulseOwner(agentId, growing && !open, rowAt, !open);
  const isLiveCollapsedStream =
    growing &&
    thinkingPulseOwner &&
    (hasLiveMarquee ? true : phase === "streaming") &&
    !open &&
    lineWidth > 0;
  const rowLineHeight = Math.min(ROW_LINE_HEIGHT, style.toolRowMinHeight);
  // Keep the scrolling marquee inactive until the first closed Chinese segment
  // commits (`marqueeTranslated !== ""`), preventing mid-sentence English->Chinese
  // clause inversions from pushing already-scrolled words right repeatedly.
  // Meanwhile, once live-tail Chinese (`latestTranslatedLine` / `translatedPreview`)
  // has arrived, display it statically on the collapsed line right away instead
  // of holding on the "推理中…" placeholder while the expanded body already shows Chinese.
  const suppressRawMarquee =
    !showOriginal &&
    (translationPending || (liveTranslatedFull !== "" && marqueeTranslated === ""));
  const hasCollapsedZhFallback =
    !showOriginal && (latestTranslatedLine !== "" || translatedPreview !== "");
  const collapsedPlaceholder =
    !open &&
    !showOriginal &&
    effectivePhase === "streaming" &&
    translationPending &&
    !hasCollapsedZhFallback
      ? "推理中…"
      : "";
  const lastScroll = useRef<{
    epoch: number;
    kind: "zh" | "raw";
    input: string;
    source: string;
  } | null>(null);
  const previousScroll = lastScroll.current?.epoch === translateRowEpoch ? lastScroll.current : null;
  const holdTranslation =
    !showOriginal &&
    previousScroll?.kind === "zh" &&
    (translationPending || liveTranslatedFull !== "" || marqueeTranslated !== "") &&
    marqueeTranslated.length < previousScroll.source.length &&
    previousScroll.source.startsWith(marqueeTranslated) &&
    text.startsWith(previousScroll.input);
  const scrollSourceKind = !showOriginal && (holdTranslation || marqueeTranslated !== "") ? "zh" : "raw";
  const scrollSource = holdTranslation
    ? previousScroll.source
    : scrollSourceKind === "zh"
      ? marqueeTranslated
      : suppressRawMarquee || collapsedPlaceholder !== ""
        ? ""
        : text;
  const marqueeResetKey = `${translateRowEpoch}:${scrollSourceKind}`;

  // When thinking finishes (`growing: true -> false`) while still the newest
  // row, drain any remaining tail briefly (up to 1200ms) — and stop immediately
  // the instant a newer tool row or assistant message appears (`!thinkingPulseOwner`).
  const [drainKey, setDrainKey] = useState<string | null>(null);
  const prevGrowingForDrainRef = useRef<boolean>(growing);
  const prevDrainKeyRef = useRef<string>(marqueeResetKey);
  const enteringDrain =
    prevGrowingForDrainRef.current &&
    !growing &&
    thinkingPulseOwner &&
    !open &&
    hasLiveMarquee &&
    lineWidth > 0 &&
    scrollSource !== "" &&
    prevDrainKeyRef.current === marqueeResetKey;
  prevGrowingForDrainRef.current = growing;
  prevDrainKeyRef.current = marqueeResetKey;
  const marqueeDraining =
    !growing &&
    thinkingPulseOwner &&
    !open &&
    hasLiveMarquee &&
    lineWidth > 0 &&
    scrollSource !== "" &&
    (drainKey === marqueeResetKey || enteringDrain);
  const completeMarqueeDrain = useMemo(
    () => () => setDrainKey((prev) => (prev === null ? prev : null)),
    [],
  );
  useEffect(() => {
    if (enteringDrain) {
      setDrainKey(marqueeResetKey);
    } else if ((!thinkingPulseOwner || growing || open || scrollSource === "") && drainKey !== null) {
      setDrainKey(null);
    }
  }, [enteringDrain, thinkingPulseOwner, growing, open, scrollSource, marqueeResetKey, drainKey]);
  useEffect(() => {
    if (!marqueeDraining) return;
    const safetyTimer = setTimeout(() => setDrainKey(null), 1200);
    return () => clearTimeout(safetyTimer);
  }, [marqueeDraining, marqueeResetKey]);

  const marqueeActive = (isLiveCollapsedStream || marqueeDraining) && scrollSource !== "";
  const retainPosition = previousScroll !== null && (thinkingPulseOwner || growing || open);
  const marqueeKeepAlive = marqueeActive || retainPosition;
  const retainedSource = marqueeActive ? scrollSource : retainPosition ? previousScroll.source : "";
  const retainedKey = !marqueeActive && retainPosition
    ? `${translateRowEpoch}:${previousScroll.kind}`
    : marqueeResetKey;
  useCommitLayoutEffect(() => {
    if (marqueeActive) {
      lastScroll.current = { epoch: translateRowEpoch, kind: scrollSourceKind, input: text, source: scrollSource };
    } else if (!retainPosition) {
      lastScroll.current = null;
    }
  }, [marqueeActive, retainPosition, translateRowEpoch, scrollSourceKind, text, scrollSource]);
  const useFallbackLeftScroll = !isWebSmoothMarquee && !isNativeSmoothMarquee;
  const normalized = useNormalizedMarquee(retainedSource, !growing);
  const webMarquee = useSmoothWebMarquee(
    isWebSmoothMarquee ? normalized : "",
    marqueeActive,
    marqueeKeepAlive,
    lineWidth,
    retainedKey,
    marqueeDraining,
    completeMarqueeDrain,
    agentId,
  );
  const nativeMarquee = useNativeSmoothMarquee(
    isNativeSmoothMarquee ? normalized : "",
    marqueeActive,
    marqueeKeepAlive,
    lineWidth,
    rowLineHeight,
    retainedKey,
    marqueeDraining,
    completeMarqueeDrain,
    agentId,
  );
  const pacedStream = useLeftScrollText(
    scrollSource,
    useFallbackLeftScroll ? normalized : "",
    useFallbackLeftScroll && isLiveCollapsedStream && scrollSource !== "",
    useFallbackLeftScroll && marqueeKeepAlive,
    retainedKey,
    agentId,
  );
  const showMarquee = webMarquee.active || nativeMarquee.active;
  const rawLine = useMemo(
    () => {
      if (open || (showMarquee && growing)) return "";
      return growing && phase === "streaming" && lineWidth > 0
        ? streamingTail(text, lineWidth, ROW_FONT_SIZE)
        : reasoningPreview(text, growing && phase === "streaming");
    },
    [open, showMarquee, growing, phase, lineWidth, text],
  );
  const streamingScrolledLine =
    isLiveCollapsedStream && pacedStream.text !== ""
      ? streamingTail(pacedStream.text, lineWidth, ROW_FONT_SIZE)
      : "";
  const streamingTranslatedFallback =
    growing &&
    !showOriginal &&
    latestTranslatedLine !== ""
      ? latestTranslatedLine
      : "";
  const line =
    streamingScrolledLine !== ""
      ? streamingScrolledLine
      : streamingTranslatedFallback !== ""
        ? streamingTranslatedFallback
        : translatedPreview !== "" && !showOriginal
          ? translatedPreview
          : holdingBurstSummary
            ? ""
            : collapsedPlaceholder !== ""
              ? collapsedPlaceholder
              : rawLine;
  const tailSliding =
    growing &&
    lineWidth > 0 &&
    (showMarquee ||
      pacedStream.active ||
      (phase === "streaming" && line.endsWith("…")));
  const stream = useInkStreamReveal({
    agentId,
    timestamp,
    rowKey,
    liveHint: phase === "streaming" || liveBurstArrival,
    snapOnSettle: !liveBurstArrival,
    label: copy.thinking,
    summary: !open && !tailSliding ? line : "",
    streamSummary: !open && !tailSliding,
  });
  const unrevealedLabelTail = useMemo(() => {
    if (!Number.isFinite(stream.labelProgress)) return "";
    const labelChars = Array.from(copy.thinking);
    const shownCount = Math.min(labelChars.length, Math.max(0, Math.ceil(stream.labelProgress)));
    return shownCount < labelChars.length ? labelChars.slice(shownCount).join("") : "";
  }, [copy.thinking, stream.labelProgress]);

  const mutedColor = theme.colors.foregroundMuted;
  const railBorderColor = theme.colors.border ?? mutedColor;
  const { rowMarginY, toolRowPaddingY, toolRowGap, toolRowMinHeight } = style;
  const styles = useMemo(() => {
    return {
      // DSH renders a thought and a tool call through the same DisclosureRow, so
      // the two rows must not disagree about their rhythm: same 24px line, same
      // head gap, no vertical padding of their own (overridable via settings).
      root: {
        gap: ROW_GAP,
        marginVertical: rowMarginY,
        paddingVertical: toolRowPaddingY,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: toolRowGap,
        minHeight: toolRowMinHeight,
      },
      main: {
        position: "relative" as const,
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
      },
      textRow: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: toolRowGap,
      },
      label: {
        flexShrink: 0,
        color: mutedColor,
        fontSize: ROW_FONT_SIZE,
        lineHeight: rowLineHeight,
        opacity: growing ? 0.9 : 0.6,
      },
      line: {
        flex: 1,
        minWidth: 0,
        color: mutedColor,
        fontSize: ROW_FONT_SIZE,
        lineHeight: rowLineHeight,
        opacity: growing || marqueeDraining ? 0.95 : 0.7,
      },
      durationBox: {
        flexShrink: 0,
      },
      duration: {
        color: mutedColor,
        fontSize: ROW_FONT_SIZE - 1,
        lineHeight: rowLineHeight,
        opacity: growing ? 0.85 : 0.55,
        fontVariant: ["tabular-nums" as const],
      },
      fullScroll: {
        marginLeft: BODY_INDENT,
        paddingLeft: FRAMELESS_PADDING_LEFT,
        borderLeftWidth: FRAMELESS_BORDER_WIDTH,
        borderLeftColor: railBorderColor,
        maxHeight: expandedMaxHeight,
      },
      full: {
        color: mutedColor,
        fontSize: layout.compact ? 13 : 14,
        lineHeight: layout.compact ? 19 : 21,
        opacity: 0.8,
      },
      modeBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 0,
      },
      modeButton: {
        flexShrink: 0,
        paddingHorizontal: 4,
        paddingVertical: 1,
        borderRadius: 4,
      },
      retryText: {
        color: theme.colors.foreground,
        fontSize: ROW_FONT_SIZE - 1,
        lineHeight: rowLineHeight,
        fontWeight: "600" as const,
        opacity: 0.9,
      },
    };
  }, [
    mutedColor,
    railBorderColor,
    theme.colors.foreground,
    layout.compact,
    growing,
    marqueeDraining,
    rowLineHeight,
    rowMarginY,
    toolRowPaddingY,
    toolRowGap,
    toolRowMinHeight,
    expandedMaxHeight,
  ]);

  const thinkingIconStatus = resolveThinkingIconStatus(growing);
  const thinkingStatusLabel =
    thinkingIconStatus === "idle" ? "" : copy.rowStatus[thinkingIconStatus];

  // Mount shimmer sweep overlay only while collapsed, owning the live pulse,
  // and foreground-visible (zero highlight slice allocation while backgrounded,
  // hidden in a retained tab, expanded, or settled).
  const shimmerWatch = !open && thinkingPulseOwner;
  const shimmerFgActive = useAppActive(shimmerWatch);
  const shimmerTabVisible = useAgentTabVisible(agentId, shimmerWatch && shimmerFgActive);
  const shimmerAppActive = shimmerFgActive && shimmerTabVisible;
  const shimmerActive = shimmerWatch && shimmerAppActive;
  const iconAnimActive = useAgentTabVisible(agentId, thinkingIconStatus === "running");

  const marqueeHighlightLineStyle = useMemo(
    () => [styles.line, { color: theme.colors.foreground }],
    [styles.line, theme.colors.foreground],
  );
  const baseChunks = useNativeMarqueeChunks(nativeMarquee, styles.line, true, true);
  const highlightChunks = useNativeMarqueeChunks(
    nativeMarquee,
    marqueeHighlightLineStyle,
    true,
    shimmerActive,
  );
  // While the marquee is active, `renderThinkingShimmerMain` never renders the
  // fallback `line` text; keeping it constant avoids busting `shimmerMainNode`
  // and re-reconciling SweepNative's highlight slices on every incoming token.
  const shimmerFallbackLine = showMarquee ? "" : line;

  // Memoize the shimmer + marquee main slot so 10Hz thinking-duration ticks
  // and off-window marquee token arrivals only update affected leaves instead
  // of reconciling TextShimmer and SweepNative's highlight slices.
  const shimmerMainNode = useMemo(
    () =>
      renderThinkingShimmerMain({
        mainStyle: styles.main,
        textRowStyle: styles.textRow,
        label: styles.label,
        lineStyle: styles.line,
        highlightLineStyle: marqueeHighlightLineStyle,
        growing,
        open,
        shimmerActive,
        foregroundColor: theme.colors.foreground,
        foregroundMutedColor: theme.colors.foregroundMuted,
        surfaceColor: theme.colors.surface0,
        thinkingLabel: copy.thinking,
        labelProgress: stream.labelProgress,
        summaryProgress: stream.summaryProgress,
        unrevealedLabelTail,
        webMarquee,
        nativeMarquee,
        baseChunks,
        highlightChunks,
        line: shimmerFallbackLine,
        labelWidth,
        toolRowGap: style.toolRowGap,
        setLabelWidth,
      }),
    [
      styles.main,
      styles.textRow,
      styles.label,
      styles.line,
      marqueeHighlightLineStyle,
      growing,
      open,
      shimmerActive,
      theme.colors.foreground,
      theme.colors.foregroundMuted,
      theme.colors.surface0,
      copy.thinking,
      stream.labelProgress,
      stream.summaryProgress,
      unrevealedLabelTail,
      webMarquee,
      nativeMarquee,
      baseChunks,
      highlightChunks,
      shimmerFallbackLine,
      labelWidth,
      style.toolRowGap,
    ],
  );

  return (
    <RowEntrance
      agentId={agentId}
      timestamp={timestamp}
      rowKey={rowKey}
      liveHint={phase === "streaming" || growing || liveBurstArrival}
    >
      <View style={styles.root}>
        {styleSync}
        {/* The head row toggles open/closed; the expanded body sits beside it in
            its own bounded ScrollView so scrolling long thoughts never competes
            with tapping the toggle or pushes the timeline off screen. */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            thinkingStatusLabel === ""
              ? open ? copy.collapseThinking : copy.expandThinking
              : `${open ? copy.collapseThinking : copy.expandThinking} · ${thinkingStatusLabel}`
          }
          onPress={() => setManual((value) => !(value ?? false))}
          onPressIn={() => {
            if (isZhLocale && !open && !cacheOnlyFull && effectiveFullTranslation === "") {
              prefetchThinkingTranslation(text);
            }
          }}
          onHoverIn={() => {
            if (isZhLocale && !open && !cacheOnlyFull && effectiveFullTranslation === "") {
              prefetchThinkingTranslation(text);
            }
          }}
          style={styles.row}
          onLayout={(event) => {
            const w = event.nativeEvent.layout.width;
            setRowWidth((prev) => (Math.abs(prev - w) < 0.25 ? prev : w));
          }}
        >
          <RowStatusIcon
            status={resolveThinkingIconStatus(growing)}
            size={THINK_ICON_SIZE}
            colors={theme.colors}
            spinBase
            active={iconAnimActive}
            accessibilityLabel={thinkingStatusLabel || undefined}
          >
            <Image
              source={{ uri: THINK_ICON }}
              style={{ width: THINK_ICON_SIZE, height: THINK_ICON_SIZE }}
              tintColor={theme.colors.foregroundMuted}
            />
          </RowStatusIcon>
          {shimmerMainNode}
          {open &&
          isZhLocale &&
          (effectiveFullTranslation !== "" ||
            translationPending ||
            failedCount > 0 ||
            showOriginal) ? (
            <View style={styles.modeBar}>
              {failedCount > 0 && typeof retryFailed === "function" ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={(event: { stopPropagation?: () => void }) => {
                    event?.stopPropagation?.();
                    if (showOriginal) {
                      setShowOriginal(false);
                    }
                    retryFailed();
                  }}
                  style={styles.modeButton}
                >
                  <Text style={styles.retryText} numberOfLines={1}>
                    {failedCount > 1 ? `重试(${failedCount})` : "重试"}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={(event: { stopPropagation?: () => void }) => {
                  event?.stopPropagation?.();
                  setShowOriginal((prev) => !prev);
                }}
                style={styles.modeButton}
              >
                <Text style={styles.duration} numberOfLines={1}>
                  {showOriginal ? "查看译文" : "查看原文"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          <ThinkingDuration
            agentId={agentId}
            growing={growing}
            phase={phase}
            cacheKey={durationKey}
            baseKey={baseDurationKey}
            text={text}
            lastActivityAt={lastActivityAt}
            continuedKeyShift={continuedKeyShift}
            onPresence={setHasDuration}
            onWidth={(width) =>
              setDurationWidth((prev) => (Math.abs(prev - width) < 0.25 ? prev : width))
            }
            boxStyle={styles.durationBox}
            textStyle={styles.duration}
          />
        </Pressable>
        {open ? (
          // Render the raw source, not the paced reveal: a per-frame re-render of
          // a very long thought is what froze the app before. Wrapping the inner
          // content in a Pressable lets short taps collapse the scroll box while
          // scroll gestures still pan smoothly on iOS/Android/Web.
          <ScrollView
            ref={scrollRef}
            style={styles.fullScroll}
            nestedScrollEnabled
            scrollEventThrottle={16}
            onLayout={handleScrollLayout}
            onContentSizeChange={handleContentSizeChange}
            onScroll={handleBodyScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={handleScrollEndDrag}
            onMomentumScrollBegin={handleMomentumScrollBegin}
            onMomentumScrollEnd={handleMomentumScrollEnd}
            testID={SCROLL_BOX_TEST_ID}
          >
            <Pressable
              accessibilityLabel={copy.collapseThinking}
              onPress={collapseBody}
            >
              <AnimatedBodyParagraph animate durationMs={260}>
                <ExpandedThinkingBody
                  agentId={agentId}
                  text={displayText}
                  growing={growing || translationActive}
                  isPlaceholder={isBodyPlaceholder}
                  contentKind={bodyContentKind}
                  jitterBuffered={usingTranslatedBody && (growing || translationActive)}
                  trailingEllipsis={showTrailingEllipsis}
                  maxHeight={expandedMaxHeight}
                  resetKey={`${translateRowEpoch}:${showOriginal ? "orig" : "zh"}`}
                  style={styles.full}
                />
              </AnimatedBodyParagraph>
            </Pressable>
          </ScrollView>
        ) : null}
      </View>
    </RowEntrance>
  );
}

/**
 * The right-side thinking duration, isolated in its own component.
 *
 * The 100ms tick now lives here instead of in the row: only this leaf re-renders
 * while the timer runs, and the row re-renders only when the duration appears or
 * its measured width changes. The duration policy (accumulate, freeze on settle,
 * pause in background) stays in `useThinkingDuration`; this is its render face.
 */
function ThinkingDuration({
  agentId,
  growing,
  phase,
  cacheKey,
  baseKey,
  text,
  lastActivityAt,
  continuedKeyShift,
  onPresence,
  onWidth,
  boxStyle,
  textStyle,
}: {
  agentId?: string;
  growing: boolean;
  phase: "streaming" | "complete";
  cacheKey: string | undefined;
  baseKey: string | undefined;
  text: string;
  lastActivityAt: number;
  continuedKeyShift: boolean;
  onPresence: (present: boolean) => void;
  onWidth: (width: number) => void;
  boxStyle: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
}): ReactElement | null {
  const elapsedMs = useThinkingDuration(
    growing,
    phase,
    cacheKey,
    baseKey,
    text,
    lastActivityAt,
    continuedKeyShift,
    agentId,
  );
  const durationText = formatThinkingDuration(elapsedMs);
  const present = durationText !== "";
  // Report before paint (layout effect) so the row's reserved width is correct
  // in the same commit the badge first appears, like the old inline measurement.
  // Node harness stubs expose no `useLayoutEffect`; fall back to `useEffect`.
  const reportPresence = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;
  reportPresence(() => {
    onPresence(present);
  }, [onPresence, present]);
  if (!present) return null;
  return (
    <View
      style={boxStyle}
      onLayout={(event) => {
        onWidth(event.nativeEvent.layout.width);
      }}
    >
      <Text style={textStyle} numberOfLines={1} testID={THINKING_DURATION_TEST_ID}>
        {durationText}
      </Text>
    </View>
  );
}

function renderThinkingShimmerMain({
  mainStyle,
  textRowStyle,
  label,
  lineStyle,
  highlightLineStyle,
  growing: _growing,
  open,
  shimmerActive,
  foregroundColor,
  foregroundMutedColor,
  surfaceColor,
  thinkingLabel,
  labelProgress,
  summaryProgress,
  unrevealedLabelTail,
  webMarquee,
  nativeMarquee,
  baseChunks,
  highlightChunks,
  line,
  labelWidth,
  toolRowGap,
  setLabelWidth,
}: {
  mainStyle: {
    position: "relative";
    flex: number;
    minWidth: number;
    flexDirection: "row";
    alignItems: "center";
  };
  textRowStyle: {
    flex: number;
    minWidth: number;
    flexDirection: "row";
    alignItems: "center";
    gap: number;
  };
  label: StyleProp<TextStyle>;
  lineStyle: StyleProp<TextStyle>;
  highlightLineStyle: StyleProp<TextStyle>;
  growing: boolean;
  open: boolean;
  shimmerActive: boolean;
  foregroundColor: string;
  foregroundMutedColor: string;
  surfaceColor: string;
  thinkingLabel: string;
  labelProgress: number;
  summaryProgress: number;
  unrevealedLabelTail: string;
  webMarquee: SmoothMarqueeController;
  nativeMarquee: NativeMarqueeController;
  baseChunks: ReactElement[] | null;
  highlightChunks: ReactElement[] | null;
  line: string;
  labelWidth: number;
  toolRowGap: number;
  setLabelWidth: (updater: (prev: number) => number) => void;
}) {
  return (
    <View style={mainStyle}>
      <TextShimmer
        active={shimmerActive}
        contentStyle={textRowStyle}
        highlightColor={foregroundColor}
        surfaceColor={surfaceColor}
      >
        {(color, isPrimary) => {
          const primary = isPrimary ?? color === null;
          return (
            <>
              {/* DSH titles every reasoning row "思考" (its English table says
                  "Thinking") and never swaps it for a finished form; the
                  "已思考" string it ships belongs to its collapsed whole-turn
                  summary, not to this row. */}
              <Text
                style={[label, color === null ? null : { color }]}
                onLayout={
                  primary
                    ? (event) => {
                        const w = event.nativeEvent.layout.width;
                        setLabelWidth((prev) => (Math.abs(prev - w) < 0.25 ? prev : w));
                      }
                    : undefined
                }
              >
                {renderInkTrailText(
                  thinkingLabel,
                  labelProgress,
                  foregroundColor,
                  color,
                  0,
                  foregroundMutedColor,
                )}
                {unrevealedLabelTail !== "" ? (
                  <Text style={{ color: "transparent" }}>{unrevealedLabelTail}</Text>
                ) : null}
              </Text>
              {!open ? (
                webMarquee.active ? (
                  <SmoothMarqueeLine
                    controller={webMarquee}
                    style={color === null ? lineStyle : highlightLineStyle}
                  />
                ) : nativeMarquee.active ? (
                  <NativeSmoothMarqueeLine
                    controller={nativeMarquee}
                    chunks={color === null ? baseChunks : highlightChunks}
                  />
                ) : (
                  <Text
                    style={[lineStyle, color === null ? null : { color }]}
                    numberOfLines={1}
                  >
                    {renderInkTrailText(
                      line,
                      summaryProgress,
                      foregroundColor,
                      color,
                      0,
                      foregroundMutedColor,
                    )}
                  </Text>
                )
              ) : null}
            </>
          );
        }}
      </TextShimmer>
      {!open && nativeMarquee.active ? (
        <NativeMarqueeEdgeVeil
          lineWidth={nativeMarquee.lineWidth}
          clipX={nativeMarquee.clipX}
          leftFadeOpacity={nativeMarquee.leftFadeOpacity}
          rightFadeOpacity={nativeMarquee.rightFadeOpacity}
          surfaceColor={surfaceColor}
          offsetLeft={labelWidth + toolRowGap}
        />
      ) : null}
    </View>
  );
}

const NATIVE_MARQUEE_CHUNK_FLEX_STYLE: TextStyle = {
  flex: 0,
  flexGrow: 0,
  flexShrink: 0,
};

const NATIVE_MARQUEE_TAIL_PAD_STYLE: ViewStyle = {
  width: MARQUEE_RIGHT_FADE_PX,
  height: 1,
  flexShrink: 0,
};

// Minimal headless harness stubs (e.g. `harness/thinking-check.cjs`) omit `React.memo`.
const safeMemo: <P extends object>(
  component: (props: P) => ReactElement | null,
) => (props: P) => ReactElement | null =
  typeof memo === "function"
    ? (component) => memo(component) as unknown as (props: Parameters<typeof component>[0]) => ReactElement | null
    : (component) => component;

const NativeMarqueeChunk = safeMemo(function NativeMarqueeChunk({
  chunkIndex,
  text,
  style,
  measure,
  onChunkLayout,
}: {
  chunkIndex: number;
  text: string;
  style: StyleProp<TextStyle>;
  measure: boolean;
  onChunkLayout: (chunkIndex: number, width: number) => void;
}) {
  const handleLayout = useMemo(
    () =>
      measure
        ? (event: { nativeEvent: { layout: { width: number } } }) =>
            onChunkLayout(chunkIndex, event.nativeEvent.layout.width)
        : undefined,
    [measure, chunkIndex, onChunkLayout],
  );
  return (
    <Text style={style} onLayout={handleLayout}>
      {text}
    </Text>
  );
});

function useNativeMarqueeChunks(
  controller: NativeMarqueeController,
  style: StyleProp<TextStyle>,
  measure: boolean,
  enabled = true,
) {
  const chunkStyle = useMemo<StyleProp<TextStyle>>(
    () => [style, NATIVE_MARQUEE_CHUNK_FLEX_STYLE],
    [style],
  );
  const { active, mountedChunks, retiredCount, resetKey, onChunkLayout } = controller;
  return useMemo(() => {
    if (!active || !enabled) return null;
    return mountedChunks.map((chunk, localIndex) => {
      const chunkIndex = retiredCount + localIndex;
      return (
        <NativeMarqueeChunk
          key={`${resetKey}:${chunkIndex}`}
          chunkIndex={chunkIndex}
          text={chunk}
          style={chunkStyle}
          measure={measure}
          onChunkLayout={onChunkLayout}
        />
      );
    });
  }, [active, enabled, mountedChunks, retiredCount, resetKey, chunkStyle, measure, onChunkLayout]);
}

const NativeSmoothMarqueeLine = safeMemo(function NativeSmoothMarqueeLine({
  controller,
  chunks,
}: {
  controller: NativeMarqueeController;
  chunks: ReactElement[] | null;
}) {
  const outerStyle = useMemo<ViewStyle>(
    () => ({
      flex: 1,
      minWidth: 0,
      height: controller.rowLineHeight,
      overflow: "hidden",
    }),
    [controller.rowLineHeight],
  );
  const clipStyle = useMemo(
    () =>
      controller.clipX !== null
        ? {
            position: "absolute" as const,
            left: 0,
            top: 0,
            bottom: 0,
            width: controller.lineWidth,
            overflow: "hidden" as const,
            transform: [{ translateX: controller.clipX }],
          }
        : null,
    [controller.lineWidth, controller.clipX],
  );
  const innerStyle = useMemo(
    () =>
      controller.innerX
        ? {
            position: "absolute" as const,
            left: 0,
            top: 0,
            bottom: 0,
            width: controller.trackWidth,
            flexDirection: "row" as const,
            alignItems: "center" as const,
            transform: [{ translateX: controller.innerX }],
          }
        : null,
    [controller.trackWidth, controller.innerX],
  );
  const retiredSpacerStyle = useMemo<ViewStyle | null>(
    () =>
      controller.retiredWidth > 0
        ? {
            width: controller.retiredWidth,
            height: 1,
            flexShrink: 0,
          }
        : null,
    [controller.retiredWidth],
  );

  if (!clipStyle || !innerStyle) return null;
  return (
    <View style={outerStyle}>
      <Animated.View style={clipStyle}>
        <Animated.View style={innerStyle}>
          {retiredSpacerStyle !== null ? <View style={retiredSpacerStyle} /> : null}
          {chunks}
          {controller.hasTailPad ? <View style={NATIVE_MARQUEE_TAIL_PAD_STYLE} /> : null}
        </Animated.View>
      </Animated.View>
    </View>
  );
});

/**
 * GPU-driven (`useNativeDriver: true`) dual-edge Hermite `surface0` curtains
 * mounted above `TextShimmer` on iOS/Android so both base scrolling text and
 * `SweepNative`'s shimmer slices dissolve smoothly with zero cut line.
 */
const NativeMarqueeEdgeVeil = safeMemo(function NativeMarqueeEdgeVeil({
  lineWidth,
  clipX,
  leftFadeOpacity,
  rightFadeOpacity,
  surfaceColor,
  offsetLeft,
}: {
  lineWidth: number;
  clipX: MarqueeEdge;
  leftFadeOpacity: MarqueeEdge;
  rightFadeOpacity: MarqueeEdge;
  surfaceColor: string;
  offsetLeft: number;
}) {
  const leftWidth = Math.min(
    MARQUEE_LEFT_FADE_PX,
    Math.max(12, Math.floor(lineWidth * 0.28)),
  );
  const rightWidth = Math.min(
    MARQUEE_RIGHT_FADE_PX,
    Math.max(12, Math.floor(lineWidth * 0.24)),
  );

  const leftBands = useMemo(
    () =>
      NATIVE_LEFT_FADE_ALPHAS.map((alpha, idx) => {
        const tinted = withAlpha(surfaceColor, alpha);
        return (
          <View
            key={idx}
            style={
              tinted !== "transparent"
                ? { flex: 1, backgroundColor: tinted }
                : { flex: 1, backgroundColor: surfaceColor, opacity: alpha }
            }
          />
        );
      }),
    [surfaceColor],
  );

  const rightBands = useMemo(
    () =>
      NATIVE_RIGHT_FADE_ALPHAS.map((alpha, idx) => {
        const tinted = withAlpha(surfaceColor, alpha);
        return (
          <View
            key={idx}
            style={
              tinted !== "transparent"
                ? { flex: 1, backgroundColor: tinted }
                : { flex: 1, backgroundColor: surfaceColor, opacity: alpha }
            }
          />
        );
      }),
    [surfaceColor],
  );

  const containerStyle = useMemo<ViewStyle>(
    () => ({
      position: "absolute",
      top: 0,
      bottom: 0,
      left: offsetLeft,
      width: lineWidth,
      overflow: "hidden",
    }),
    [offsetLeft, lineWidth],
  );

  const leftCurtainStyle = useMemo(
    () =>
      leftFadeOpacity !== null
        ? {
            position: "absolute" as const,
            top: 0,
            bottom: 0,
            left: 0,
            width: leftWidth,
            flexDirection: "row" as const,
            opacity: leftFadeOpacity,
          }
        : null,
    [leftWidth, leftFadeOpacity],
  );

  const rightTrackStyle = useMemo(
    () =>
      clipX !== null
        ? {
            position: "absolute" as const,
            top: 0,
            bottom: 0,
            left: 0,
            width: lineWidth,
            transform: [{ translateX: clipX }],
          }
        : null,
    [lineWidth, clipX],
  );

  const rightCurtainStyle = useMemo(
    () =>
      rightFadeOpacity !== null
        ? {
            position: "absolute" as const,
            top: 0,
            bottom: 0,
            right: 0,
            width: rightWidth,
            flexDirection: "row" as const,
            opacity: rightFadeOpacity,
          }
        : null,
    [rightWidth, rightFadeOpacity],
  );

  if (!leftCurtainStyle || !rightTrackStyle || !rightCurtainStyle || lineWidth <= 0) {
    return null;
  }

  return (
    <View pointerEvents="none" aria-hidden style={containerStyle}>
      <Animated.View style={leftCurtainStyle}>{leftBands}</Animated.View>
      <Animated.View style={rightTrackStyle}>
        <Animated.View style={rightCurtainStyle}>{rightBands}</Animated.View>
      </Animated.View>
    </View>
  );
});
