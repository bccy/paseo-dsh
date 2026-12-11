/**
 * Unified, battery-friendly streaming renderer (`dsh-assistant-stream`):
 *
 * - Renders every block with Paseo's native `<Markdown>` component using
 *   incremental block splitting (`updateStreamingMarkdownBlocks`) and
 *   per-block memoization so settled prefix blocks incur zero re-renders and
 *   streaming -> complete has zero visual swap or flash.
 * - Glides container height upward via an exact critically-damped spring
 *   (`stepSmoothHeight`) so wrapped lines, new paragraphs, code blocks, and
 *   tables push the end-pinned timeline smoothly instead of stepping abruptly.
 * - Overlays a bottom-anchored dynamic soft gradient veil (~2 to ~5.5 lines,
 *   scaling with glide velocity) so EVERY block type (prose, bold, code,
 *   links, math, tables) emerges smoothly out of mist with zero pop-ins and
 *   zero per-frame CoreText span rebuilding.
 *
 * @module dsh-paseo/client/assistant-stream
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Platform, Text, View, type LayoutChangeEvent } from "react-native";
import { useAppActive } from "./app-active";
import { claimCascadeDelay } from "./row-cascade";
import {
  INK_FAST_FRAME_INTERVAL_MS,
  INK_FRAME_INTERVAL_MS,
  SMOOTH_HEIGHT_OMEGA,
  VEIL_FADE_IN_MS,
  VEIL_FADE_OUT_MS,
  VEIL_IDLE_FADE_DELAY_MS,
  VEIL_MAX_HEIGHT,
  VEIL_MIN_HEIGHT,
  VEIL_SLICE_COUNT,
  buildVeilSliceAlphas,
  sanitizeStreamingMarkdownPrefix,
  stepDynamicVeilHeight,
  stepSmoothHeight,
  updateStreamingMarkdownBlocks,
  type StreamingMarkdownBlock,
} from "./assistant-stream-blocks";
import { withAlpha } from "./tokens";

export interface AssistantStreamData {
  text: string;
  phase: "streaming" | "complete";
}

const ASSISTANT_PADDING_VERTICAL = 12;
const CONTENT_FONT_SIZE = 15;
const CONTENT_LINE_HEIGHT = Math.round(CONTENT_FONT_SIZE * 1.4);
const ASSISTANT_CASCADE_MAX_DELAY_MS = 180;
const VEIL_SLICE_ALPHAS = buildVeilSliceAlphas(VEIL_SLICE_COUNT);

const MarkdownComponent = (
  PluginUi as { Markdown?: React.ComponentType<{ children: string }> }
).Markdown;

function prefersReducedMotion(): boolean {
  try {
    const win = (globalThis as { window?: { matchMedia?: (q: string) => { matches?: boolean } | null } }).window;
    return win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === "function" ? perf.now() : Date.now();
}

interface MarkdownBlockItemProps {
  text: string;
  gapPx: number;
  fallbackColor: string;
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  text,
  gapPx,
  fallbackColor,
}: MarkdownBlockItemProps): ReactElement {
  const body =
    typeof MarkdownComponent === "function" ? (
      <MarkdownComponent>{text}</MarkdownComponent>
    ) : (
      <Text style={{ color: fallbackColor, fontSize: CONTENT_FONT_SIZE, lineHeight: CONTENT_LINE_HEIGHT }}>
        {text}
      </Text>
    );

  return <View style={gapPx > 0 ? { marginTop: gapPx } : undefined}>{body}</View>;
});

interface MarkdownBlockListProps {
  blocks: readonly StreamingMarkdownBlock[];
  paragraphGap: number;
  fallbackColor: string;
}

/**
 * Isolated from the 30/60fps height/veil loop via `React.memo`: frame ticks
 * that only animate outer height and veil transform never re-render any
 * Markdown block or trigger CoreText layout on unchanged text.
 */
const MemoizedMarkdownBlocks = memo(function MemoizedMarkdownBlocks({
  blocks,
  paragraphGap,
  fallbackColor,
}: MarkdownBlockListProps): ReactElement {
  return (
    <>
      {blocks.map((block) => (
        <MemoMarkdownBlock
          key={block.startOffset}
          text={block.text}
          gapPx={block.gapBefore === "paragraph" ? paragraphGap : 0}
          fallbackColor={fallbackColor}
        />
      ))}
    </>
  );
});

interface BottomSoftVeilProps {
  surfaceColor: string;
  veilHeight: number;
  opacity: number;
}

/**
 * Bottom-anchored dynamic soft gradient veil:
 * - Web uses a single CSS `linear-gradient`.
 * - Native uses 18 precomputed power-curve horizontal slices inside a fixed
 *   `VEIL_MAX_HEIGHT` layer scaled via GPU `translateY + scaleY` anchored to
 *   `bottom: 0`, so changing veil height (~2 to ~5.5 lines) allocates zero
 *   new styles or slice nodes.
 */
const BottomSoftVeil = memo(function BottomSoftVeil({
  surfaceColor,
  veilHeight,
  opacity,
}: BottomSoftVeilProps): ReactElement | null {
  const sliceColors = useMemo(
    () => VEIL_SLICE_ALPHAS.map((alpha) => withAlpha(surfaceColor, alpha)),
    [surfaceColor],
  );
  const webGradient = useMemo(() => {
    if (Platform?.OS !== "web") return undefined;
    const c0 = withAlpha(surfaceColor, 0);
    const c1 = withAlpha(surfaceColor, 0.22);
    const c2 = withAlpha(surfaceColor, 0.62);
    const c3 = withAlpha(surfaceColor, 0.96);
    return `linear-gradient(to bottom, ${c0} 0%, ${c1} 38%, ${c2} 72%, ${c3} 100%)`;
  }, [surfaceColor]);

  if (opacity <= 0.005 || veilHeight <= 1) return null;

  const clampedH = Math.max(8, Math.min(VEIL_MAX_HEIGHT, veilHeight));
  const scaleY = clampedH / VEIL_MAX_HEIGHT;
  // RN scales around the view center; shift down by half the shrink amount so
  // the veil's bottom edge stays flush with `bottom: 0` (zero hairline gap).
  const anchorTranslateY = (VEIL_MAX_HEIGHT * (1 - scaleY)) / 2;

  if (Platform?.OS === "web" && webGradient !== undefined) {
    return (
      <View
        pointerEvents="none"
        style={
          {
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: clampedH,
            opacity,
            backgroundImage: webGradient,
          } as unknown as Record<string, unknown>
        }
      />
    );
  }

  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        height: VEIL_MAX_HEIGHT,
        opacity,
        flexDirection: "column",
        transform: [{ translateY: anchorTranslateY }, { scaleY }],
      }}
    >
      {sliceColors.map((bg, idx) => (
        <View key={idx} style={{ flex: 1, backgroundColor: bg }} />
      ))}
    </View>
  );
});

export function StreamingAssistantMessage({
  item,
  agentId,
  timestamp,
  theme,
  layout,
}: PluginTimelineItemProps<AssistantStreamData>): ReactElement {
  const isComplete = item.data.phase === "complete";
  const fullText = useMemo(() => {
    const norm = item.data.text.replace(/\r\n?/g, "\n");
    return isComplete ? norm : sanitizeStreamingMarkdownPrefix(norm);
  }, [item.data.text, isComplete]);

  const reducedMotion = prefersReducedMotion();
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";

  const stateRef = useRef<{
    everStreamed: boolean;
    leadDelayMs: number;
    delayPending: boolean;
    isComplete: boolean;
    measuredHeight: number;
    displayHeight: number;
    heightVel: number;
    veilHeight: number;
    veilOpacity: number;
    lastGrowthAt: number;
    rafId: number | null;
    delayTimer: ReturnType<typeof setTimeout> | null;
    lastFrame: number;
    loopActive: boolean;
  } | null>(null);

  if (stateRef.current === null) {
    const isFresh = !isComplete && !reducedMotion && hasRaf;
    const rowKey = `assistant:${timestamp instanceof Date ? timestamp.getTime() : String(timestamp)}`;
    const leadDelayMs = isFresh
      ? Math.min(ASSISTANT_CASCADE_MAX_DELAY_MS, claimCascadeDelay(agentId, rowKey))
      : 0;
    stateRef.current = {
      everStreamed: !isComplete,
      leadDelayMs,
      delayPending: leadDelayMs > 0,
      isComplete,
      measuredHeight: 0,
      displayHeight: 0,
      heightVel: 0,
      veilHeight: VEIL_MIN_HEIGHT,
      veilOpacity: isFresh ? 1 : 0,
      lastGrowthAt: isFresh ? nowMs() : 0,
      rafId: null,
      delayTimer: null,
      lastFrame: 0,
      loopActive: false,
    };
  }
  const s = stateRef.current;
  s.isComplete = isComplete;
  if (!isComplete) s.everStreamed = true;

  // Incremental Markdown block parsing: reuses settled prefix block references
  // across 10Hz streaming deltas instead of re-splitting the entire message.
  const blocksCacheRef = useRef<{
    text: string;
    blocks: readonly StreamingMarkdownBlock[];
  }>({ text: "", blocks: [] });
  const fullBlocks = useMemo(() => {
    const prev = blocksCacheRef.current;
    const next = updateStreamingMarkdownBlocks(prev.text, prev.blocks, fullText);
    blocksCacheRef.current = { text: fullText, blocks: next };
    return next;
  }, [fullText]);

  const [, setFrameTick] = useState<number>(0);
  // Bumped whenever inner `onLayout` reports a new height or `isComplete` flips
  // so the loop effect is guaranteed to restart even if `onLayout` batches with
  // the frame that stopped the rAF.
  const [loopWake, setLoopWake] = useState<number>(0);

  const heightNeedsChase =
    s.everStreamed && s.measuredHeight > 0 && s.displayHeight < s.measuredHeight - 0.5;
  const veilNeedsFade = s.everStreamed && s.measuredHeight > 0 && s.veilOpacity > 0.005;
  const needsLoop = !reducedMotion && hasRaf && (heightNeedsChase || veilNeedsFade);
  const appActive = useAppActive(needsLoop);
  s.loopActive = needsLoop && appActive;

  const handleInnerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextH = event?.nativeEvent?.layout?.height;
      if (!Number.isFinite(nextH) || nextH <= 0) return;

      if (!s.everStreamed || reducedMotion || !hasRaf) {
        s.measuredHeight = nextH;
        s.displayHeight = nextH;
        s.heightVel = 0;
        s.veilOpacity = 0;
        return;
      }

      const now = nowMs();
      if (s.measuredHeight === 0) {
        s.measuredHeight = nextH;
        // Fresh short first chunk eases open from a gentle partial height;
        // reopening mid-stream (already tall) snaps to current height without replay.
        if (!s.isComplete && nextH <= 96) {
          s.displayHeight = Math.max(12, nextH * 0.35);
          s.heightVel = 0;
          s.veilHeight = Math.min(VEIL_MIN_HEIGHT, nextH * 0.6);
          s.veilOpacity = 1;
          s.lastGrowthAt = now;
          setLoopWake((v) => (v + 1) & 0x7fffffff);
        } else {
          s.displayHeight = nextH;
          s.heightVel = 0;
          s.veilOpacity = 0;
        }
        return;
      }

      if (nextH <= s.measuredHeight) {
        s.measuredHeight = nextH;
        if (s.displayHeight > nextH) {
          s.displayHeight = nextH;
          s.heightVel = 0;
          setLoopWake((v) => (v + 1) & 0x7fffffff);
        }
        return;
      }

      s.measuredHeight = nextH;
      s.lastGrowthAt = now;
      if (s.rafId === null && s.delayTimer === null) {
        setLoopWake((v) => (v + 1) & 0x7fffffff);
      }
    },
    [hasRaf, reducedMotion, s],
  );

  const cancelPending = () => {
    if (s.delayTimer !== null) {
      clearTimeout(s.delayTimer);
      s.delayTimer = null;
    }
    if (s.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(s.rafId);
      s.rafId = null;
    }
    s.lastFrame = 0;
  };

  useEffect(() => cancelPending, []);

  useEffect(() => {
    if (!needsLoop || !appActive) {
      cancelPending();
      if (!appActive && (s.displayHeight < s.measuredHeight || s.veilOpacity > 0)) {
        s.delayPending = false;
        s.displayHeight = s.measuredHeight;
        s.heightVel = 0;
        s.veilOpacity = 0;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      }
      return;
    }
    if (s.rafId !== null || s.delayTimer !== null) return;

    let lastEmitAt = 0;
    const tick = () => {
      s.rafId = null;
      if (!s.loopActive) {
        s.lastFrame = 0;
        return;
      }
      const now = nowMs();
      const gap = Math.max(0, s.measuredHeight - s.displayHeight);
      // Use 60fps during active glide (zero Markdown re-render cost per frame),
      // drop to battery-friendly 30fps while calmly fading out the veil.
      const frameIntervalMs =
        s.heightVel >= 24 || gap > 16 ? INK_FAST_FRAME_INTERVAL_MS : INK_FRAME_INTERVAL_MS;
      if (lastEmitAt !== 0 && now - lastEmitAt < frameIntervalMs) {
        s.rafId = globalThis.requestAnimationFrame(tick);
        return;
      }
      const dt = s.lastFrame === 0 ? 16 : Math.max(1, now - s.lastFrame);
      s.lastFrame = now;

      let heightDone = true;
      if (s.measuredHeight > 0 && s.displayHeight < s.measuredHeight - 0.5) {
        const hStep = stepSmoothHeight(
          s.displayHeight,
          s.heightVel,
          s.measuredHeight,
          dt,
          SMOOTH_HEIGHT_OMEGA,
        );
        s.displayHeight = hStep.height;
        s.heightVel = hStep.velocity;
        heightDone = hStep.settled;
      } else {
        s.displayHeight = s.measuredHeight;
        s.heightVel = 0;
      }

      s.veilHeight = stepDynamicVeilHeight(s.veilHeight, s.heightVel, s.displayHeight, dt);

      const keepVeilVisible =
        !heightDone || (!s.isComplete && now - s.lastGrowthAt < VEIL_IDLE_FADE_DELAY_MS);
      if (keepVeilVisible) {
        s.veilOpacity = Math.min(1, s.veilOpacity + dt / VEIL_FADE_IN_MS);
      } else {
        s.veilOpacity = Math.max(0, s.veilOpacity - dt / VEIL_FADE_OUT_MS);
      }

      const veilDone = s.veilOpacity <= 0.005;
      if (heightDone && veilDone) {
        s.veilOpacity = 0;
        s.lastFrame = 0;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
        return;
      }

      lastEmitAt = now;
      setFrameTick((v) => (v + 1) & 0x7fffffff);
      s.rafId = globalThis.requestAnimationFrame(tick);
    };

    s.lastFrame = 0;
    const waitMs = s.delayPending ? s.leadDelayMs : 0;
    if (waitMs > 0) {
      s.delayTimer = setTimeout(() => {
        s.delayTimer = null;
        s.delayPending = false;
        if (s.loopActive) s.rafId = globalThis.requestAnimationFrame(tick);
      }, waitMs);
    } else {
      s.rafId = globalThis.requestAnimationFrame(tick);
    }
  }, [needsLoop, appActive, isComplete, loopWake]);

  const colors = theme?.colors;
  const foregroundColor = colors?.foreground ?? "#e5e5e5";
  const surface0Color = colors?.surface0 ?? "#0d0d0d";
  const paragraphGap = layout?.compact ? 12 : 16;

  // Keep outer clip height pinned during active streaming/gliding so new lines,
  // code blocks, and tables never cause a 1-frame overshoot before `onLayout`.
  // Release to natural unconstrained flow once complete, chased, and veil faded.
  const keepHeightClip =
    s.everStreamed &&
    !reducedMotion &&
    hasRaf &&
    s.measuredHeight > 0 &&
    (!isComplete || heightNeedsChase || veilNeedsFade);
  const clippedHeight = keepHeightClip
    ? Math.ceil(Math.max(1, s.displayHeight) * 2) / 2
    : undefined;

  return (
    <View
      testID="assistant-message"
      style={
        clippedHeight !== undefined
          ? { position: "relative", height: clippedHeight, overflow: "hidden" }
          : undefined
      }
    >
      <View
        collapsable={false}
        style={
          clippedHeight !== undefined
            ? { position: "absolute", top: 0, left: 0, right: 0, paddingVertical: ASSISTANT_PADDING_VERTICAL }
            : { paddingVertical: ASSISTANT_PADDING_VERTICAL }
        }
        onLayout={handleInnerLayout}
      >
        <MemoizedMarkdownBlocks
          blocks={fullBlocks}
          paragraphGap={paragraphGap}
          fallbackColor={foregroundColor}
        />
      </View>
      {clippedHeight !== undefined ? (
        <BottomSoftVeil
          surfaceColor={surface0Color}
          veilHeight={s.veilHeight}
          opacity={s.veilOpacity}
        />
      ) : null}
    </View>
  );
}
