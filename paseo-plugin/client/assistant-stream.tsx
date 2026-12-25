/**
 * Battery-friendly 30Hz lockstep `0 -> 1` continuous ink-bloom & velocity-limited
 * linear height glider for live streaming assistant replies (`dsh-assistant-stream`),
 * matching `inline-thinking.tsx`'s calm wave feel with compact transparent lookahead,
 * zero 3:2 pulldown jitter, zero mode-switch surges, and zero completion screen flash.
 *
 * @module dsh-paseo/client/assistant-stream
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  Animated,
  Easing,
  PixelRatio,
  Platform,
  Text,
  View,
  type LayoutChangeEvent,
  type TextLayoutEventData,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { useAppActive } from "./app-active";
import { notifyAntigravityReplyActivity } from "./antigravity/background-tasks";
import { normalizeRowTimestamp, yieldRowPulse } from "./newest";
import { claimCascadeDelay } from "./row-cascade";
import { advanceFrameBudget, type FrameBudgetState } from "./stream-reveal";
import {
  HEIGHT_120HZ_ENTER_VEL_PT_S,
  HEIGHT_120HZ_EXIT_VEL_PT_S,
  INK_BLOOM_DURATION_MS,
  INK_BLOOM_MIN_ALPHA,
  INK_CALM_FRAME_INTERVAL_MS,
  INK_FAST_FRAME_INTERVAL_MS,
  INK_FRAME_INTERVAL_MS,
  INK_WAVE_MIN_WIDTH,
  INK_WAVE_WIDTH,
  SMOOTH_HEIGHT_EPSILON_PT,
  SMOOTH_HEIGHT_VEL_EPSILON,
  applyInlineStylesToRuns,
  buildWaveInkRuns,
  commonDisplayPrefixLen,
  computeNativeLineFloorTargets,
  countVisibleWaveBlocks,
  dynamicLookaheadForWave,
  dynamicParagraphLookaheadForWave,
  inkChromeAlpha,
  quantizeNativeScrollHeight,
  recordPauseTailWave,
  resolveBlockLookaheadChars,
  retainedDisplayPrefixAfterMarkupStrip,
  sanitizeStreamingMarkdownPrefix,
  stepDynamicWaveWidth,
  stepLinearHeight,
  stepRevealPacer,
  stepTailWaves,
  totalBlockDisplayLength,
  updateStreamingMarkdownBlocks,
  type InkAlphaRun,
  type InkBlockKind,
  type StreamingMarkdownBlock,
  type StyledInlineSpan,
  type TailWave,
} from "./assistant-stream-blocks";
import { withAlpha } from "./tokens";

export interface AssistantStreamData {
  text: string;
  phase: "streaming" | "complete";
  /** Stable host message identifier so timestamp merges never reset an active stream. */
  messageId?: string;
}

/**
 * Optional layout/style overrides for embedding streaming prose inside
 * multi-segment layouts (e.g. prose + GenUI blocks) without doubled vertical
 * padding while keeping default `StreamingAssistantMessage` props 100% compatible.
 */
export interface StreamingProseStyleOverrides {
  /** Override vertical padding around prose content (default `12`). */
  paddingVertical?: number;
  /** Override top padding specifically (takes precedence over `paddingVertical`). */
  paddingTop?: number;
  /** Override bottom padding specifically (takes precedence over `paddingVertical`). */
  paddingBottom?: number;
  /** Optional style applied to the outer clipping/wrapper `<View>`. */
  containerStyle?: ViewStyle;
  /** Optional style merged into the inner prose body `<View>`. */
  bodyStyle?: ViewStyle;
  /** Optional outer `testID` (defaults to `"assistant-message"` on `StreamingAssistantMessage`). */
  testID?: string;
}

export interface StreamingProseBodyProps extends StreamingProseStyleOverrides {
  text: string;
  phase: "streaming" | "complete";
  messageId?: string;
  agentId: string;
  timestamp: Date | number | string;
  theme?: PluginTimelineItemProps<AssistantStreamData>["theme"];
  layout?: PluginTimelineItemProps<AssistantStreamData>["layout"];
}

export type StreamingAssistantMessageProps = PluginTimelineItemProps<AssistantStreamData> &
  StreamingProseStyleOverrides;

const ASSISTANT_PADDING_VERTICAL = 12;
const NATURAL_BODY_STYLE = { paddingVertical: ASSISTANT_PADDING_VERTICAL };
const CLIPPED_BODY_STYLE = {
  ...NATURAL_BODY_STYLE,
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
};
const CONTENT_FONT_SIZE = 15;
const CONTENT_LINE_HEIGHT = Math.round(CONTENT_FONT_SIZE * 1.4);
const CODE_FONT_SIZE = 12;
const CODE_LINE_HEIGHT = 19;
const ASSISTANT_CASCADE_MAX_DELAY_MS = 220;
const VISIBLE_BOTTOM_SAFETY_PX = 4;
const VISIBLE_FLOOR_ALPHA_MIN = 0.05;
const FRESH_STREAM_MAX_INITIAL_LEN = 600;
const EMPTY_TAIL_WAVES: readonly TailWave[] = [];
const BOLD_TEXT_STYLE: TextStyle = { fontWeight: "600" };
const ITALIC_TEXT_STYLE: TextStyle = { fontStyle: "italic" };
const TRANSPARENT_TEXT_STYLE: TextStyle = { color: "transparent" };
const FLEX_ONE_STYLE: TextStyle = { flex: 1 };
const INLINE_CODE_FONT_SIZE = Math.max(12, CONTENT_FONT_SIZE - 2);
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
const COLOR_ALPHA_LUT_MAX_COLORS = 16;
const colorAlphaLut = new Map<string, (string | undefined)[]>();
const scaledAlphaLut = new Map<string, (string | undefined)[]>();

function lookupColorAlpha(
  cache: Map<string, (string | undefined)[]>,
  color: string,
  alpha: number,
  compute: (base: string, clamped: number) => string,
): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const idx = Math.round(clamped * 100);
  let table = cache.get(color);
  if (table === undefined) {
    if (cache.size >= COLOR_ALPHA_LUT_MAX_COLORS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    table = new Array<string | undefined>(101);
    cache.set(color, table);
  }
  const hit = table[idx];
  if (hit !== undefined) return hit;
  const resolved = compute(color, idx / 100);
  table[idx] = resolved;
  return resolved;
}

function withAlphaCached(color: string, alpha: number): string {
  return lookupColorAlpha(colorAlphaLut, color, alpha, withAlpha);
}

/** Scale an existing color's alpha multiplicatively so translucent surfaces never flash opaque mid-fade. */
function scaleColorAlpha(color: string, factor: number): string {
  return lookupColorAlpha(scaledAlphaLut, color, factor, (base, clamped) => {
    const match = RGBA_ALPHA_RE.exec(base.trim());
    if (match !== null) {
      const baseAlpha = Number.parseFloat(match[4]!);
      if (Number.isFinite(baseAlpha)) {
        const nextAlpha = Number(Math.max(0, Math.min(1, baseAlpha * clamped)).toFixed(3));
        return nextAlpha <= 0
          ? "transparent"
          : `rgba(${match[1]}, ${match[2]}, ${match[3]}, ${nextAlpha})`;
      }
    }
    return withAlpha(base, clamped);
  });
}

function parseSpanAlpha(color: string, opacity: string): number {
  if (color === "transparent") return 0;
  if (color) {
    const match = RGBA_ALPHA_RE.exec(color.trim());
    if (match !== null) {
      const parsed = Number.parseFloat(match[4]!);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  if (opacity) {
    const parsed = Number.parseFloat(opacity);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 1;
}

/**
 * Web-only synchronous pre-paint visible-bottom measurement (0 layout thrash:
 * at most 2 `getBoundingClientRect` calls on 30Hz prose ticks). Returns the
 * inner-relative bottom Y of the lowest non-transparent glyph (`alpha >= 0.05`)
 * plus a small descent cushion, or `null` when unavailable.
 */
function measureWebVisibleBottom(
  innerNode: unknown,
): { innerHeight: number; visibleBottom: number } | null {
  if (Platform?.OS !== "web" || !innerNode || typeof innerNode !== "object") return null;
  const el = innerNode as {
    getBoundingClientRect?: () => { top: number; height: number };
    querySelectorAll?: (selector: string) => ArrayLike<{
      children?: { length?: number };
      style?: { color?: string; opacity?: string };
      textContent?: string | null;
      getBoundingClientRect?: () => { bottom: number; height: number };
    }>;
  };
  if (typeof el.getBoundingClientRect !== "function" || typeof el.querySelectorAll !== "function") {
    return null;
  }
  const innerRect = el.getBoundingClientRect();
  if (!Number.isFinite(innerRect.height) || innerRect.height <= 0) return null;
  const spans = el.querySelectorAll("span");
  const start = Math.max(0, spans.length - 64);
  for (let i = spans.length - 1; i >= start; i -= 1) {
    const sp = spans[i];
    if (!sp || (sp.children && (sp.children.length ?? 0) > 0)) continue;
    if (!sp.textContent || sp.textContent.length === 0) continue;
    const alpha = parseSpanAlpha(sp.style?.color ?? "", sp.style?.opacity ?? "");
    if (alpha < VISIBLE_FLOOR_ALPHA_MIN) continue;
    if (typeof sp.getBoundingClientRect !== "function") continue;
    const sr = sp.getBoundingClientRect();
    if (sr.height > 0 && Number.isFinite(sr.bottom)) {
      const visibleBottom = Math.min(
        innerRect.height,
        Math.ceil(sr.bottom - innerRect.top) + VISIBLE_BOTTOM_SAFETY_PX,
      );
      return { innerHeight: innerRect.height, visibleBottom };
    }
  }
  return { innerHeight: innerRect.height, visibleBottom: 0 };
}

function renderStyledRun(
  key: number,
  text: string,
  styleKind: NonNullable<InkAlphaRun["style"]>,
  alpha: number,
  baseColor: string,
  inlineCodeBg: string,
  linkColor: string,
): ReactElement | string {
  const isTransparent = alpha <= INK_BLOOM_MIN_ALPHA;
  const isFull = alpha >= 0.995;
  if (isFull && styleKind === "plain") return text;
  if (isTransparent && styleKind === "plain") {
    return (
      <Text key={key} style={TRANSPARENT_TEXT_STYLE}>
        {text}
      </Text>
    );
  }
  if (isFull && styleKind === "bold") {
    return (
      <Text key={key} style={BOLD_TEXT_STYLE}>
        {text}
      </Text>
    );
  }
  if (isFull && styleKind === "italic") {
    return (
      <Text key={key} style={ITALIC_TEXT_STYLE}>
        {text}
      </Text>
    );
  }
  const styleObj: TextStyle = {};
  const targetColor = styleKind === "link" ? linkColor : baseColor;
  if (isTransparent) {
    styleObj.color = "transparent";
  } else if (!isFull) {
    const tinted = withAlphaCached(targetColor, alpha);
    if (tinted !== "transparent") styleObj.color = tinted;
    else styleObj.opacity = alpha;
  } else if (styleKind === "link") {
    styleObj.color = linkColor;
  }
  if (styleKind === "bold" || styleKind === "bold-code") styleObj.fontWeight = "600";
  else if (styleKind === "italic") styleObj.fontStyle = "italic";
  if (styleKind === "code" || styleKind === "bold-code") {
    styleObj.fontFamily = MONO_FONT_FAMILY;
    styleObj.fontSize = INLINE_CODE_FONT_SIZE;
    if (!isTransparent) {
      const bg = isFull ? inlineCodeBg : scaleColorAlpha(inlineCodeBg, alpha);
      if (bg !== "transparent") styleObj.backgroundColor = bg;
    }
  }
  return (
    <Text key={key} style={styleObj}>
      {text}
    </Text>
  );
}

function renderAlphaRuns(
  runs: readonly InkAlphaRun[],
  baseColor: string,
  inlineCodeBg: string,
  linkColor: string,
) {
  if (runs.length === 0) return "";
  if (runs.length === 1 && runs[0]!.alpha >= 0.995 && (!runs[0]!.style || runs[0]!.style === "plain")) {
    return runs[0]!.text;
  }
  return runs.map((run, idx) =>
    renderStyledRun(idx, run.text, run.style ?? "plain", run.alpha, baseColor, inlineCodeBg, linkColor),
  );
}

function renderSettledInlineSpans(
  text: string,
  spans: readonly StyledInlineSpan[] | undefined,
  inlineCodeBg: string,
  linkColor: string,
) {
  if (!spans || spans.length === 0) return text;
  return spans.map((span, idx) =>
    renderStyledRun(idx, span.text, span.style, 1, "", inlineCodeBg, linkColor),
  );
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
  linkColor: string;
  surface1Color: string;
  surface2Color: string;
  borderColor: string;
  /** Block identity offset used to reject stale late native layout callbacks. */
  blockOffset?: number;
  /** Attach lightweight native layout/line caching on the 1-2 trailing active/lookahead blocks. */
  trackNativeGeometry?: boolean;
  /** Native-only visible-bottom + +1-line prediction + continuous sub-line target reporter. */
  onNativeVisibleBottom?: (
    blockOffset: number,
    bottomPt: number,
    predictedBottomPt?: number,
    sublineTargetPt?: number,
  ) => void;
  /** Clamped display cursor position inside this block (0..text.length) for sub-line width progress. */
  cursorCharsInBlock?: number;
  /** True only when the active trailing visible block is a streaming plain paragraph. */
  allowSublineTarget?: boolean;
  /** Quantized (~80ms ahead) character advance used with cached `linesRef` to predict the next wrapped line. */
  predictedAdvanceChars?: number;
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
  linkColor,
  surface1Color,
  surface2Color,
  borderColor,
  blockOffset = 0,
  trackNativeGeometry = false,
  onNativeVisibleBottom,
  cursorCharsInBlock = 0,
  allowSublineTarget = false,
  predictedAdvanceChars = 0,
}: InkBlockViewProps): ReactElement {
  const blockTopRef = useRef<number | null>(null);
  const blockWidthRef = useRef<number>(0);
  const linesRef = useRef<ReadonlyArray<{ text?: string; y: number; width?: number; height: number }>>([]);
  const lastReportedRef = useRef<number>(-1);
  const lastPredictedRef = useRef<number>(-1);
  const lastSublineRef = useRef<number>(-1);
  const shouldMeasureNative =
    Platform?.OS !== "web" && runs !== null && (trackNativeGeometry || onNativeVisibleBottom !== undefined);
  let visibleChars = 0;
  let laidOutChars = 0;
  if (shouldMeasureNative && runs !== null) {
    for (let i = 0; i < runs.length; i += 1) {
      const rLen = runs[i]!.text.length;
      laidOutChars += rLen;
      if (runs[i]!.alpha >= VISIBLE_FLOOR_ALPHA_MIN) visibleChars += rLen;
    }
  }
  const predictedChars =
    visibleChars > 0 ? Math.min(laidOutChars, visibleChars + Math.max(0, predictedAdvanceChars)) : 0;
  const clampedCursorChars =
    laidOutChars > 0 ? Math.max(visibleChars, Math.min(laidOutChars, cursorCharsInBlock)) : 0;
  const visibleCharsRef = useRef<number>(visibleChars);
  visibleCharsRef.current = visibleChars;
  const predictedCharsRef = useRef<number>(predictedChars);
  predictedCharsRef.current = predictedChars;
  const cursorCharsRef = useRef<number>(clampedCursorChars);
  cursorCharsRef.current = clampedCursorChars;
  const allowSublineRef = useRef<boolean>(allowSublineTarget);
  allowSublineRef.current = allowSublineTarget;
  const reporterRef = useRef<typeof onNativeVisibleBottom>(onNativeVisibleBottom);
  reporterRef.current = onNativeVisibleBottom;
  const blockOffsetRef = useRef<number>(blockOffset);
  blockOffsetRef.current = blockOffset;

  const emitNativeVisibleBottom = useCallback(() => {
    const report = reporterRef.current;
    const blockTop = blockTopRef.current;
    const lines = linesRef.current;
    if (!report || blockTop === null || lines.length === 0) return;
    const res = computeNativeLineFloorTargets({
      kind,
      blockTopPt: blockTop,
      availableWidthPt: allowSublineRef.current ? blockWidthRef.current : 0,
      lines,
      visibleChars: visibleCharsRef.current,
      predictedChars: predictedCharsRef.current,
      cursorCharsInBlock: cursorCharsRef.current,
      safetyPx: VISIBLE_BOTTOM_SAFETY_PX,
    });
    if (res === null) return;
    const nextSubline = res.sublineTargetPt ?? -1;
    if (
      res.visibleBottomPt !== lastReportedRef.current ||
      res.predictedBottomPt !== lastPredictedRef.current ||
      Math.abs(nextSubline - lastSublineRef.current) >= 0.4
    ) {
      lastReportedRef.current = res.visibleBottomPt;
      lastPredictedRef.current = res.predictedBottomPt;
      lastSublineRef.current = nextSubline;
      report(blockOffsetRef.current, res.visibleBottomPt, res.predictedBottomPt, res.sublineTargetPt);
    }
  }, [kind]);

  // RN 0.86 ParagraphEventEmitter skips emitting `onTextLayout` when line metrics
  // are unchanged (e.g. alpha advancing over already pre-laid-out transparent text).
  // Recompute visible, +1-line predicted, and sub-line targets from cached geometry
  // as soon as the cursor enters the block (even while leading chars are still <0.05 alpha)
  // so paragraph transitions never expose unconsumed lookahead height to the spring.
  useEffect(() => {
    if (
      shouldMeasureNative &&
      onNativeVisibleBottom !== undefined &&
      (visibleChars > 0 || (allowSublineTarget && clampedCursorChars > 0))
    ) {
      emitNativeVisibleBottom();
    }
  }, [
    shouldMeasureNative,
    onNativeVisibleBottom,
    visibleChars,
    predictedChars,
    clampedCursorChars,
    allowSublineTarget,
    emitNativeVisibleBottom,
  ]);

  const measureBlock = useCallback((event: LayoutChangeEvent) => {
    const top = event?.nativeEvent?.layout?.y;
    const width = event?.nativeEvent?.layout?.width;
    if (Number.isFinite(width) && width > 0) {
      if (Math.abs(width - blockWidthRef.current) > 1) lastSublineRef.current = -1;
      blockWidthRef.current = width;
    }
    if (Number.isFinite(top)) {
      blockTopRef.current = top;
      emitNativeVisibleBottom();
    }
  }, [emitNativeVisibleBottom]);
  const measureText = useCallback((event: { nativeEvent?: TextLayoutEventData }) => {
    const lines = event?.nativeEvent?.lines;
    if (!Array.isArray(lines) || lines.length === 0) return;
    linesRef.current = lines;
    emitNativeVisibleBottom();
  }, [emitNativeVisibleBottom]);
  const handleBlockLayout = shouldMeasureNative ? measureBlock : undefined;
  const handleTextLayout = shouldMeasureNative ? measureText : undefined;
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
        onLayout={handleBlockLayout}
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
          onTextLayout={handleTextLayout}
          style={{
            color: foregroundColor,
            fontFamily: MONO_FONT_FAMILY,
            fontSize: CODE_FONT_SIZE,
            lineHeight: CODE_LINE_HEIGHT,
          }}
        >
          {runs === null ? text : renderAlphaRuns(runs, baseColor, surface2Color, linkColor)}
        </Text>
      </View>
    );
  }

  const content =
    runs === null
      ? renderSettledInlineSpans(text, spans, surface2Color, linkColor)
      : renderAlphaRuns(runs, baseColor, surface2Color, linkColor);

  if (kind === "blockquote") {
    return (
      <View
        onLayout={handleBlockLayout}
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
          onTextLayout={handleTextLayout}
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
      <View
        onLayout={handleBlockLayout}
        style={{ ...gapStyle, flexDirection: "row", alignItems: "flex-start", paddingLeft: 6 }}
      >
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
        <Text selectable={selectable} onTextLayout={handleTextLayout} style={[textStyle, FLEX_ONE_STYLE]}>
          {content}
        </Text>
      </View>
    );
  }

  return (
    <View onLayout={handleBlockLayout} style={gapStyle ?? undefined}>
      <Text selectable={selectable} onTextLayout={handleTextLayout} style={textStyle}>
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
  activeTailWaves: readonly TailWave[];
  activeWaveWidth: number;
  activeLookahead: number;
  isComplete: boolean;
  reducedMotion: boolean;
  initialRawLen: number;
  seenRich: Set<number>;
  styleSig: string;
  foregroundColor: string;
  mutedColor: string;
  linkColor: string;
  surface1Color: string;
  surface2Color: string;
  borderColor: string;
  paragraphGap: number;
  onNativeVisibleBottom?: (
    blockOffset: number,
    bottomPt: number,
    predictedBottomPt?: number,
    sublineTargetPt?: number,
  ) => void;
  allowSublineTarget?: boolean;
  allowWideParagraphLookahead?: boolean;
  predictedAdvanceChars?: number;
}

interface SettledBlockCache {
  styleSig: string;
  elements: WeakMap<StreamingMarkdownBlock, ReactElement | null>;
  transparent: WeakMap<StreamingMarkdownBlock, ReactElement>;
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
 * never changes parent fiber or remounts. During height-only settle frames,
 * unchanged prose props let React bail out of the entire prose tree in O(1)
 * with zero CoreText work.
 */
const ProseBlocksContent = memo(function ProseBlocksContent({
  fullBlocks,
  visibleCount,
  effectiveCursor,
  effectiveSettled,
  activeTailWaves,
  activeWaveWidth,
  activeLookahead,
  isComplete,
  reducedMotion,
  initialRawLen,
  seenRich,
  styleSig,
  foregroundColor,
  mutedColor,
  linkColor,
  surface1Color,
  surface2Color,
  borderColor,
  paragraphGap,
  onNativeVisibleBottom,
  allowSublineTarget = false,
  allowWideParagraphLookahead = false,
  predictedAdvanceChars = 0,
}: ProseBlocksContentProps): ReactElement {
  const settledCacheRef = useRef<SettledBlockCache | null>(null);
  if (settledCacheRef.current === null) {
    settledCacheRef.current = {
      styleSig: "",
      elements: new WeakMap(),
      transparent: new WeakMap(),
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
    cache.transparent = new WeakMap();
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

  let lastCursorBlockIdx = -1;
  let lastVisibleBlockIdx = -1;
  // `3t^2 - 2t^3 >= 0.05` (VISIBLE_FLOOR_ALPHA_MIN) holds once `t >= 0.1306`;
  // track the last active block that actually has visible glyphs separately from
  // `lastCursorBlockIdx` so dense short paragraphs (e.g. 8 chars under a 72-char
  // wave) keep reporting their real visible bottom even after the cursor front has
  // moved several paragraphs ahead.
  const visibleFloorOffset = Math.max(0, activeWaveWidth * 0.13);
  for (let i = visibleCount - 1; i >= cache.prefixCount; i -= 1) {
    const b = fullBlocks[i]!;
    if (b.ink === null || (b.ink.kind === "code" && b.ink.text.length === 0)) continue;
    if (lastCursorBlockIdx < 0 && (!Number.isFinite(effectiveCursor) || b.displayStart < effectiveCursor)) {
      lastCursorBlockIdx = i;
    }
    if (lastVisibleBlockIdx < 0) {
      let hasVisible =
        !Number.isFinite(effectiveCursor) ||
        b.displayStart < effectiveSettled ||
        effectiveCursor - b.displayStart >= visibleFloorOffset;
      if (!hasVisible && activeTailWaves.length > 0) {
        for (let ti = 0; ti < activeTailWaves.length; ti += 1) {
          const tw = activeTailWaves[ti]!;
          if (
            (tw.start ?? 0) <= b.displayStart &&
            tw.end > b.displayStart &&
            tw.cursor - b.displayStart >= tw.waveWidth * 0.13
          ) {
            hasVisible = true;
            break;
          }
        }
      }
      if (hasVisible) {
        lastVisibleBlockIdx = i;
      }
    }
    if (lastCursorBlockIdx >= 0 && lastVisibleBlockIdx >= 0) break;
  }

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
      // Only mark `seenRich` once the cursor has actually entered this block:
      // a pre-mounted lookahead-only transparent ink block must NOT consume
      // first-appearance fade-in eligibility if it later turns into a RichMarkdownBlock.
      if (!Number.isFinite(effectiveCursor) || block.displayStart < effectiveCursor) {
        seenRich.add(block.startOffset);
      }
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
              linkColor={linkColor}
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

      const blockLookahead = resolveBlockLookaheadChars(
        ink.kind,
        block.displayStart,
        effectiveCursor,
        activeWaveWidth,
        allowWideParagraphLookahead,
      );
      const fullyPrelaid =
        onNativeVisibleBottom !== undefined &&
        activeTailWaves.length === 0 &&
        effectiveSettled <= block.displayStart &&
        effectiveCursor <= block.displayStart &&
        Math.ceil(effectiveCursor - block.displayStart + blockLookahead) >= ink.text.length;
      if (fullyPrelaid) {
        const cached = cache.transparent.get(block);
        if (cached !== undefined) {
          children.push(cached);
          continue;
        }
      }
      const rawRuns = buildWaveInkRuns(
        ink.text,
        block.displayStart,
        effectiveCursor,
        effectiveSettled,
        activeWaveWidth,
        blockLookahead,
        activeTailWaves,
      );
      const runs = applyInlineStylesToRuns(rawRuns, ink.spans);
      let chromeAlpha = inkChromeAlpha(effectiveCursor, block.displayStart, ink.kind === "code" ? 10 : 14);
      const chromeSpan = ink.kind === "code" ? 10 : 14;
      for (let ti = 0; ti < activeTailWaves.length; ti += 1) {
        const tw = activeTailWaves[ti]!;
        if ((tw.start ?? 0) <= block.displayStart && tw.end > block.displayStart) {
          const tailChrome = inkChromeAlpha(tw.cursor, block.displayStart, chromeSpan);
          if (tailChrome > chromeAlpha) chromeAlpha = tailChrome;
        }
      }

      const isCursorReporter = i === lastCursorBlockIdx;
      const isVisibleReporter = i === lastVisibleBlockIdx;
      const reportNative = isCursorReporter || isVisibleReporter;

      const element = (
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
          linkColor={linkColor}
          surface1Color={surface1Color}
          surface2Color={surface2Color}
          borderColor={borderColor}
          blockOffset={block.startOffset}
          trackNativeGeometry={
            onNativeVisibleBottom !== undefined &&
            (reportNative ||
              (lastVisibleBlockIdx >= 0 && i >= lastVisibleBlockIdx) ||
              (Number.isFinite(effectiveCursor) && block.displayStart >= effectiveCursor))
          }
          onNativeVisibleBottom={reportNative ? onNativeVisibleBottom : undefined}
          cursorCharsInBlock={
            isCursorReporter && Number.isFinite(effectiveCursor)
              ? Math.max(0, Math.min(ink.text.length, Math.round((effectiveCursor - block.displayStart) * 4) / 4))
              : 0
          }
          allowSublineTarget={isCursorReporter && allowSublineTarget}
          predictedAdvanceChars={isVisibleReporter && !allowSublineTarget ? predictedAdvanceChars : 0}
        />
      );
      if (fullyPrelaid) cache.transparent.set(block, element);
      children.push(element);
      continue;
    }

    let el = cache.elements.get(block);
    if (el === undefined) {
      const seen = seenRich.has(block.startOffset);
      if (!seen) seenRich.add(block.startOffset);
      const settledComplete = isComplete && !Number.isFinite(effectiveCursor);
      el = (
        <RichMarkdownBlock
          key={block.startOffset}
          text={block.text}
          gapPx={gapPx}
          animate={!reducedMotion && !seen && !settledComplete && block.startOffset >= initialRawLen}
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
  tailWaves: readonly TailWave[];
  rate: number;
  waveWidth: number;
  rafId: number | null;
  delayTimer: ReturnType<typeof setTimeout> | null;
  lastFrame: number | null;
  lastInkStepMs: number | null;
  lastRenderedHeight: number;
  loopActive: boolean;
  seenRich: Set<number>;
  fullBlocks: readonly StreamingMarkdownBlock[];
  everStreamed: boolean;
  textSettledAfterComplete: boolean;
  heightSettledAfterComplete: boolean;
  measuredHeight: number;
  measuredWidth: number;
  visibleBottomHeight: number;
  predictedBottomHeight: number;
  sublineTargetFloor: number;
  sublineTargetActive: boolean;
  sublineTargetBlockOffset: number;
  allowSublineTarget: boolean;
  activeSublineBlockOffset: number;
  visibleBottomBlockOffset: number;
  displayHeight: number;
  heightVel: number;
}

function stopStreamState(st: StreamLoopState) {
  st.loopActive = false;
  if (st.delayTimer !== null) {
    clearTimeout(st.delayTimer);
    st.delayTimer = null;
  }
  if (st.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(st.rafId);
    st.rafId = null;
  }
  st.lastFrame = null;
  st.lastInkStepMs = null;
}

function resetSublineState(st: StreamLoopState) {
  st.sublineTargetFloor = 0;
  st.sublineTargetActive = false;
  st.sublineTargetBlockOffset = -1;
}

function resetHeightTracking(st: StreamLoopState, resetBlockOffset = true) {
  st.visibleBottomHeight = 0;
  st.predictedBottomHeight = 0;
  resetSublineState(st);
  if (resetBlockOffset) st.visibleBottomBlockOffset = -1;
}

function attachPauseTailWave(st: StreamLoopState, boundary: number, cursor: number) {
  const paused = recordPauseTailWave(st.tailWaves, st.settledFloor, boundary, cursor, st.waveWidth);
  st.tailWaves = paused.tailWaves;
  st.settledFloor = paused.settledFloor;
  st.cursorFloat = boundary;
}

function isSameLiveStreamTransition(
  prev: StreamLoopState | null,
  agentId: string,
  messageId: string | undefined,
  rawText: string,
): boolean {
  if (prev === null || prev.agentId !== agentId || prev.prevRawText.length === 0) return false;
  const idCompatible =
    (prev.knownMessageId === undefined && messageId !== undefined) ||
    (prev.knownMessageId !== undefined && messageId === undefined) ||
    (prev.knownMessageId !== undefined && prev.knownMessageId === messageId);
  return idCompatible && (rawText.startsWith(prev.prevRawText) || prev.prevRawText.startsWith(rawText));
}

function isSublineWindowActive(st: StreamLoopState): boolean {
  return !st.isComplete || (st.targetLen > 0 && st.cursorFloat < st.targetLen - 0.05);
}

function resolveTargetHeight(st: StreamLoopState): number {
  if (st.measuredHeight <= 0) return 0;
  if (!st.everStreamed || !isSublineWindowActive(st) || !st.sublineTargetActive || st.sublineTargetFloor <= 0) {
    return st.measuredHeight;
  }
  return Math.min(
    st.measuredHeight,
    Math.max(st.displayHeight, st.sublineTargetFloor, st.visibleBottomHeight),
  );
}

function useStreamingProseElement({
  text,
  phase,
  messageId: rawMessageId,
  agentId,
  timestamp,
  theme,
  layout,
  paddingVertical,
  paddingTop,
  paddingBottom,
  containerStyle,
  bodyStyle,
  testID,
}: StreamingProseBodyProps): ReactElement {
  const isComplete = phase === "complete";
  const rowAt = normalizeRowTimestamp(timestamp);
  const reducedMotion = prefersReducedMotion();
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";
  const messageId =
    typeof rawMessageId === "string" && rawMessageId.length > 0 ? rawMessageId : undefined;
  const rowKey = messageId !== undefined ? `assistant:${agentId}:id:${messageId}` : `assistant:${agentId}`;
  const cascadeKey =
    messageId !== undefined
      ? `assistant:${agentId}:id:${messageId}`
      : `assistant:${timestamp instanceof Date ? timestamp.getTime() : String(timestamp)}`;

  // Hand off pulse/marquee ownership immediately when a live assistant reply
  // starts rendering below an active thinking or tool row.
  useEffect(() => {
    if (!isComplete && typeof agentId === "string" && agentId !== "") {
      yieldRowPulse(agentId, rowAt);
      notifyAntigravityReplyActivity(agentId);
    }
  }, [isComplete, agentId, rowAt, rowKey]);

  const stateRef = useRef<StreamLoopState | null>(null);
  const innerDomRef = useRef<View | null>(null);

  const normalizedItemText = useMemo(() => text.replace(/\r\n?/g, "\n"), [text]);
  const prevStateForParse = stateRef.current;
  const parseIdentityCompatible =
    prevStateForParse !== null &&
    prevStateForParse.agentId === agentId &&
    (prevStateForParse.rowKey === rowKey ||
      isSameLiveStreamTransition(prevStateForParse, agentId, messageId, normalizedItemText));
  const prevPendingText =
    prevStateForParse !== null &&
    prevStateForParse.targetLen > 0 &&
    (prevStateForParse.cursorFloat < prevStateForParse.targetLen + prevStateForParse.waveWidth - 0.05 ||
      prevStateForParse.tailWaves.length > 0);
  const sameLiveStreamStillFading =
    isComplete &&
    !reducedMotion &&
    hasRaf &&
    parseIdentityCompatible &&
    prevStateForParse !== null &&
    prevStateForParse.everStreamed &&
    !prevStateForParse.textSettledAfterComplete &&
    (prevPendingText || normalizedItemText !== prevStateForParse.prevRawText);
  const parseStreaming = !isComplete || sameLiveStreamStillFading;

  const fullText = useMemo(() => {
    return parseStreaming ? sanitizeStreamingMarkdownPrefix(normalizedItemText) : normalizedItemText;
  }, [normalizedItemText, parseStreaming]);

  const blocksCacheRef = useRef<{
    text: string;
    streaming: boolean;
    blocks: readonly StreamingMarkdownBlock[];
  }>({ text: "", streaming: true, blocks: [] });
  const fullBlocks = useMemo(() => {
    const prev = blocksCacheRef.current;
    const next = updateStreamingMarkdownBlocks(
      prev.text,
      prev.blocks,
      fullText,
      parseStreaming,
      prev.streaming,
    );
    blocksCacheRef.current = { text: fullText, streaming: parseStreaming, blocks: next };
    return next;
  }, [fullText, parseStreaming]);

  const targetLen = totalBlockDisplayLength(fullBlocks);

  if (stateRef.current === null || stateRef.current.rowKey !== rowKey) {
    const prevState = stateRef.current;
    if (
      prevState !== null &&
      prevState.everStreamed &&
      isSameLiveStreamTransition(prevState, agentId, messageId, fullText)
    ) {
      prevState.rowKey = rowKey;
      if (messageId !== undefined) prevState.knownMessageId = messageId;
    } else {
      if (prevState !== null) stopStreamState(prevState);
      const isFresh =
        !isComplete && !reducedMotion && hasRaf && fullText.length <= FRESH_STREAM_MAX_INITIAL_LEN;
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
        tailWaves: [],
        rate: 0,
        waveWidth: isFresh ? INK_WAVE_MIN_WIDTH : INK_WAVE_WIDTH,
        rafId: null,
        delayTimer: null,
        lastFrame: null,
        lastInkStepMs: null,
        lastRenderedHeight: 0,
        loopActive: false,
        seenRich: new Set<number>(),
        fullBlocks,
        everStreamed: !isComplete,
        textSettledAfterComplete: isComplete,
        heightSettledAfterComplete: isComplete,
        measuredHeight: 0,
        measuredWidth: 0,
        visibleBottomHeight: 0,
        predictedBottomHeight: 0,
        sublineTargetFloor: 0,
        sublineTargetActive: false,
        sublineTargetBlockOffset: -1,
        allowSublineTarget: false,
        activeSublineBlockOffset: -1,
        visibleBottomBlockOffset: -1,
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
    s.textSettledAfterComplete = false;
    s.heightSettledAfterComplete = false;
  } else if (!parseStreaming && s.everStreamed && !s.textSettledAfterComplete) {
    // P1-01: if prose had already finished fading BEFORE `phase: "complete"`
    // arrived unchanged, lock `textSettledAfterComplete` BEFORE comparing block
    // lengths so link blocks handing off from label-length ink to raw-length
    // host `<Markdown>` never look like newly appended text or restart rAF.
    s.textSettledAfterComplete = true;
  }

  // Pause/growth protection in unified display coordinates:
  // - After ink has finished on a completed message (`textSettledAfterComplete`),
  //   keep display cursors pinned to the settled end so handing streaming link
  //   blocks to host `<Markdown>` never restarts the rAF loop.
  // - On monotonic raw appends:
  //   * If a trailing ink block collapsed inline markup (e.g. `A[文档]` + `(url)后续`
  //     -> `A文档后续`), map `settledFloor`/`cursorFloat`/`tailWaves` to the exact
  //     retained display boundary so newly appended `后续` still fades from 0 even
  //     when total display length stays equal or shrinks (P1-02).
  //   * If a trailing ink block flipped to a `RichMarkdownBlock`, never pull
  //     `cursorFloat` behind that block's start so it stays visible without flicker.
  //   * After a >220ms pause (`cursorFloat > prev`), attach a frozen-width
  //     `TailWave` instead of slamming `settledFloor = prev`.
  // - Only genuine non-append rewrites shrink `settledFloor` and `cursorFloat`
  //   to the longest common display prefix.
  if (fullBlocks !== s.prevBlocks) {
    const prev = s.prevTargetLen;
    const prevBlocksRef = s.prevBlocks;
    const isRawMonotonicAppend =
      s.prevRawText.length > 0 && fullText.startsWith(s.prevRawText);
    const common = commonDisplayPrefixLen(prevBlocksRef, fullBlocks);
    s.prevBlocks = fullBlocks;
    s.prevRawText = fullText;
    s.prevTargetLen = targetLen;
    s.targetLen = targetLen;
    if (isComplete && s.textSettledAfterComplete) {
      s.cursorFloat = targetLen + s.waveWidth;
      s.settledFloor = targetLen;
      s.tailWaves = [];
      s.rate = 0;
    } else if (isRawMonotonicAppend) {
      if (common < prev) {
        // Tail block re-parsed during raw append: compute the exact display
        // boundary of text that was already visible before this chunk arrived.
        let retainedEnd = common;
        let visibleRichToInk = false;
        let richToInkBlockStart = 0;
        for (let bi = 0; bi < fullBlocks.length; bi += 1) {
          const nb = fullBlocks[bi]!;
          if (nb.displayEnd <= common) continue;
          const pb = prevBlocksRef[bi];
          if (pb !== undefined && pb.displayStart === nb.displayStart) {
            if (pb.ink !== null && nb.ink !== null) {
              retainedEnd =
                nb.displayStart + retainedDisplayPrefixAfterMarkupStrip(pb.ink.text, nb.ink.text);
            } else if (pb.ink !== null && nb.ink === null) {
              // Ink -> RichMarkdownBlock flip: keep the rich block mounted/visible.
              retainedEnd = Math.min(nb.displayEnd, Math.max(common, nb.displayStart + 1));
            } else if (pb.ink === null && nb.ink !== null) {
              // RichMarkdownBlock -> Ink flip on raw append (e.g. `Markdown*斜体` ->
              // `Markdown*斜体*后续` or `- Markdown*斜体` -> `- Markdown*斜体*后续`):
              // strip the same leading block chrome offset and retain already-visible
              // text so the paragraph never vanishes/replays while new chars fade from 0.
              const bodyOffset = Math.max(0, nb.ink.bodyStart - nb.startOffset);
              const pbBody = bodyOffset < pb.text.length ? pb.text.slice(bodyOffset) : pb.text;
              retainedEnd =
                nb.displayStart + retainedDisplayPrefixAfterMarkupStrip(pbBody, nb.ink.text);
              richToInkBlockStart = nb.displayStart;
              // Only treat a Rich -> Ink block as already at full opacity once the
              // wave has actually traversed the Rich block; if it was still in its
              // 540ms mount fade-in, let the cursor continue fading it smoothly.
              visibleRichToInk = s.cursorFloat >= pb.displayEnd;
            }
          }
          break;
        }
        const safeRetained = Math.min(targetLen, retainedEnd);
        if (s.tailWaves.length > 0) {
          s.tailWaves = s.tailWaves.filter((tw) => tw.end <= safeRetained);
        }
        if (visibleRichToInk) {
          if (s.settledFloor >= richToInkBlockStart) {
            // Earlier blocks are already 100% solid: safely align global floor & cursor
            // to `safeRetained` (never past it, so stripped `*` never leaks into new suffix).
            s.settledFloor = safeRetained;
            s.cursorFloat = targetLen > safeRetained ? safeRetained : targetLen + s.waveWidth;
          } else {
            // An earlier block is STILL fading: keep global `settledFloor` untouched
            // and attach a block-scoped solid guard `[richToInkBlockStart, safeRetained)`
            // so earlier blocks finish fading smoothly without ever snapping to 1.0.
            if (s.cursorFloat > safeRetained) {
              attachPauseTailWave(s, richToInkBlockStart, s.cursorFloat);
              s.cursorFloat = safeRetained;
            }
            if (safeRetained > richToInkBlockStart) {
              const guardWave = Math.max(1, s.waveWidth);
              s.tailWaves = [
                ...s.tailWaves,
                { start: richToInkBlockStart, end: safeRetained, cursor: safeRetained + guardWave, waveWidth: guardWave },
              ];
            }
          }
        } else {
          s.settledFloor = Math.min(s.settledFloor, safeRetained);
          if (targetLen > safeRetained && s.cursorFloat > safeRetained) {
            attachPauseTailWave(s, safeRetained, Math.min(s.cursorFloat, safeRetained + s.waveWidth));
          } else {
            s.cursorFloat = Math.min(s.cursorFloat, targetLen + s.waveWidth);
          }
        }
      } else if (targetLen < prev) {
        s.settledFloor = Math.min(s.settledFloor, targetLen);
        s.cursorFloat = Math.min(s.cursorFloat, targetLen + s.waveWidth);
        if (s.tailWaves.length > 0) {
          s.tailWaves = s.tailWaves.filter((tw) => tw.end <= targetLen);
        }
      } else if (targetLen > prev && s.cursorFloat > prev) {
        attachPauseTailWave(s, prev, s.cursorFloat);
      }
      if (s.richScanIdx >= fullBlocks.length) {
        s.richScanIdx = Math.max(0, fullBlocks.length - 1);
      }
    } else if (targetLen < prev || common < prev) {
      s.settledFloor = Math.min(s.settledFloor, common);
      if (s.tailWaves.length > 0) {
        s.tailWaves = s.tailWaves.filter((tw) => tw.end <= common);
      }
      if (targetLen < prev) {
        s.cursorFloat = Math.min(s.cursorFloat, targetLen + s.waveWidth);
        s.rate = 0;
      } else if (s.cursorFloat > common) {
        s.cursorFloat = common;
      }
      s.richScanIdx = 0;
      resetHeightTracking(s);
    } else if (targetLen > prev && s.cursorFloat > prev) {
      attachPauseTailWave(s, prev, s.cursorFloat);
    }
  } else {
    s.targetLen = targetLen;
    s.prevRawText = fullText;
  }

  const [, setFrameTick] = useState<number>(0);
  // Bumped whenever inner `onLayout` or sub-line target advances so the loop effect
  // ALWAYS re-checks and restarts even if `onLayout` batches with the frame that
  // just stopped the rAF (preventing a stuck clipped height after text completes).
  const [layoutWake, setLayoutWake] = useState<number>(0);
  const textNeedsLoop =
    targetLen > 0 && (s.cursorFloat < targetLen + s.waveWidth - 0.05 || s.tailWaves.length > 0);
  const effectiveCursor = reducedMotion || !hasRaf || !textNeedsLoop ? Number.POSITIVE_INFINITY : s.cursorFloat;
  const effectiveSettled = reducedMotion || !hasRaf || !textNeedsLoop ? targetLen : s.settledFloor;
  const activeTailWaves = reducedMotion || !hasRaf || !textNeedsLoop ? EMPTY_TAIL_WAVES : s.tailWaves;
  const activeWaveWidth = s.waveWidth;
  const activeLookahead = dynamicLookaheadForWave(activeWaveWidth);
  // Keep Native wide paragraph pool active throughout `textNeedsLoop` — even after
  // `phase: "complete"` arrives while prose backlog is still gliding — so already
  // pre-laid-out transparent lines are NEVER unloaded mid-finish (zero downward shrink).
  const keepNativeWideParagraphPool =
    Platform?.OS !== "web" && s.everStreamed && !reducedMotion && hasRaf && textNeedsLoop;
  const nativeParagraphLookahead = keepNativeWideParagraphPool
    ? dynamicParagraphLookaheadForWave(activeWaveWidth)
    : 0;
  const visibleCount = countVisibleWaveBlocks(
    fullBlocks,
    effectiveCursor,
    targetLen,
    activeLookahead,
    nativeParagraphLookahead,
  );

  // Sub-line target applies while streaming whenever the cursor's active trailing
  // block is a plain `paragraph` AND any trailing mounted block after it is also a
  // plain `paragraph` (or an empty code block). Releasing the sub-line cap early
  // before a trailing RichMarkdownBlock or non-paragraph Ink block (`code`, `blockquote`,
  // `bullet`, `ordered`, `heading`) feeds straight into the unified velocity-limited
  // linear glider with continuous velocity and bounded acceleration (zero mode-switch surge).
  let trailingAllowsSubline = false;
  let activeBlockIsParagraph = false;
  let activeSublineBlockOffset = -1;
  if (visibleCount > 0) {
    let trailingActiveIdx = -1;
    let hasTrailingNonParagraph = false;
    for (let i = visibleCount - 1; i >= 0; i -= 1) {
      const b = fullBlocks[i]!;
      const isEmptyCode = b.ink !== null && b.ink.kind === "code" && b.ink.text.length === 0;
      const reached = !Number.isFinite(effectiveCursor) || b.displayStart < effectiveCursor;
      if (reached) {
        trailingActiveIdx = i;
        break;
      }
      if (!isEmptyCode && (b.ink === null || b.ink.kind !== "paragraph")) {
        hasTrailingNonParagraph = true;
      }
    }
    if (trailingActiveIdx >= 0) {
      const tb = fullBlocks[trailingActiveIdx]!;
      if (tb.ink !== null && tb.ink.kind === "paragraph") {
        activeBlockIsParagraph = true;
        if (isSublineWindowActive(s) && !hasTrailingNonParagraph) {
          trailingAllowsSubline = true;
          activeSublineBlockOffset = tb.startOffset;
        }
      }
    }
  }
  const allowWideParagraphLookahead = keepNativeWideParagraphPool && activeBlockIsParagraph;
  s.allowSublineTarget = trailingAllowsSubline;
  s.activeSublineBlockOffset = activeSublineBlockOffset;
  if (!trailingAllowsSubline) {
    s.sublineTargetActive = false;
    s.sublineTargetBlockOffset = -1;
  }

  const currentTargetHeight = resolveTargetHeight(s);
  const heightNeedsLoop =
    s.everStreamed &&
    !s.heightSettledAfterComplete &&
    currentTargetHeight > 0 &&
    (s.displayHeight < currentTargetHeight - SMOOTH_HEIGHT_EPSILON_PT ||
      Math.abs(s.heightVel) > SMOOTH_HEIGHT_VEL_EPSILON);
  if (isComplete && !textNeedsLoop && s.everStreamed && !s.textSettledAfterComplete) {
    s.textSettledAfterComplete = true;
  }
  if (isComplete && !textNeedsLoop && !heightNeedsLoop && s.everStreamed) {
    s.heightSettledAfterComplete = true;
  }
  const needsLoop = !reducedMotion && hasRaf && (textNeedsLoop || heightNeedsLoop);
  const appActive = useAppActive(needsLoop);
  s.loopActive = needsLoop && appActive;

  const handleInnerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextH = event?.nativeEvent?.layout?.height;
      const nextW = event?.nativeEvent?.layout?.width;
      if (!Number.isFinite(nextH) || nextH <= 0) return;
      // Rebuild monotonic sub-line floor on orientation/width change.
      if (Number.isFinite(nextW) && nextW > 0) {
        if (s.measuredWidth > 0 && Math.abs(nextW - s.measuredWidth) > 1) {
          resetSublineState(s);
        }
        s.measuredWidth = nextW;
      }
      if (
        !s.everStreamed ||
        s.heightSettledAfterComplete ||
        reducedMotion ||
        !hasRaf ||
        s.measuredHeight === 0
      ) {
        s.measuredHeight = nextH;
        s.displayHeight = nextH;
        s.lastRenderedHeight = roundToPhysicalPixel(nextH);
        s.heightVel = 0;
        return;
      }
      if (nextH <= s.measuredHeight) {
        s.measuredHeight = nextH;
        if (s.sublineTargetFloor > nextH) s.sublineTargetFloor = nextH;
        if (s.displayHeight > nextH) {
          s.displayHeight = nextH;
          s.lastRenderedHeight = roundToPhysicalPixel(nextH);
          s.heightVel = 0;
          setLayoutWake((v) => (v + 1) & 0x7fffffff);
        }
        return;
      }
      s.measuredHeight = nextH;
      const nextTarget = resolveTargetHeight(s);
      // Always bump `layoutWake` when the loop is idle (or could be settling)
      // so the effect is guaranteed to restart and chase all the way to the target.
      if (s.rafId === null && s.delayTimer === null && s.displayHeight < nextTarget - SMOOTH_HEIGHT_EPSILON_PT) {
        setLayoutWake((v) => (v + 1) & 0x7fffffff);
      }
    },
    [hasRaf, reducedMotion, s],
  );

  const handleNativeVisibleBottom = useCallback(
    (blockOffset: number, bottomPt: number, predictedBottomPt?: number, sublineTargetPt?: number) => {
      const hasBottom = Number.isFinite(bottomPt) && bottomPt > 0;
      const hasSubline = typeof sublineTargetPt === "number" && Number.isFinite(sublineTargetPt) && sublineTargetPt > 0;
      if (!hasBottom && !hasSubline) return;
      // Keep `visibleBottomBlockOffset` strictly decoupled from `sublineTargetBlockOffset`
      // so a leading transparent paragraph reporting only `sublineTargetPt` (`bottomPt === 0`)
      // NEVER locks out an earlier short paragraph from reporting its real `alpha >= 0.05` floor.
      const acceptedBottom = hasBottom && blockOffset >= s.visibleBottomBlockOffset;
      if (acceptedBottom) {
        s.visibleBottomBlockOffset = blockOffset;
        s.visibleBottomHeight = bottomPt;
      }
      const sublineWindowOpen = isSublineWindowActive(s);
      if (
        hasSubline &&
        sublineWindowOpen &&
        s.allowSublineTarget &&
        blockOffset === s.activeSublineBlockOffset
      ) {
        s.sublineTargetBlockOffset = blockOffset;
        s.sublineTargetActive = true;
        s.sublineTargetFloor = Math.max(
          s.sublineTargetFloor,
          s.displayHeight,
          sublineTargetPt,
          acceptedBottom ? bottomPt : 0,
        );
        // Plain paragraphs using continuous sub-line target skip redundant +1-line omega boost.
        s.predictedBottomHeight = 0;
      } else if (!s.allowSublineTarget || !sublineWindowOpen) {
        s.sublineTargetActive = false;
        s.sublineTargetBlockOffset = -1;
        if (acceptedBottom) {
          const safePredicted =
            typeof predictedBottomPt === "number" && Number.isFinite(predictedBottomPt) && predictedBottomPt > bottomPt
              ? predictedBottomPt
              : bottomPt;
          s.predictedBottomHeight = safePredicted;
        }
      }
      const nextTarget = resolveTargetHeight(s);
      if (
        s.everStreamed &&
        !s.heightSettledAfterComplete &&
        nextTarget > 0 &&
        s.rafId === null &&
        s.delayTimer === null &&
        s.displayHeight < nextTarget - SMOOTH_HEIGHT_EPSILON_PT
      ) {
        setLayoutWake((v) => (v + 1) & 0x7fffffff);
      }
    },
    [s],
  );

  useEffect(() => () => stopStreamState(s), [s]);

  useEffect(() => {
    if (!needsLoop || !appActive) {
      stopStreamState(s);
      if (
        !appActive &&
        (s.cursorFloat < s.targetLen + s.waveWidth ||
          s.tailWaves.length > 0 ||
          s.displayHeight < s.measuredHeight)
      ) {
        s.delayPending = false;
        s.cursorFloat = s.targetLen + s.waveWidth;
        s.settledFloor = s.targetLen;
        s.tailWaves = [];
        s.rate = 0;
        if (s.isComplete) {
          s.textSettledAfterComplete = true;
          s.heightSettledAfterComplete = true;
        }
        s.displayHeight = s.measuredHeight;
        s.lastRenderedHeight = s.measuredHeight > 0 ? roundToPhysicalPixel(s.measuredHeight) : 0;
        resetHeightTracking(s, false);
        s.heightVel = 0;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      } else if (isComplete && !textNeedsLoop && parseStreaming) {
        s.textSettledAfterComplete = true;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      }
      return;
    }
    if (s.rafId !== null || s.delayTimer !== null) return;
    // Restore `loopActive` before starting so React StrictMode cleanup -> replay
    // (which runs without a new render) never leaves the restarted rAF dead on frame 1.
    s.loopActive = true;

    // Single rAF loop with two phase-anchored budgets sharing the exact same
    // VSync timestamp `rafTs`:
    // - `heightBudget`: drives outer container linear height glide at 60.000Hz (`1000/60` ms),
    //   automatically shifting up to native 120Hz VSync (`>= 84pt/s`, exit `<= 72pt/s`) during
    //   fast multi-line bursts where every 8.33ms step clears the 0.6pt native scroll threshold
    //   (odd 120Hz frames bail out of `ProseBlocksContent` in O(1) with zero CoreText work).
    // - `proseBudget`: drives fixed-grid continuous 0.01-step ink-bloom at 60.000Hz (`1000/60` ms,
    //   stepping down to 30.000Hz during calm slow tails) while hitting RN's `TextMeasureCache`.
    let heightBudget: FrameBudgetState | null = null;
    let proseBudget: FrameBudgetState | null = null;
    let lastProseIntervalMs = 0;
    let highSpeedHeight120Hz = false;
    const tick = (rafTs?: number) => {
      s.rafId = null;
      if (!s.loopActive) {
        s.lastFrame = null;
        s.lastInkStepMs = null;
        return;
      }
      const now =
        typeof rafTs === "number" && Number.isFinite(rafTs) && rafTs >= 0 ? rafTs : nowMs();
      const activeTargetHeight = resolveTargetHeight(s);
      const heightGap =
        s.everStreamed && !s.heightSettledAfterComplete && activeTargetHeight > 0
          ? Math.max(0, activeTargetHeight - s.displayHeight)
          : 0;
      const heightActive =
        s.everStreamed &&
        !s.heightSettledAfterComplete &&
        activeTargetHeight > 0 &&
        (heightGap > SMOOTH_HEIGHT_EPSILON_PT || Math.abs(s.heightVel) > SMOOTH_HEIGHT_VEL_EPSILON);
      const heightMoving = heightActive && (heightGap >= 0.8 || s.heightVel >= 12);
      if (Platform?.OS !== "web" && heightMoving) {
        if (!highSpeedHeight120Hz && s.heightVel >= HEIGHT_120HZ_ENTER_VEL_PT_S) {
          highSpeedHeight120Hz = true;
        } else if (highSpeedHeight120Hz && s.heightVel <= HEIGHT_120HZ_EXIT_VEL_PT_S) {
          highSpeedHeight120Hz = false;
        }
      } else {
        highSpeedHeight120Hz = false;
      }
      const textAlreadyDone =
        s.targetLen <= 0 ||
        (s.cursorFloat >= s.targetLen + s.waveWidth - 0.05 && s.tailWaves.length === 0);

      if (textAlreadyDone && !heightActive) {
        const settleHeight = s.isComplete ? s.measuredHeight : activeTargetHeight;
        if (s.isComplete) {
          s.textSettledAfterComplete = true;
          s.heightSettledAfterComplete = true;
          resetHeightTracking(s);
        }
        s.displayHeight = settleHeight;
        s.lastRenderedHeight = settleHeight > 0 ? roundToPhysicalPixel(settleHeight) : 0;
        s.heightVel = 0;
        s.lastFrame = null;
        s.lastInkStepMs = null;
        highSpeedHeight120Hz = false;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
        return;
      }

      const peakAlphaSlopePerSec = (1.5 * Math.max(0, s.rate)) / Math.max(1, s.waveWidth);
      const proseIntervalMs =
        !heightMoving && peakAlphaSlopePerSec <= 1.45
          ? INK_CALM_FRAME_INTERVAL_MS
          : INK_FRAME_INTERVAL_MS;

      let heightFrame: { readonly state: FrameBudgetState } | null = null;
      if (heightActive) {
        if (highSpeedHeight120Hz) {
          const prevActual = heightBudget?.lastActualMs ?? null;
          if (prevActual === null || now - prevActual >= 4.5 || now < prevActual) {
            heightFrame = { state: { anchorMs: now, lastActualMs: now } };
          }
        } else {
          const heightIntervalMs = heightMoving ? INK_FAST_FRAME_INTERVAL_MS : proseIntervalMs;
          heightFrame = advanceFrameBudget(heightBudget, now, heightIntervalMs);
        }
      } else {
        heightBudget = null;
        s.lastFrame = null;
      }

      let proseFrame = null;
      if (!textAlreadyDone) {
        if (proseBudget !== null && lastProseIntervalMs !== 0 && lastProseIntervalMs !== proseIntervalMs) {
          proseBudget = { anchorMs: proseBudget.lastActualMs, lastActualMs: proseBudget.lastActualMs };
        }
        proseFrame = advanceFrameBudget(proseBudget, now, proseIntervalMs);
      } else {
        proseBudget = null;
        s.lastInkStepMs = null;
        lastProseIntervalMs = 0;
      }

      if (heightFrame === null && proseFrame === null) {
        s.rafId = globalThis.requestAnimationFrame(tick);
        return;
      }

      // FastDOM Read-Before-Write on Web: sample clean previous-frame geometry at
      // the top of rAF (ZERO forced synchronous reflow) on 30Hz prose ticks to keep
      // `measuredHeight` & the emergency visible-bottom safety floor fresh.
      if (
        Platform?.OS === "web" &&
        proseFrame !== null &&
        s.everStreamed &&
        !s.heightSettledAfterComplete &&
        s.measuredHeight > 0
      ) {
        const measured = measureWebVisibleBottom(innerDomRef.current);
        if (measured !== null) {
          if (measured.innerHeight > s.measuredHeight) {
            s.measuredHeight = measured.innerHeight;
          }
          s.visibleBottomHeight = measured.visibleBottom;
        }
      }

      let textDone = textAlreadyDone;
      const shouldStepProse = proseFrame !== null;
      if (proseFrame !== null) {
        proseBudget = proseFrame.state;
        const spedUpCadence = lastProseIntervalMs > proseIntervalMs;
        lastProseIntervalMs = proseIntervalMs;
        const rawInkDt =
          s.lastInkStepMs === null
            ? Math.min(34, proseIntervalMs)
            : Math.min(80, Math.max(1, now - s.lastInkStepMs));
        // When stepping up from calm 20Hz (50ms) to 30Hz (33.3ms) at burst onset,
        // cap the first step to the new cadence so acceleration never opens with a 1.5x lurch.
        const inkDt = spedUpCadence ? Math.min(rawInkDt, proseIntervalMs) : rawInkDt;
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
        const baseSettled = Math.max(
          s.settledFloor,
          Math.min(s.targetLen, Math.floor(s.cursorFloat - s.waveWidth)),
        );
        const advancedTails = stepTailWaves(s.tailWaves, baseSettled, s.cursorFloat, inkDt, s.waveWidth);
        s.tailWaves = advancedTails.tailWaves;
        s.settledFloor = advancedTails.settledFloor;
        textDone = s.cursorFloat >= s.targetLen + s.waveWidth - 0.05 && s.tailWaves.length === 0;
        if (textDone) {
          s.cursorFloat = s.targetLen + s.waveWidth;
          s.settledFloor = s.targetLen;
          s.tailWaves = [];
          s.rate = 0;
          if (s.isComplete) s.textSettledAfterComplete = true;
          proseBudget = null;
          s.lastInkStepMs = null;
          lastProseIntervalMs = 0;
        }
      }

      let heightDone = !heightActive;
      let heightVisiblyChanged = false;
      if (heightFrame !== null) {
        heightBudget = heightFrame.state;
        const hDt =
          s.lastFrame === null
            ? Math.min(34, INK_FAST_FRAME_INTERVAL_MS)
            : Math.min(80, Math.max(1, now - s.lastFrame));
        s.lastFrame = now;
        const stepTargetHeight = resolveTargetHeight(s);
        const sublineWindowActive = isSublineWindowActive(s);
        const hStep = stepLinearHeight(s.displayHeight, s.heightVel, stepTargetHeight, hDt, {
          rateCps: s.rate,
          visibleFloorHeight: s.visibleBottomHeight,
          predictedFloorHeight:
            s.sublineTargetActive && sublineWindowActive ? 0 : s.predictedBottomHeight,
        });
        s.displayHeight = hStep.height;
        s.heightVel = hStep.velocity;
        heightDone = hStep.settled;
        const nextRenderedHeight = quantizeNativeScrollHeight(
          s.displayHeight,
          s.lastRenderedHeight,
          stepTargetHeight,
          heightDone,
          Platform?.OS !== "web",
          roundToPhysicalPixel,
        );
        if (nextRenderedHeight !== s.lastRenderedHeight) {
          s.lastRenderedHeight = nextRenderedHeight;
          heightVisiblyChanged = true;
        }
      } else if (!heightActive) {
        // Re-evaluate target AFTER prose advancement: if cursor just reached `targetLen`
        // on complete and unlocked remaining natural height, keep `heightDone = false`
        // so the 60Hz linear glider chases smoothly instead of snapping!
        const idleTarget = resolveTargetHeight(s);
        if (idleTarget > s.displayHeight + SMOOTH_HEIGHT_EPSILON_PT) {
          heightDone = false;
        } else {
          s.displayHeight = idleTarget;
          if (idleTarget > 0) s.lastRenderedHeight = roundToPhysicalPixel(idleTarget);
          s.heightVel = 0;
        }
      }

      if (textDone && heightDone) {
        if (s.isComplete) {
          s.textSettledAfterComplete = true;
          s.heightSettledAfterComplete = true;
          resetHeightTracking(s);
        }
        s.lastFrame = null;
        s.lastInkStepMs = null;
        setFrameTick((v) => (v + 1) & 0x7fffffff);
        return;
      }
      if (shouldStepProse || heightVisiblyChanged) {
        setFrameTick((v) => (v + 1) & 0x7fffffff);
      }
      s.rafId = globalThis.requestAnimationFrame(tick);
    };

    s.lastFrame = null;
    s.lastInkStepMs = null;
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
  }, [s, needsLoop, appActive, targetLen, fullBlocks, layoutWake, isComplete, textNeedsLoop, parseStreaming]);

  const colors = theme?.colors;
  const foregroundColor = colors?.foreground ?? "#e5e5e5";
  const mutedColor = colors?.foregroundMuted ?? foregroundColor;
  const linkColor =
    (colors as { accentBright?: string; accent?: string } | undefined)?.accentBright ??
    (colors as { accent?: string } | undefined)?.accent ??
    foregroundColor;
  const surface1Color = colors?.surface1 ?? "rgba(128,128,128,0.10)";
  const surface2Color = colors?.surface2 ?? "rgba(128,128,128,0.16)";
  const borderColor = colors?.border ?? "rgba(128,128,128,0.25)";
  const paragraphGap = layout?.compact ? 12 : 16;
  const styleSig = `${foregroundColor}|${mutedColor}|${linkColor}|${surface1Color}|${surface2Color}|${borderColor}|${paragraphGap}|${isComplete ? 1 : 0}`;

  // Keep the outer clip height pinned throughout active streaming once the
  // first layout is measured so new wrapped lines or blocks never cause a
  // 1-frame overshoot jump before `onLayout` reports the taller inner height.
  // Release to natural unconstrained height once streaming and chase settle.
  // Inner view uses `position: "absolute"` while clipped so Yoga measures its
  // true unconstrained height without ever clamping against the outer height.
  const trackNativeFloor =
    s.everStreamed &&
    !s.heightSettledAfterComplete &&
    !reducedMotion &&
    hasRaf &&
    (!isComplete || textNeedsLoop || heightNeedsLoop);
  const keepHeightClip = trackNativeFloor && s.measuredHeight > 0;
  // Use the quantized `lastRenderedHeight` so commits never leak a sub-0.5pt
  // height delta to iOS `RCTScrollViewComponentView`.
  const clippedHeight = keepHeightClip
    ? s.lastRenderedHeight > 0
      ? s.lastRenderedHeight
      : roundToPhysicalPixel(s.displayHeight)
    : undefined;
  if (clippedHeight !== undefined && s.lastRenderedHeight === 0) {
    s.lastRenderedHeight = clippedHeight;
  }
  // Quantized (~80ms ahead) character stride for cached `linesRef` next-line prediction.
  const predictedAdvanceChars = trackNativeFloor
    ? Math.max(4, Math.min(28, Math.round(((s.rate > 0 ? s.rate : 42) * 0.08) / 4) * 4))
    : 0;

  const hasBodyStyleOverride =
    paddingVertical !== undefined ||
    paddingTop !== undefined ||
    paddingBottom !== undefined ||
    bodyStyle !== undefined;
  const resolvedNaturalBodyStyle = useMemo<ViewStyle>(() => {
    if (!hasBodyStyleOverride) return NATURAL_BODY_STYLE;
    const basePadV = paddingVertical !== undefined ? paddingVertical : ASSISTANT_PADDING_VERTICAL;
    return {
      ...bodyStyle,
      paddingVertical: basePadV,
      ...(paddingTop !== undefined ? { paddingTop } : null),
      ...(paddingBottom !== undefined ? { paddingBottom } : null),
    };
  }, [hasBodyStyleOverride, paddingVertical, paddingTop, paddingBottom, bodyStyle]);
  const resolvedClippedBodyStyle = useMemo<ViewStyle>(() => {
    if (!hasBodyStyleOverride) return CLIPPED_BODY_STYLE;
    return {
      ...resolvedNaturalBodyStyle,
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
    };
  }, [hasBodyStyleOverride, resolvedNaturalBodyStyle]);
  const outerStyle: ViewStyle | undefined =
    clippedHeight !== undefined
      ? containerStyle !== undefined
        ? { ...containerStyle, position: "relative", height: clippedHeight, overflow: "hidden" }
        : { position: "relative", height: clippedHeight, overflow: "hidden" }
      : containerStyle;

  return (
    <View testID={testID} style={outerStyle}>
      <View
        ref={innerDomRef}
        collapsable={false}
        style={clippedHeight !== undefined ? resolvedClippedBodyStyle : resolvedNaturalBodyStyle}
        onLayout={handleInnerLayout}
      >
        <ProseBlocksContent
          fullBlocks={fullBlocks}
          visibleCount={visibleCount}
          effectiveCursor={effectiveCursor}
          effectiveSettled={effectiveSettled}
          activeTailWaves={activeTailWaves}
          activeWaveWidth={activeWaveWidth}
          activeLookahead={activeLookahead}
          isComplete={isComplete}
          reducedMotion={reducedMotion}
          initialRawLen={s.initialRawLen}
          seenRich={s.seenRich}
          styleSig={styleSig}
          foregroundColor={foregroundColor}
          mutedColor={mutedColor}
          linkColor={linkColor}
          surface1Color={surface1Color}
          surface2Color={surface2Color}
          borderColor={borderColor}
          paragraphGap={paragraphGap}
          onNativeVisibleBottom={trackNativeFloor ? handleNativeVisibleBottom : undefined}
          allowSublineTarget={trailingAllowsSubline}
          allowWideParagraphLookahead={allowWideParagraphLookahead}
          predictedAdvanceChars={predictedAdvanceChars}
        />
      </View>
    </View>
  );
}

/**
 * Reusable streaming prose renderer for standalone messages and multi-segment
 * layouts (e.g. interleaved prose + GenUI segments with custom vertical padding).
 */
export function StreamingProseBody(props: StreamingProseBodyProps): ReactElement {
  return useStreamingProseElement(props);
}

export function StreamingAssistantMessage({
  item,
  agentId,
  timestamp,
  theme,
  layout,
  paddingVertical,
  paddingTop,
  paddingBottom,
  containerStyle,
  bodyStyle,
  testID = "assistant-message",
}: StreamingAssistantMessageProps): ReactElement {
  return useStreamingProseElement({
    text: item.data.text,
    phase: item.data.phase,
    messageId: item.data.messageId,
    agentId,
    timestamp,
    theme,
    layout,
    paddingVertical,
    paddingTop,
    paddingBottom,
    containerStyle,
    bodyStyle,
    testID,
  });
}
