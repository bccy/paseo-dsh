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
import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Animated, Easing, Platform, Text, View, type TextStyle } from "react-native";
import { useAppActive } from "./app-active";
import { claimCascadeDelay } from "./row-cascade";
import {
  INK_BLOOM_DURATION_MS,
  INK_BLOOM_MIN_ALPHA,
  INK_FRAME_INTERVAL_MS,
  INK_LOOKAHEAD_CHARS,
  INK_WAVE_WIDTH,
  buildWaveInkRuns,
  inkChromeAlpha,
  sanitizeStreamingMarkdownPrefix,
  selectVisibleWaveBlocks,
  splitStreamingMarkdownBlocks,
  stepRevealPacer,
  type InkAlphaRun,
  type InkBlockKind,
} from "./assistant-stream-blocks";
import { withAlpha } from "./tokens";

export interface AssistantStreamData {
  text: string;
  phase: "streaming" | "complete";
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

function renderAlphaRuns(runs: readonly InkAlphaRun[], baseColor: string) {
  if (runs.length === 0) return "";
  if (runs.length === 1 && runs[0]!.alpha >= 0.995) return runs[0]!.text;
  return runs.map((run, idx) => {
    if (run.alpha >= 0.995) return run.text;
    if (run.alpha <= INK_BLOOM_MIN_ALPHA) {
      return (
        <Text key={idx} style={{ color: "transparent" }}>
          {run.text}
        </Text>
      );
    }
    const tinted = withAlpha(baseColor, run.alpha);
    return (
      <Text key={idx} style={tinted !== "transparent" ? { color: tinted } : { opacity: run.alpha }}>
        {run.text}
      </Text>
    );
  });
}

interface InkBlockViewProps {
  kind: InkBlockKind;
  text: string;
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
  const content = runs === null ? text : renderAlphaRuns(runs, baseColor);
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
          {content}
        </Text>
      </View>
    );
  }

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
  const opacityRef = useRef<InstanceType<typeof Animated.Value> | null>(
    runNative ? new Animated.Value(INK_BLOOM_MIN_ALPHA) : null,
  );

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
  const targetLen = fullText.length;
  const reducedMotion = prefersReducedMotion();
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";

  const stateRef = useRef<{
    initialLen: number;
    leadDelayMs: number;
    delayPending: boolean;
    targetLen: number;
    prevTargetLen: number;
    isComplete: boolean;
    cursorFloat: number;
    settledFloor: number;
    rate: number;
    rafId: number | null;
    delayTimer: ReturnType<typeof setTimeout> | null;
    lastFrame: number;
    loopActive: boolean;
    seenRich: Set<number>;
  } | null>(null);

  if (stateRef.current === null) {
    const isFresh = !isComplete && !reducedMotion && hasRaf && targetLen <= 120;
    const initialLen = isFresh ? 0 : targetLen;
    const rowKey = `assistant:${timestamp instanceof Date ? timestamp.getTime() : String(timestamp)}`;
    const leadDelayMs = isFresh
      ? Math.min(ASSISTANT_CASCADE_MAX_DELAY_MS, claimCascadeDelay(agentId, rowKey))
      : 0;
    stateRef.current = {
      initialLen,
      leadDelayMs,
      delayPending: leadDelayMs > 0,
      targetLen,
      prevTargetLen: targetLen,
      isComplete,
      cursorFloat: isFresh ? 0 : targetLen + INK_WAVE_WIDTH,
      settledFloor: initialLen,
      rate: 0,
      rafId: null,
      delayTimer: null,
      lastFrame: 0,
      loopActive: false,
      seenRich: new Set<number>(),
    };
  }
  const s = stateRef.current;
  s.isComplete = isComplete;

  // Pause/growth protection (`inline-thinking.tsx`): never dim already-revealed text back down.
  if (targetLen !== s.prevTargetLen) {
    const prev = s.prevTargetLen;
    s.prevTargetLen = targetLen;
    s.targetLen = targetLen;
    if (targetLen < prev) {
      s.cursorFloat = Math.min(s.cursorFloat, targetLen + INK_WAVE_WIDTH);
      s.settledFloor = Math.min(s.settledFloor, targetLen);
      s.rate = 0;
    } else if (s.cursorFloat > prev) {
      s.settledFloor = Math.max(s.settledFloor, prev);
      s.cursorFloat = prev;
    }
  } else {
    s.targetLen = targetLen;
  }

  const [, setFrameTick] = useState<number>(0);
  const needsLoop =
    !reducedMotion && hasRaf && targetLen > 0 && s.cursorFloat < targetLen + INK_WAVE_WIDTH - 0.05;
  const appActive = useAppActive(needsLoop);
  s.loopActive = needsLoop && appActive;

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
      if (!appActive && s.cursorFloat < s.targetLen + INK_WAVE_WIDTH) {
        s.delayPending = false;
        s.cursorFloat = s.targetLen + INK_WAVE_WIDTH;
        s.settledFloor = s.targetLen;
        s.rate = 0;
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
      if (lastEmitAt !== 0 && now - lastEmitAt < INK_FRAME_INTERVAL_MS) {
        s.rafId = globalThis.requestAnimationFrame(tick);
        return;
      }
      const dt = s.lastFrame === 0 ? 33 : Math.max(1, now - s.lastFrame);
      s.lastFrame = now;

      const step = stepRevealPacer(s.cursorFloat, s.rate, s.targetLen, dt, s.isComplete, INK_WAVE_WIDTH);
      s.cursorFloat = step.cursorUtf16;
      s.rate = step.rateCps;

      if (step.cursorUtf16 >= s.targetLen + INK_WAVE_WIDTH - 0.05) {
        s.cursorFloat = s.targetLen + INK_WAVE_WIDTH;
        s.settledFloor = s.targetLen;
        s.rate = 0;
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
  }, [needsLoop, appActive, targetLen]);

  const effectiveCursor = reducedMotion || !hasRaf || !needsLoop ? Number.POSITIVE_INFINITY : s.cursorFloat;
  const effectiveSettled = reducedMotion || !hasRaf || !needsLoop ? targetLen : s.settledFloor;

  const fullBlocks = useMemo(
    () => (fullText.length === 0 ? [] : splitStreamingMarkdownBlocks(fullText)),
    [fullText],
  );
  const blocks = useMemo(
    () => selectVisibleWaveBlocks(fullBlocks, effectiveCursor, targetLen),
    [fullBlocks, effectiveCursor, targetLen],
  );

  const colors = theme?.colors;
  const foregroundColor = colors?.foreground ?? "#e5e5e5";
  const mutedColor = colors?.foregroundMuted ?? foregroundColor;
  const surface1Color = colors?.surface1 ?? "rgba(128,128,128,0.10)";
  const surface2Color = colors?.surface2 ?? "rgba(128,128,128,0.16)";
  const borderColor = colors?.border ?? "rgba(128,128,128,0.25)";
  const paragraphGap = layout?.compact ? 12 : 16;

  return (
    <View testID="assistant-message" style={{ paddingVertical: ASSISTANT_PADDING_VERTICAL }}>
      {blocks.map((block) => {
        const gapPx = block.gapBefore === "paragraph" ? paragraphGap : 0;
        const ink = block.ink;

        if (ink !== null) {
          if (ink.kind === "code" && ink.text.length === 0) return null;
          s.seenRich.add(block.startOffset);
          const isSettled =
            !Number.isFinite(effectiveCursor) ||
            ink.bodyEnd <= effectiveSettled ||
            effectiveCursor >= ink.bodyEnd + INK_WAVE_WIDTH;
          const runs = isSettled
            ? null
            : buildWaveInkRuns(
                ink.text,
                ink.bodyStart,
                effectiveCursor,
                effectiveSettled,
                INK_WAVE_WIDTH,
                INK_LOOKAHEAD_CHARS,
              );
          const chromeAlpha = isSettled
            ? 1
            : inkChromeAlpha(effectiveCursor, ink.bodyStart, ink.kind === "code" ? 10 : 14);

          return (
            <InkBlockView
              key={block.startOffset}
              kind={ink.kind}
              text={ink.text}
              runs={runs}
              selectable={isComplete && isSettled}
              marker={ink.marker ?? ""}
              chromeAlpha={chromeAlpha}
              level={ink.level ?? 1}
              gapPx={gapPx}
              foregroundColor={foregroundColor}
              mutedColor={mutedColor}
              surface1Color={surface1Color}
              surface2Color={surface2Color}
              borderColor={borderColor}
            />
          );
        }

        const seen = s.seenRich.has(block.startOffset);
        if (!seen) s.seenRich.add(block.startOffset);
        return (
          <RichMarkdownBlock
            key={block.startOffset}
            text={block.text}
            gapPx={gapPx}
            animate={!reducedMotion && !seen && block.startOffset >= s.initialLen}
            fallbackColor={foregroundColor}
          />
        );
      })}
    </View>
  );
}
