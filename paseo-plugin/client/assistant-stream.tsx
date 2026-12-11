/**
 * Battery-friendly 30fps `0 -> 1` continuous ink-bloom renderer for live
 * streaming assistant replies (`dsh-assistant-stream`), matching
 * `inline-thinking.tsx`'s calm wave feel with compact 1-line transparent
 * lookahead, zero movement flicker, and zero completion screen flash.
 *
 * @module dsh-paseo/client/assistant-stream
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Animated, Easing, PixelRatio, Platform, Text, View, type LayoutChangeEvent, type TextStyle } from "react-native";
import { useAppActive } from "./app-active";
import { claimCascadeDelay } from "./row-cascade";
import { advanceFrameBudget, type FrameBudgetState } from "./stream-reveal";
import {
  INK_BLOOM_DURATION_MS,
  INK_BLOOM_MIN_ALPHA,
  INK_FRAME_INTERVAL_MS,
  INK_WAVE_MIN_WIDTH,
  INK_WAVE_WIDTH,
  SMOOTH_HEIGHT_EPSILON_PT,
  SMOOTH_HEIGHT_VEL_EPSILON,
  applyInlineStylesToRuns,
  buildWaveInkRuns,
  commonDisplayPrefixLen,
  computeBreathingFrameIntervalMs,
  countVisibleWaveBlocks,
  dynamicLookaheadForWave,
  inkChromeAlpha,
  sanitizeStreamingMarkdownPrefix,
  stepDynamicWaveWidth,
  stepRevealPacer,
  stepSmoothHeight,
  totalBlockDisplayLength,
  updateStreamingMarkdownBlocks,
  type InkAlphaRun,
  type InkBlockKind,
  type StreamingMarkdownBlock,
  type StyledInlineSpan,
} from "./assistant-stream-blocks";
import { withAlpha } from "./tokens";

export interface AssistantStreamData {
  text: string;
  phase: "streaming" | "complete";
  /** Stable host message identifier so timestamp merges never reset an active stream. */
  messageId?: string;
}

const ASSISTANT_PADDING_VERTICAL = 12;
const CONTENT_FONT_SIZE = 15;
const CONTENT_LINE_HEIGHT = Math.round(CONTENT_FONT_SIZE * 1.4);
const CODE_FONT_SIZE = 12;
const CODE_LINE_HEIGHT = 19;
const ASSISTANT_CASCADE_MAX_DELAY_MS = 220;
const HEADING_SCALES: Record<1 | 2 | 3 | 4 | 5 | 6, number> = {
  1: 1.6,
  2: 1.4,
  3: 1.2,
  4: 1.1,
  5: 1,
  6: 1,
};
const MONO_FONT_FAMILY =
  Platform?.OS === "ios"
    ? "Menlo"
    : Platform?.OS === "web"
      ? "ui-monospace, SFMono-Regular, Menlo, monospace"
      : "monospace";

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

/** Snap clipped container height to device physical pixels (`@2x`/`@3x`/DPR-aware). */
function roundToPhysicalPixel(heightPt: number): number {
  const safe = Math.max(1, heightPt);
  if (typeof PixelRatio?.roundToNearestPixel === "function") {
    return PixelRatio.roundToNearestPixel(safe);
  }
  return Math.round(safe * 2) / 2;
}

const RGBA_ALPHA_RE = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/i;

/** Scale an existing color's alpha multiplicatively so translucent surfaces never flash opaque mid-fade. */
function scaleColorAlpha(color: string, factor: number): string {
  const clamped = Math.max(0, Math.min(1, factor));
  const match = RGBA_ALPHA_RE.exec(color.trim());
  if (match !== null) {
    const baseAlpha = Number.parseFloat(match[4]!);
    if (Number.isFinite(baseAlpha)) {
      const nextAlpha = Number(Math.max(0, Math.min(1, baseAlpha * clamped)).toFixed(3));
      return nextAlpha <= 0 ? "transparent" : `rgba(${match[1]}, ${match[2]}, ${match[3]}, ${nextAlpha})`;
    }
  }
  return withAlpha(color, clamped);
}

function renderAlphaRuns(
  runs: readonly InkAlphaRun[],
  baseColor: string,
  inlineCodeBg: string,
) {
  if (runs.length === 0) return "";
  if (runs.length === 1 && runs[0]!.alpha >= 0.995 && (!runs[0]!.style || runs[0]!.style === "plain")) {
    return runs[0]!.text;
  }
  return runs.map((run, idx) => {
    const styleKind = run.style ?? "plain";
    const isTransparent = run.alpha <= INK_BLOOM_MIN_ALPHA;
    const isFull = run.alpha >= 0.995;
    if (isFull && styleKind === "plain") return run.text;

    const styleObj: TextStyle = {};
    if (isTransparent) {
      styleObj.color = "transparent";
    } else if (!isFull) {
      const tinted = withAlpha(baseColor, run.alpha);
      if (tinted !== "transparent") styleObj.color = tinted;
      else styleObj.opacity = run.alpha;
    }
    if (styleKind === "bold") {
      styleObj.fontWeight = "600";
    } else if (styleKind === "code") {
      styleObj.fontFamily = MONO_FONT_FAMILY;
      styleObj.fontSize = Math.max(12, CONTENT_FONT_SIZE - 2);
      if (!isTransparent) {
        const bg = isFull ? inlineCodeBg : scaleColorAlpha(inlineCodeBg, run.alpha);
        if (bg !== "transparent") styleObj.backgroundColor = bg;
      }
    }
    return (
      <Text key={idx} style={styleObj}>
        {run.text}
      </Text>
    );
  });
}

function renderSettledInlineSpans(
  text: string,
  spans: readonly StyledInlineSpan[] | undefined,
  inlineCodeBg: string,
) {
  if (!spans || spans.length === 0) return text;
  return spans.map((span, idx) => {
    if (span.style === "plain") return span.text;
    if (span.style === "bold") {
      return (
        <Text key={idx} style={{ fontWeight: "600" }}>
          {span.text}
        </Text>
      );
    }
    return (
      <Text
        key={idx}
        style={{
          fontFamily: MONO_FONT_FAMILY,
          fontSize: Math.max(12, CONTENT_FONT_SIZE - 2),
          backgroundColor: inlineCodeBg,
        }}
      >
        {span.text}
      </Text>
    );
  });
}

interface InkBlockViewProps {
  kind: InkBlockKind;
  text: string;
  spans?: readonly StyledInlineSpan[];
  runs: readonly InkAlphaRun[] | null;
  selectable: boolean;
  marker: string;
  chromeAlpha: number;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  gapPx: number;
  foregroundColor: string;
  mutedColor: string;
  surface1Color: string;
  surface2Color: string;
  borderColor: string;
}

const InkBlockView = memo(function InkBlockView({
  kind,
  text,
  spans,
  runs,
  selectable,
  marker,
  chromeAlpha,
  level,
  gapPx,
  foregroundColor,
  mutedColor,
  surface1Color,
  surface2Color,
  borderColor,
}: InkBlockViewProps): ReactElement {
  const baseColor =
    kind === "heading" && level === 6
      ? mutedColor
      : kind === "blockquote"
        ? (withAlpha(foregroundColor, 0.8) !== "transparent"
            ? withAlpha(foregroundColor, 0.8)
            : foregroundColor)
        : foregroundColor;
  const gapStyle = gapPx > 0 ? { marginTop: gapPx } : null;
  const fadeStyle = chromeAlpha < 0.995 ? { opacity: chromeAlpha } : null;

  if (kind === "code") {
    return (
      <View
        style={{
          ...gapStyle,
          ...fadeStyle,
          backgroundColor: surface2Color,
          borderColor,
          borderWidth: 1,
          borderRadius: 8,
          padding: 12,
        }}
      >
        <Text
          selectable={selectable}
          style={{
            color: foregroundColor,
            fontFamily: MONO_FONT_FAMILY,
            fontSize: CODE_FONT_SIZE,
            lineHeight: CODE_LINE_HEIGHT,
          }}
        >
          {runs === null ? text : renderAlphaRuns(runs, baseColor, surface2Color)}
        </Text>
      </View>
    );
  }

  const content =
    runs === null
      ? renderSettledInlineSpans(text, spans, surface2Color)
      : renderAlphaRuns(runs, baseColor, surface2Color);

  if (kind === "blockquote") {
    return (
      <View
        style={{
          ...gapStyle,
          ...fadeStyle,
          backgroundColor: surface1Color,
          borderLeftColor: surface2Color,
          borderLeftWidth: 3,
          padding: 12,
        }}
      >
        <Text
          selectable={selectable}
          style={{ color: baseColor, fontSize: CONTENT_FONT_SIZE, lineHeight: CONTENT_LINE_HEIGHT }}
        >
          {content}
        </Text>
      </View>
    );
  }

  const textStyle: TextStyle =
    kind === "heading"
      ? {
          color: baseColor,
          fontSize: Math.round(CONTENT_FONT_SIZE * HEADING_SCALES[level]),
          lineHeight: Math.round(CONTENT_FONT_SIZE * HEADING_SCALES[level] * 1.3),
          fontWeight: "bold",
        }
      : { color: baseColor, fontSize: CONTENT_FONT_SIZE, lineHeight: CONTENT_LINE_HEIGHT };

  if (kind === "bullet" || kind === "ordered") {
    const markerColor =
      chromeAlpha >= 0.995
        ? mutedColor
        : chromeAlpha <= INK_BLOOM_MIN_ALPHA
          ? "transparent"
          : withAlpha(mutedColor, chromeAlpha);
    return (
      <View style={{ ...gapStyle, flexDirection: "row", alignItems: "flex-start", paddingLeft: 6 }}>
        <Text
          style={{
            color: markerColor,
            fontSize: CONTENT_FONT_SIZE,
            lineHeight: CONTENT_LINE_HEIGHT,
            marginRight: 7,
            minWidth: kind === "bullet" ? 10 : 18,
          }}
        >
          {marker}
        </Text>
        <Text selectable={selectable} style={[textStyle, { flex: 1 }]}>
          {content}
        </Text>
      </View>
    );
  }

  return (
    <View style={gapStyle ?? undefined}>
      <Text selectable={selectable} style={textStyle}>
        {content}
      </Text>
    </View>
  );
});

const RichMarkdownBlock = memo(function RichMarkdownBlock({
  text,
  gapPx,
  animate,
  fallbackColor,
}: {
  text: string;
  gapPx: number;
  animate: boolean;
  fallbackColor: string;
}): ReactElement {
  const mountAnimateRef = useRef<boolean>(animate);
  const runNative =
    mountAnimateRef.current &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated?.Value === "function" &&
    typeof Animated?.timing === "function";
  const opacityRef = useRef<InstanceType<typeof Animated.Value> | null>(null);
  if (runNative && opacityRef.current === null) {
    opacityRef.current = new Animated.Value(INK_BLOOM_MIN_ALPHA);
  }

  useEffect(() => {
    if (!runNative || opacityRef.current === null) return;
    const easing =
      typeof Easing?.out === "function" && Easing?.cubic ? Easing.out(Easing.cubic) : undefined;
    const anim = Animated.timing(opacityRef.current, {
      toValue: 1,
      duration: INK_BLOOM_DURATION_MS,
      useNativeDriver: true,
      ...(easing !== undefined ? { easing } : {}),
    });
    anim.start();
    return () => anim.stop();
  }, [runNative]);

  const body =
    typeof MarkdownComponent === "function" ? (
      <MarkdownComponent>{text}</MarkdownComponent>
    ) : (
      <Text style={{ color: fallbackColor, fontSize: CONTENT_FONT_SIZE, lineHeight: CONTENT_LINE_HEIGHT }}>
        {text}
      </Text>
    );

  if (runNative && opacityRef.current !== null) {
    return (
      <Animated.View style={[gapPx > 0 ? { marginTop: gapPx } : null, { opacity: opacityRef.current }]}>
        {body}
      </Animated.View>
    );
  }
  return <View style={gapPx > 0 ? { marginTop: gapPx } : undefined}>{body}</View>;
});

interface ProseBlocksContentProps {
  fullBlocks: readonly StreamingMarkdownBlock[];
  visibleCount: number;
  effectiveCursor: number;
  effectiveSettled: number;
  activeWaveWidth: number;
  activeLookahead: number;
  isComplete: boolean;
  reducedMotion: boolean;
  initialRawLen: number;
  seenRich: Set<number>;
  styleSig: string;
  foregroundColor: string;
  mutedColor: string;
  surface1Color: string;
  surface2Color: string;
  borderColor: string;
  paragraphGap: number;
}

interface SettledBlockCache {
  styleSig: string;
  elements: WeakMap<StreamingMarkdownBlock, ReactElement | null>;
  prefixCount: number;
  prefixBlocks: readonly StreamingMarkdownBlock[];
  prefixNodes: Array<ReactElement | null>;
  lastFullBlocks: readonly StreamingMarkdownBlock[];
  lastCursor: number;
  lastSettled: number;
}

/**
 * Isolated prose block list (`React.memo`).
 *
 * Always stays mounted inside the same inner `<View>` so `RichMarkdownBlock`
 * never changes parent fiber or remounts. During 60Hz vertical height glide,
 * odd height-only ticks keep prose props referentially identical so React
 * bails out of the entire prose tree in O(1) with zero CoreText work.
 */
const ProseBlocksContent = memo(function ProseBlocksContent({
  fullBlocks,
  visibleCount,
  effectiveCursor,
  effectiveSettled,
  activeWaveWidth,
  activeLookahead,
  isComplete,
  reducedMotion,
  initialRawLen,
  seenRich,
  styleSig,
  foregroundColor,
  mutedColor,
  surface1Color,
  surface2Color,
  borderColor,
  paragraphGap,
}: ProseBlocksContentProps): ReactElement {
  const settledCacheRef = useRef<SettledBlockCache | null>(null);
  if (settledCacheRef.current === null) {
    settledCacheRef.current = {
      styleSig: "",
      elements: new WeakMap(),
      prefixCount: 0,
      prefixBlocks: [],
      prefixNodes: [],
      lastFullBlocks: [],
      lastCursor: 0,
      lastSettled: 0,
    };
  }
  const cache = settledCacheRef.current;
  if (cache.styleSig !== styleSig) {
    cache.styleSig = styleSig;
    cache.elements = new WeakMap();
    cache.prefixCount = 0;
    cache.prefixBlocks = [];
    cache.prefixNodes = [];
  } else if (cache.prefixCount > 0) {
    // O(1) fast path during monotonic forward streaming on unchanged blocks:
    // already-settled leading blocks stay settled without re-scanning from 0.
    const needsPrefixRevalidate =
      fullBlocks !== cache.lastFullBlocks ||
      visibleCount < cache.prefixCount ||
      effectiveCursor < cache.lastCursor ||
      effectiveSettled < cache.lastSettled;
    if (needsPrefixRevalidate) {
      let valid = Math.min(cache.prefixCount, visibleCount);
      for (let i = 0; i < valid; i += 1) {
        const b = fullBlocks[i]!;
        if (cache.prefixBlocks[i] !== b) {
          valid = i;
          break;
        }
        if (
          b.ink !== null &&
          !(b.ink.kind === "code" && b.ink.text.length === 0) &&
          Number.isFinite(effectiveCursor) &&
          b.displayEnd > effectiveSettled &&
          effectiveCursor < b.displayEnd + activeWaveWidth
        ) {
          valid = i;
          break;
        }
      }
      if (valid !== cache.prefixCount) {
        cache.prefixCount = valid;
        cache.prefixNodes = cache.prefixNodes.slice(0, valid);
      }
    }
  }
  cache.lastFullBlocks = fullBlocks;
  cache.lastCursor = effectiveCursor;
  cache.lastSettled = effectiveSettled;

  const children: Array<ReactElement | null> =
    cache.prefixCount > 0 ? cache.prefixNodes.slice(0, cache.prefixCount) : [];
  let contiguousSettled = cache.prefixCount;

  for (let i = cache.prefixCount; i < visibleCount; i += 1) {
    const block = fullBlocks[i]!;
    const gapPx = block.gapBefore === "paragraph" ? paragraphGap : 0;
    const ink = block.ink;

    if (ink !== null) {
      if (ink.kind === "code" && ink.text.length === 0) {
        children.push(null);
        if (i === contiguousSettled) contiguousSettled += 1;
        continue;
      }
      seenRich.add(block.startOffset);
      const isSettled =
        !Number.isFinite(effectiveCursor) ||
        block.displayEnd <= effectiveSettled ||
        effectiveCursor >= block.displayEnd + activeWaveWidth;

      if (isSettled) {
        let el = cache.elements.get(block);
        if (el === undefined) {
          el = (
            <InkBlockView
              key={block.startOffset}
              kind={ink.kind}
              text={ink.text}
              spans={ink.spans}
              runs={null}
              selectable={isComplete}
              marker={ink.marker ?? ""}
              chromeAlpha={1}
              level={ink.level ?? 1}
              gapPx={gapPx}
              foregroundColor={foregroundColor}
              mutedColor={mutedColor}
              surface1Color={surface1Color}
              surface2Color={surface2Color}
              borderColor={borderColor}
            />
          );
          cache.elements.set(block, el);
        }
        children.push(el);
        if (i === contiguousSettled) contiguousSettled += 1;
        continue;
      }

      const rawRuns = buildWaveInkRuns(
        ink.text,
        block.displayStart,
        effectiveCursor,
        effectiveSettled,
        activeWaveWidth,
        activeLookahead,
      );
      const runs = applyInlineStylesToRuns(rawRuns, ink.spans);
      const chromeAlpha = inkChromeAlpha(effectiveCursor, block.displayStart, ink.kind === "code" ? 10 : 14);

      children.push(
        <InkBlockView
          key={block.startOffset}
          kind={ink.kind}
          text={ink.text}
          spans={ink.spans}
          runs={runs}
          selectable={false}
          marker={ink.marker ?? ""}
          chromeAlpha={chromeAlpha}
          level={ink.level ?? 1}
          gapPx={gapPx}
          foregroundColor={foregroundColor}
          mutedColor={mutedColor}
          surface1Color={surface1Color}
          surface2Color={surface2Color}
          borderColor={borderColor}
        />,
      );
      continue;
    }

    let el = cache.elements.get(block);
    if (el === undefined) {
      const seen = seenRich.has(block.startOffset);
      if (!seen) seenRich.add(block.startOffset);
      el = (
        <RichMarkdownBlock
          key={block.startOffset}
          text={block.text}
          gapPx={gapPx}
          animate={!reducedMotion && !seen && block.startOffset >= initialRawLen}
          fallbackColor={foregroundColor}
        />
      );
      cache.elements.set(block, el);
    }
    children.push(el);
    if (i === contiguousSettled) contiguousSettled += 1;
  }

  if (contiguousSettled > cache.prefixCount) {
    cache.prefixCount = contiguousSettled;
    cache.prefixBlocks = fullBlocks;
    cache.prefixNodes = children.slice(0, contiguousSettled);
  }

  return <>{children}</>;
});

export function StreamingAssistantMessage({
  item,
  agentId,
  timestamp,
  theme,
  layout,
}: PluginTimelineItemProps<AssistantStreamData>): ReactElement {
  const isComplete = item.data.phase === "complete";
  const streaming = !isComplete;
  const fullText = useMemo(() => {
    const norm = item.data.text.replace(/\r\n?/g, "\n");
    return isComplete ? norm : sanitizeStreamingMarkdownPrefix(norm);
  }, [item.data.text, isComplete]);

  // Incremental Markdown block parsing: reuses settled prefix block references
  // across 10Hz streaming deltas, and re-parses on `streaming -> complete` even
  // when `fullText` is unchanged so complete-state verbatim fidelity always holds.
  const blocksCacheRef = useRef<{
    text: string;
    streaming: boolean;
    blocks: readonly StreamingMarkdownBlock[];
  }>({ text: "", streaming: true, blocks: [] });
  const fullBlocks = useMemo(() => {
    const prev = blocksCacheRef.current;
    const next = updateStreamingMarkdownBlocks(prev.text, prev.blocks, fullText, streaming, prev.streaming);
    blocksCacheRef.current = { text: fullText, streaming, blocks: next };
    return next;
  }, [fullText, streaming]);

  // Unified display coordinates: every pacer/wave/settled offset lives in display
  // space so stripped inline markers (`**`/` `) never make appended text skip fade-in.
  const targetLen = totalBlockDisplayLength(fullBlocks);
  const reducedMotion = prefersReducedMotion();
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";
  // Prefer the stable `messageId` forwarded by the transformer so host timestamp
  // updates during stream merges never restart a live reveal; fall back to a
  // stable agent-scoped identity when `messageId` is absent.
  const messageId =
    typeof item.data.messageId === "string" && item.data.messageId.length > 0
      ? item.data.messageId
      : undefined;
  const rowKey = messageId !== undefined ? `assistant:${agentId}:id:${messageId}` : `assistant:${agentId}`;
  const cascadeKey =
    messageId !== undefined
      ? `assistant:${agentId}:id:${messageId}`
      : `assistant:${timestamp instanceof Date ? timestamp.getTime() : String(timestamp)}`;

  interface StreamLoopState {
    rowKey: string;
    agentId: string;
    knownMessageId: string | undefined;
    initialRawLen: number;
    leadDelayMs: number;
    delayPending: boolean;
    targetLen: number;
    prevTargetLen: number;
    prevRawText: string;
    prevBlocks: readonly StreamingMarkdownBlock[];
    richScanIdx: number;
    isComplete: boolean;
    cursorFloat: number;
    settledFloor: number;
    rate: number;
    waveWidth: number;
    rafId: number | null;
    delayTimer: ReturnType<typeof setTimeout> | null;
    lastFrame: number;
    lastInkStepMs: number;
    lastRenderedHeight: number;
    loopActive: boolean;
    seenRich: Set<number>;
    fullBlocks: readonly StreamingMarkdownBlock[];
    everStreamed: boolean;
    heightSettledAfterComplete: boolean;
    measuredHeight: number;
    displayHeight: number;
    heightVel: number;
  }

  const stopStreamState = (st: StreamLoopState) => {
    st.loopActive = false;
    if (st.delayTimer !== null) {
      clearTimeout(st.delayTimer);
      st.delayTimer = null;
    }
    if (st.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    st.lastFrame = 0;
    st.lastInkStepMs = 0;
  };

  const stateRef = useRef<StreamLoopState | null>(null);

  if (stateRef.current === null || stateRef.current.rowKey !== rowKey) {
    // Adopt an updated `rowKey` in-place ONLY when the exact same live stream
    // on the same agent acquires or loses its `messageId` with full raw-text
    // prefix continuity, and NEVER bridge two different known `messageId`s
    // through an ID-less intermediate state.
    const prevState = stateRef.current;
    const idTransitionCompatible =
      prevState !== null &&
      ((prevState.knownMessageId === undefined && messageId !== undefined) ||
        (prevState.knownMessageId !== undefined && messageId === undefined));
    const rawPrefixContinuous =
      prevState !== null &&
      prevState.prevRawText.length > 0 &&
      (fullText.startsWith(prevState.prevRawText) || prevState.prevRawText.startsWith(fullText));
    const isSameStreamAcquiringId =
      prevState !== null &&
      prevState.agentId === agentId &&
      prevState.everStreamed &&
      idTransitionCompatible &&
      rawPrefixContinuous;
    if (isSameStreamAcquiringId) {
      prevState.rowKey = rowKey;
      if (messageId !== undefined) prevState.knownMessageId = messageId;
    } else {
      if (prevState !== null) {
        stopStreamState(prevState);
      }
      const isFresh = !isComplete && !reducedMotion && hasRaf && fullText.length <= 120;
      const initialRawLen = isFresh ? 0 : fullText.length;
      const initialDisplayLen = isFresh ? 0 : targetLen;
      const leadDelayMs = isFresh
        ? Math.min(ASSISTANT_CASCADE_MAX_DELAY_MS, claimCascadeDelay(agentId, cascadeKey))
        : 0;
      stateRef.current = {
        rowKey,
        agentId,
        knownMessageId: messageId,
        initialRawLen,
        leadDelayMs,
        delayPending: leadDelayMs > 0,
        targetLen,
        prevTargetLen: targetLen,
        prevRawText: fullText,
        prevBlocks: fullBlocks,
        richScanIdx: 0,
        isComplete,
        cursorFloat: isFresh ? 0 : targetLen + INK_WAVE_WIDTH,
        settledFloor: initialDisplayLen,
        rate: 0,
        waveWidth: isFresh ? INK_WAVE_MIN_WIDTH : INK_WAVE_WIDTH,
        rafId: null,
        delayTimer: null,
        lastFrame: 0,
        lastInkStepMs: 0,
        lastRenderedHeight: 0,
        loopActive: false,
        seenRich: new Set<number>(),
        fullBlocks,
        everStreamed: !isComplete,
        heightSettledAfterComplete: isComplete,
        measuredHeight: 0,
        displayHeight: 0,
        heightVel: 0,
      };
    }
  }
  const s = stateRef.current!;
  s.isComplete = isComplete;
  s.fullBlocks = fullBlocks;
  if (!isComplete) {
    s.everStreamed = true;
    s.heightSettledAfterComplete = false;
  }

  // Pause/growth protection in unified display coordinates:
  // - On monotonic raw appends (including a trailing ink block flipping to a
  //   rich Markdown block when `[label]` completes into `[label](url)` or a
  //   table forms), NEVER roll `cursorFloat` back behind already-visible blocks.
  // - Only genuine non-append rewrites shrink `settledFloor` and `cursorFloat`
  //   to the longest common display prefix.
  if (fullBlocks !== s.prevBlocks) {
    const prev = s.prevTargetLen;
    const isRawMonotonicAppend =
      s.prevRawText.length > 0 && fullText.startsWith(s.prevRawText);
    const common = isRawMonotonicAppend ? prev : commonDisplayPrefixLen(s.prevBlocks, fullBlocks);
    s.prevBlocks = fullBlocks;
    s.prevRawText = fullText;
    s.prevTargetLen = targetLen;
    s.targetLen = targetLen;
    if (isRawMonotonicAppend) {
      if (targetLen < prev) {
        s.settledFloor = Math.min(s.settledFloor, targetLen);
        s.cursorFloat = Math.min(s.cursorFloat, targetLen + s.waveWidth);
        s.rate = 0;
      } else if (targetLen > prev && s.cursorFloat > prev) {
        s.settledFloor = Math.max(s.settledFloor, prev);
        s.cursorFloat = prev;
      }
      if (s.richScanIdx >= fullBlocks.length) {
        s.richScanIdx = Math.max(0, fullBlocks.length - 1);
      }
    } else if (targetLen < prev || common < prev) {
      s.settledFloor = Math.min(s.settledFloor, common);
      if (targetLen < prev) {
        s.cursorFloat = Math.min(s.cursorFloat, targetLen + s.waveWidth);
        s.rate = 0;
      } else if (s.cursorFloat > common) {
        s.cursorFloat = common;
      }
      s.richScanIdx = 0;
    } else if (targetLen > prev && s.cursorFloat > prev) {
      s.settledFloor = Math.max(s.settledFloor, prev);
      s.cursorFloat = prev;
    }
  } else {
    s.targetLen = targetLen;
    s.prevRawText = fullText;
  }

  const [, setFrameTick] = useState<number>(0);
  // Bumped whenever inner `onLayout` reports a taller height so the loop effect
  // ALWAYS re-checks and restarts even if `onLayout` batches with the frame that
  // just stopped the rAF (preventing a stuck clipped height after text completes).
  const [layoutWake, setLayoutWake] = useState<number>(0);
  const textNeedsLoop = targetLen > 0 && s.cursorFloat < targetLen + s.waveWidth - 0.05;
  const heightNeedsLoop =
    s.everStreamed &&
    !s.heightSettledAfterComplete &&
    s.measuredHeight > 0 &&
    (s.displayHeight < s.measuredHeight - SMOOTH_HEIGHT_EPSILON_PT ||
      Math.abs(s.heightVel) > SMOOTH_HEIGHT_VEL_EPSILON);
  if (isComplete && !textNeedsLoop && !heightNeedsLoop && s.everStreamed) {
    s.heightSettledAfterComplete = true;
  }
  const needsLoop = !reducedMotion && hasRaf && (textNeedsLoop || heightNeedsLoop);
  const appActive = useAppActive(needsLoop);
  s.loopActive = needsLoop && appActive;

  const handleInnerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextH = event?.nativeEvent?.layout?.height;
      if (!Number.isFinite(nextH) || nextH <= 0) return;
      if (
        !s.everStreamed ||
        s.heightSettledAfterComplete ||
        reducedMotion ||
        !hasRaf ||
        s.measuredHeight === 0
      ) {
        s.measuredHeight = nextH;
        s.displayHeight = nextH;
        s.heightVel = 0;
        return;
      }
      if (nextH <= s.measuredHeight) {
        s.measuredHeight = nextH;
        if (s.displayHeight > nextH) {
          s.displayHeight = nextH;
          s.heightVel = 0;
          setLayoutWake((v) => (v + 1) & 0x7fffffff);
        }
        return;
      }
      s.measuredHeight = nextH;
      // Always bump `layoutWake` when the loop is idle (or could be settling)
      // so the effect is guaranteed to restart and chase all the way to the bottom.
      if (s.rafId === null && s.delayTimer === null && s.displayHeight < nextH - SMOOTH_HEIGHT_EPSILON_PT) {
        setLayoutWake((v) => (v + 1) & 0x7fffffff);
      }
    },
    [hasRaf, reducedMotion, s],
  );

  const cancelPending = () => stopStreamState(s);

  // Bind cleanup directly to the active state instance so both unmount and
  // in-place `rowKey` swaps cleanly cancel the previous loop.
  useEffect(() => () => stopStreamState(s), [s]);

  useEffect(() => {
    if (!needsLoop || !appActive) {
      cancelPending();
      if (!appActive && (s.cursorFloat < s.targetLen + s.waveWidth || s.displayHeight < s.measuredHeight)) {
        s.delayPending = false;
        s.cursorFloat = s.targetLen + s.waveWidth;
        s.settledFloor = s.targetLen;
        s.rate = 0;
        s.displayHeight = s.measuredHeight;
        s.heightVel = 0;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      }
      return;
    }
    if (s.rafId !== null || s.delayTimer !== null) return;
    // Restore `loopActive` before starting so React StrictMode cleanup -> replay
    // (which runs without a new render) never leaves the restarted rAF dead on frame 1.
    s.loopActive = true;

    let budgetState: FrameBudgetState | null = null;
    let lastIntervalMs = 0;
    const tick = () => {
      s.rafId = null;
      if (!s.loopActive) {
        s.lastFrame = 0;
        return;
      }
      const now = nowMs();
      const heightGap =
        s.everStreamed && !s.heightSettledAfterComplete && s.measuredHeight > 0
          ? Math.max(0, s.measuredHeight - s.displayHeight)
          : 0;
      const frameIntervalMs = computeBreathingFrameIntervalMs({
        rateCps: s.rate,
        waveWidth: s.waveWidth,
        heightVelPtPerSec: s.heightVel,
        heightGapPt: heightGap,
      });
      // When breathing cadence switches cleanly between 60Hz (height glide) and
      // 30Hz (stationary horizontal ink), re-anchor at `lastActualMs` so the old
      // interval's remainder never causes a 3:2 pulldown skip while still keeping
      // `lastActualMs` to prevent sub-16ms emits on 120Hz displays.
      if (budgetState !== null && lastIntervalMs !== 0 && lastIntervalMs !== frameIntervalMs) {
        budgetState = { anchorMs: budgetState.lastActualMs, lastActualMs: budgetState.lastActualMs };
      }
      const frame = advanceFrameBudget(budgetState, now, frameIntervalMs);
      if (!frame) {
        s.rafId = globalThis.requestAnimationFrame(tick);
        return;
      }
      lastIntervalMs = frameIntervalMs;
      const dt = s.lastFrame === 0 ? Math.min(33, frameIntervalMs) : Math.max(1, now - s.lastFrame);
      s.lastFrame = now;

      const heightMoving =
        s.everStreamed &&
        !s.heightSettledAfterComplete &&
        s.measuredHeight > 0 &&
        (heightGap >= 0.8 || s.heightVel >= 10);
      const textAlreadyDone = s.targetLen <= 0 || s.cursorFloat >= s.targetLen + s.waveWidth - 0.05;
      const inkElapsed = s.lastInkStepMs === 0 ? INK_FRAME_INTERVAL_MS : now - s.lastInkStepMs;
      // Decoupled single-clock cadence: glide outer container height at exact 60Hz
      // while advancing prose ink-wave text at exact 30Hz (odd 60Hz ticks skip
      // prose work completely via `React.memo(ProseBlocksContent)`).
      const shouldStepProse =
        !textAlreadyDone &&
        (!heightMoving || s.lastInkStepMs === 0 || inkElapsed < 0 || inkElapsed >= INK_FRAME_INTERVAL_MS - 2.0);

      let textDone = textAlreadyDone;
      if (shouldStepProse) {
        const inkDt =
          s.lastInkStepMs === 0 || inkElapsed <= 0
            ? Math.min(34, frameIntervalMs)
            : Math.min(80, Math.max(1, inkElapsed));
        s.lastInkStepMs = now;

        const step = stepRevealPacer(s.cursorFloat, s.rate, s.targetLen, inkDt, s.isComplete, s.waveWidth);
        let nextCursor = step.cursorUtf16;
        // Dynamically expand/contract the ink wave (~1.2 to ~5.5 lines) with live
        // reveal rate while keeping `settledFloor` strictly monotonic so already-solid
        // glyphs never dim back down when the wave widens.
        const nextWaveWidth =
          nextCursor < s.targetLen
            ? stepDynamicWaveWidth(s.waveWidth, step.rateCps, inkDt)
            : s.waveWidth;
        s.waveWidth = nextWaveWidth;

        // Avoid stalling on already-mounted whole-block `<RichMarkdownBlock>`s
        // (tables, math, links): advance monotonic `richScanIdx` in O(1).
        const blocksNow = s.fullBlocks;
        if (blocksNow.length > 0 && nextCursor < s.targetLen) {
          let bi = Math.min(s.richScanIdx, blocksNow.length - 1);
          while (bi > 0 && blocksNow[bi]!.displayStart > s.cursorFloat) bi -= 1;
          while (bi < blocksNow.length && blocksNow[bi]!.displayEnd <= s.cursorFloat) bi += 1;
          s.richScanIdx = Math.min(bi, blocksNow.length - 1);
          const b = blocksNow[bi];
          if (b !== undefined && b.displayStart < s.cursorFloat && b.ink === null) {
            const spanLen = Math.max(1, b.displayEnd - b.displayStart);
            const richStep = (spanLen * Math.min(inkDt, 80)) / 320;
            nextCursor = Math.min(b.displayEnd, Math.max(nextCursor, s.cursorFloat + richStep));
          }
        }

        s.cursorFloat = nextCursor;
        s.rate = step.rateCps;
        s.settledFloor = Math.max(s.settledFloor, Math.min(s.targetLen, Math.floor(s.cursorFloat - s.waveWidth)));
        textDone = s.cursorFloat >= s.targetLen + s.waveWidth - 0.05;
        if (textDone) {
          s.cursorFloat = s.targetLen + s.waveWidth;
          s.settledFloor = s.targetLen;
          s.rate = 0;
        }
      }

      let heightDone = true;
      let heightVisiblyChanged = false;
      if (
        s.everStreamed &&
        !s.heightSettledAfterComplete &&
        s.measuredHeight > 0 &&
        (s.displayHeight < s.measuredHeight - SMOOTH_HEIGHT_EPSILON_PT ||
          Math.abs(s.heightVel) > SMOOTH_HEIGHT_VEL_EPSILON)
      ) {
        const hStep = stepSmoothHeight(s.displayHeight, s.heightVel, s.measuredHeight, dt);
        s.displayHeight = hStep.height;
        s.heightVel = hStep.velocity;
        heightDone = hStep.settled;
        const nextRenderedHeight = roundToPhysicalPixel(s.displayHeight);
        if (nextRenderedHeight !== s.lastRenderedHeight) {
          s.lastRenderedHeight = nextRenderedHeight;
          heightVisiblyChanged = true;
        }
      } else {
        s.displayHeight = s.measuredHeight;
        s.heightVel = 0;
      }

      if (textDone && heightDone) {
        if (s.isComplete) s.heightSettledAfterComplete = true;
        s.lastFrame = 0;
        s.lastInkStepMs = 0;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
        return;
      }
      budgetState = frame.state;
      if (shouldStepProse || heightVisiblyChanged) {
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      }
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
  }, [s, needsLoop, appActive, targetLen, layoutWake]);

  const effectiveCursor = reducedMotion || !hasRaf || !textNeedsLoop ? Number.POSITIVE_INFINITY : s.cursorFloat;
  const effectiveSettled = reducedMotion || !hasRaf || !textNeedsLoop ? targetLen : s.settledFloor;
  const activeWaveWidth = s.waveWidth;
  const activeLookahead = dynamicLookaheadForWave(activeWaveWidth);
  const visibleCount = countVisibleWaveBlocks(fullBlocks, effectiveCursor, targetLen);

  const colors = theme?.colors;
  const foregroundColor = colors?.foreground ?? "#e5e5e5";
  const mutedColor = colors?.foregroundMuted ?? foregroundColor;
  const surface1Color = colors?.surface1 ?? "rgba(128,128,128,0.10)";
  const surface2Color = colors?.surface2 ?? "rgba(128,128,128,0.16)";
  const borderColor = colors?.border ?? "rgba(128,128,128,0.25)";
  const paragraphGap = layout?.compact ? 12 : 16;
  const styleSig = `${foregroundColor}|${mutedColor}|${surface1Color}|${surface2Color}|${borderColor}|${paragraphGap}|${isComplete ? 1 : 0}`;

  // Keep the outer clip height pinned throughout active streaming once the
  // first layout is measured so new wrapped lines or blocks never cause a
  // 1-frame overshoot jump before `onLayout` reports the taller inner height.
  // Release to natural unconstrained height once streaming and chase settle.
  // Inner view uses `position: "absolute"` while clipped so Yoga measures its
  // true unconstrained height without ever clamping against the outer height.
  const keepHeightClip =
    s.everStreamed &&
    !s.heightSettledAfterComplete &&
    !reducedMotion &&
    hasRaf &&
    s.measuredHeight > 0 &&
    (!isComplete || textNeedsLoop || heightNeedsLoop);
  const clippedHeight = keepHeightClip ? roundToPhysicalPixel(s.displayHeight) : undefined;
  if (clippedHeight !== undefined) {
    s.lastRenderedHeight = clippedHeight;
  }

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
        <ProseBlocksContent
          fullBlocks={fullBlocks}
          visibleCount={visibleCount}
          effectiveCursor={effectiveCursor}
          effectiveSettled={effectiveSettled}
          activeWaveWidth={activeWaveWidth}
          activeLookahead={activeLookahead}
          isComplete={isComplete}
          reducedMotion={reducedMotion}
          initialRawLen={s.initialRawLen}
          seenRich={s.seenRich}
          styleSig={styleSig}
          foregroundColor={foregroundColor}
          mutedColor={mutedColor}
          surface1Color={surface1Color}
          surface2Color={surface2Color}
          borderColor={borderColor}
          paragraphGap={paragraphGap}
        />
      </View>
    </View>
  );
}
