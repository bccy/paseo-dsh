/**
 * Tool-call-aligned left-to-right `rgba` ink-trail bloom renderer for live
 * streaming assistant replies — single-layer zero-ghosting & leaf-isolated 60fps.
 *
 * Architecture:
 * 1. **1:1 ink-trail bloom with `InlineToolCall` (`15` code points)**:
 *    - Uses a rock-steady `15`-char Hermite `rgba(...)` ink-fade curve (`0.04 -> 1.0`)
 *      across pure React Native `<Text>` / `<View>` primitives with strictly one
 *      visible layer during streaming (zero stacked overlays, zero per-frame
 *      height oscillation against Paseo's `LegendList` scroll).
 * 2. **Input-Buffer Decoupling + Leaf-Isolated 60fps Stage**:
 *    - High-frequency WebSocket token arrivals (`50–100/sec`) buffer into a ref
 *      and only re-tokenize Markdown when the cursor approaches within `72` code
 *      points of the tokenized frontier, every `140ms`, or on `phase === "complete"`.
 *    - `requestAnimationFrame` state lives strictly inside `<ActiveBloomStage>`,
 *      while all completed blocks freeze inside `memo(SettledBlocksList)` (`0`
 *      React renders and `0` Fiber diffs on 60fps frames).
 * 3. **Zero-flash, zero-ghosting off-screen `<Markdown>` handoff on completion**:
 *    - Once `phase === "complete"` and the ink-trail cursor finishes settling,
 *      unified `<Markdown>{text}</Markdown>` pre-warms off-screen (`left: -99999`,
 *      `width: "100%"`, `opacity: 0`, `collapsable={false}`), waits `onLayout` +
 *      1 `rAF`, and switches style in-place without unmounting.
 *
 * @module dsh-paseo/client/assistant-bloom
 */
import { useAgent, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  Animated,
  Easing,
  Platform,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type TextStyle,
} from "react-native";
import { useAppActive } from "./app-active";
import {
  readLiveBloomState,
  writeLiveBloomState,
  type LiveBloomState,
} from "./assistant-bloom-handoff";
import { normalizeRowTimestamp, yieldRowPulse } from "./newest";
import {
  BLOOM_HANDOFF_SPEED_BOOST,
  clearActiveBloom,
  markAgentLiveActivity,
  reportActiveBloom,
} from "./row-cascade";
import { STREAM_FRAME_INTERVAL_MS, buildInkTrailSegments } from "./stream-reveal";
import {
  ASSISTANT_BUFFER_MAX_HOLD_MS,
  ASSISTANT_INK_TRAIL_WIDTH,
  type AssistantBloomBlockPlan,
  type AssistantBloomListItem,
  type IndexedInlineRun,
  type InlineBloomKind,
  advanceAssistantInkCursor,
  buildStyledInkTrailSegments,
  countCodePoints,
  parseAssistantBloomBlock,
  shouldMergeToUnifiedMarkdown,
  shouldStartAssistantBloomFromZero,
  shouldTokenizeBufferedAssistantText,
  splitStableMarkdownBlocks,
} from "./thinking-text";
import { withAlpha } from "./tokens";

export interface AssistantBloomData {
  text: string;
  phase: "streaming" | "complete";
  bloomKey?: string;
}

const ROW_ENTRANCE_DURATION_MS = 220;
const UNIFIED_MERGE_FALLBACK_MS = 120;
const CASCADE_REPORT_THROTTLE_MS = 100;
const LIVE_ACTIVITY_HEARTBEAT_MS = 5_000;
/** ~60fps VSync emit interval (14ms avoids 15.9ms<16ms 60Hz jitter skips while capping 120Hz cleanly). */
const INK_EMIT_INTERVAL_MS = 14;
/** Number of settled lines per frozen `<StaticCodeChunk>` inside long streaming code blocks. */
const CODE_CHUNK_LINES = 16;

const ROOT_STYLE = { position: "relative" as const, paddingTop: 4, paddingBottom: 4 };
/**
 * Off-screen pre-warm box (`left: -99999`, `width: "100%"`, `opacity: 0`) so
 * `<Markdown>` lays out at exact 100% container width while physically impossible
 * to overlap or ghost over the visible text on any native or web compositor.
 */
const UNIFIED_PREWARM_STYLE = {
  position: "absolute" as const,
  top: 0,
  left: -99999,
  width: "100%" as const,
  paddingTop: 4,
  paddingBottom: 4,
  opacity: 0,
};

const MONO_FONT =
  Platform?.OS === "ios" ? "Menlo" : Platform?.OS === "android" ? "monospace" : "monospace";
const HAIRLINE_WIDTH =
  typeof StyleSheet?.hairlineWidth === "number" && StyleSheet.hairlineWidth > 0
    ? StyleSheet.hairlineWidth
    : 0.5;

interface BloomPalette {
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly accent: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
}

function isWebPlatform(): boolean {
  return Platform?.OS === "web";
}

function canUseNativeAnimated(): boolean {
  return (
    !isWebPlatform() &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated?.Value === "function" &&
    typeof Animated?.timing === "function"
  );
}

function prefersReducedMotion(): boolean {
  const win = (globalThis as Record<string, unknown>)["window"] as
    | { matchMedia?: (query: string) => { matches?: boolean } | null }
    | undefined;
  try {
    return win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === "function" ? perf.now() : Date.now();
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

/**
 * Apply true `rgba(...)` alpha multiplication so nested `<Text>` spans dissolve
 * natively on iOS `NSAttributedString` (where `style.opacity` is ignored),
 * Android, and Web — matching `renderInkTrailText` in `row-entrance.tsx`.
 */
function tintInkColor(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const rgbaMatch =
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/i.exec(color.trim());
  if (rgbaMatch !== null) {
    const baseA = Number.parseFloat(rgbaMatch[4]!);
    const nextA = Number.isFinite(baseA) ? Math.max(0, Math.min(1, baseA * clamped)) : clamped;
    return `rgba(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]}, ${Number(nextA.toFixed(3))})`;
  }
  return withAlpha(color, Number(clamped.toFixed(3)));
}

function inlineKindStyle(kind: InlineBloomKind, baseFontSize: number): TextStyle | undefined {
  switch (kind) {
    case "bold":
      return { fontWeight: "600" };
    case "italic":
      return { fontStyle: "italic" };
    case "boldItalic":
      return { fontWeight: "600", fontStyle: "italic" };
    case "code":
      return {
        fontFamily: MONO_FONT,
        fontSize: Math.max(12, baseFontSize - 1.5),
      };
    case "strike":
      return { textDecorationLine: "line-through" };
    case "link":
    case "plain":
    default:
      return undefined;
  }
}

function headingMetrics(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  baseFontSize: number,
): { fontSize: number; lineHeight: number } {
  const scale =
    level === 1 ? 1.32 : level === 2 ? 1.2 : level === 3 ? 1.1 : level === 4 ? 1.04 : 1.0;
  const fontSize = Math.round(baseFontSize * scale);
  const lineHeight = Math.round(fontSize * 1.38);
  return { fontSize, lineHeight };
}

function renderInlineRuns(
  runs: readonly IndexedInlineRun[],
  progressChars: number,
  settledFloor: number,
  palette: BloomPalette,
  baseFontSize: number,
  defaultColor: string,
  highlightColor: string,
): ReactNode {
  if (runs.length === 0) return null;
  const segments = buildStyledInkTrailSegments(
    runs,
    progressChars,
    ASSISTANT_INK_TRAIL_WIDTH,
    settledFloor,
  );
  if (segments.length === 0) return null;
  if (
    segments.length === 1 &&
    segments[0]!.alpha >= 1 &&
    segments[0]!.kind === "plain"
  ) {
    return segments[0]!.text;
  }

  return segments.map((seg, idx) => {
    const extra = inlineKindStyle(seg.kind, baseFontSize);
    const targetColor = seg.kind === "link" ? palette.accent : defaultColor;

    if (seg.alpha >= 1) {
      if (seg.kind === "plain" && targetColor === defaultColor) {
        return seg.text;
      }
      return (
        <Text
          key={idx}
          style={[
            extra,
            seg.kind === "link" ? { color: palette.accent } : undefined,
            seg.kind === "code" ? { backgroundColor: palette.surface2 } : undefined,
          ]}
        >
          {seg.text}
        </Text>
      );
    }

    if (seg.alpha <= 0.005) {
      return (
        <Text key={idx} style={[extra, { color: "transparent" }]}>
          {seg.text}
        </Text>
      );
    }

    const rawColor =
      seg.kind === "link"
        ? palette.accent
        : seg.highlight > 0
          ? highlightColor
          : targetColor;
    const segAlpha =
      seg.highlight === 1 && highlightColor !== targetColor
        ? Number((seg.alpha * 0.92).toFixed(3))
        : seg.alpha;
    const tinted = tintInkColor(rawColor, segAlpha);
    const codeBg =
      seg.kind === "code" ? tintInkColor(palette.surface2, segAlpha) : undefined;

    return (
      <Text
        key={idx}
        style={[
          extra,
          tinted !== "transparent" ? { color: tinted } : { opacity: segAlpha, color: rawColor },
          codeBg && codeBg !== "transparent" ? { backgroundColor: codeBg } : undefined,
        ]}
      >
        {seg.text}
      </Text>
    );
  });
}

function renderListMarkerTrail(
  marker: string,
  progressChars: number,
  settledFloor: number,
  palette: BloomPalette,
): ReactNode {
  if (!Number.isFinite(progressChars) || progressChars >= marker.length + ASSISTANT_INK_TRAIL_WIDTH) {
    return marker;
  }
  const segs = buildInkTrailSegments(
    marker,
    progressChars,
    ASSISTANT_INK_TRAIL_WIDTH,
    settledFloor,
  );
  if (segs.length === 0) return "";
  if (segs.length === 1 && segs[0]!.opacity >= 1 && segs[0]!.highlight === 0) {
    return segs[0]!.text;
  }
  return segs.map((seg, idx) => {
    if (seg.opacity >= 1 && seg.highlight === 0) return seg.text;
    const visualAlpha = Math.max(0.04, Math.min(1, (seg.opacity - 0.14) / 0.86));
    const rawColor = seg.highlight > 0 ? palette.foreground : palette.foregroundMuted;
    const tinted = tintInkColor(rawColor, visualAlpha);
    return (
      <Text
        key={idx}
        style={tinted !== "transparent" ? { color: tinted } : { opacity: visualAlpha }}
      >
        {seg.text}
      </Text>
    );
  });
}

interface StaticListItemProps {
  readonly item: AssistantBloomListItem;
  readonly palette: BloomPalette;
  readonly baseFontSize: number;
  readonly baseLineHeight: number;
}

const StaticListItem = memo(
  function StaticListItem({
    item,
    palette,
    baseFontSize,
    baseLineHeight,
  }: StaticListItemProps) {
    const bodyNode = renderInlineRuns(
      item.runs,
      Number.POSITIVE_INFINITY,
      item.bodyCpCount,
      palette,
      baseFontSize,
      palette.foreground,
      palette.foreground,
    );
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          paddingLeft: item.indent * 14,
        }}
      >
        <Text
          style={{
            color: palette.foregroundMuted,
            fontSize: baseFontSize,
            lineHeight: baseLineHeight,
            marginRight: 8,
            minWidth: item.marker === "•" ? 10 : 18,
          }}
        >
          {item.marker}
        </Text>
        <Text
          selectable
          style={{
            color: palette.foreground,
            fontSize: baseFontSize,
            lineHeight: baseLineHeight,
            flex: 1,
          }}
        >
          {bodyNode}
        </Text>
      </View>
    );
  },
  (prev, next) => {
    if (
      prev.palette !== next.palette ||
      prev.baseFontSize !== next.baseFontSize ||
      prev.baseLineHeight !== next.baseLineHeight ||
      prev.item.indent !== next.item.indent ||
      prev.item.marker !== next.item.marker ||
      prev.item.bodyCpCount !== next.item.bodyCpCount ||
      prev.item.runs.length !== next.item.runs.length
    ) {
      return false;
    }
    const len = prev.item.runs.length;
    if (len === 0) return true;
    return prev.item.runs[len - 1]!.text === next.item.runs[len - 1]!.text;
  },
);

interface StaticCodeChunkProps {
  readonly text: string;
  readonly color: string;
  readonly fontSize: number;
  readonly lineHeight: number;
}

const StaticCodeChunk = memo(function StaticCodeChunk({
  text,
  color,
  fontSize,
  lineHeight,
}: StaticCodeChunkProps) {
  return (
    <Text
      selectable
      style={{
        color,
        fontFamily: MONO_FONT,
        fontSize,
        lineHeight,
      }}
    >
      {text}
    </Text>
  );
});

function findExactCpIndex(cpOffsets: readonly number[], utf16Pos: number): number {
  let lo = 0;
  let hi = cpOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = cpOffsets[mid]!;
    if (val === utf16Pos) return mid;
    if (val < utf16Pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo;
}

interface BlockRenderProps {
  readonly plan: AssistantBloomBlockPlan;
  readonly localProgress: number;
  readonly localSettledFloor: number;
  readonly palette: BloomPalette;
  readonly baseFontSize: number;
  readonly baseLineHeight: number;
}

function renderBloomBlockContent({
  plan,
  localProgress,
  localSettledFloor,
  palette,
  baseFontSize,
  baseLineHeight,
}: BlockRenderProps): ReactNode {
  const proseBase: TextStyle = {
    color: palette.foreground,
    fontSize: baseFontSize,
    lineHeight: baseLineHeight,
  };

  switch (plan.kind) {
    case "hr": {
      const hrAlpha = Number.isFinite(localProgress)
        ? Math.max(
            0.08,
            Math.min(1, localProgress / Math.max(1, ASSISTANT_INK_TRAIL_WIDTH * 0.5)),
          )
        : 1;
      const borderTint = tintInkColor(palette.border, hrAlpha);
      return (
        <View
          style={{
            height: HAIRLINE_WIDTH,
            backgroundColor: borderTint !== "transparent" ? borderTint : palette.border,
            opacity: borderTint !== "transparent" ? 1 : hrAlpha,
            marginVertical: 4,
          }}
        />
      );
    }

    case "heading": {
      if (plan.cpCount === 0) return null;
      const { fontSize, lineHeight } = headingMetrics(plan.level, baseFontSize);
      const content = renderInlineRuns(
        plan.runs,
        localProgress,
        localSettledFloor,
        palette,
        fontSize,
        palette.foreground,
        palette.foreground,
      );
      if (content === null) return null;
      return (
        <Text
          selectable
          style={{
            color: palette.foreground,
            fontSize,
            lineHeight,
            fontWeight: "700",
          }}
        >
          {content}
        </Text>
      );
    }

    case "blockquote": {
      if (plan.cpCount === 0) return null;
      const content = renderInlineRuns(
        plan.runs,
        localProgress,
        localSettledFloor,
        palette,
        baseFontSize,
        palette.foregroundMuted,
        palette.foreground,
      );
      if (content === null) return null;
      return (
        <View
          style={{
            borderLeftWidth: 2.5,
            borderLeftColor: palette.border,
            paddingLeft: 10,
          }}
        >
          <Text
            selectable
            style={{
              color: palette.foregroundMuted,
              fontSize: baseFontSize,
              lineHeight: baseLineHeight,
            }}
          >
            {content}
          </Text>
        </View>
      );
    }

    case "list": {
      const rows: ReactNode[] = [];
      for (let idx = 0; idx < plan.items.length; idx += 1) {
        const item = plan.items[idx]!;
        if (Number.isFinite(localProgress) && localProgress <= item.markerStartCp && idx > 0) {
          break;
        }
        const itemEndCp = item.bodyStartCp + item.bodyCpCount;
        const itemSettled =
          !Number.isFinite(localProgress) ||
          localProgress >= itemEndCp + ASSISTANT_INK_TRAIL_WIDTH ||
          localSettledFloor >= itemEndCp;
        if (itemSettled) {
          rows.push(
            <StaticListItem
              key={idx}
              item={item}
              palette={palette}
              baseFontSize={baseFontSize}
              baseLineHeight={baseLineHeight}
            />,
          );
          continue;
        }
        const markerProg = localProgress - item.markerStartCp;
        if (markerProg <= 0) continue;
        const markerFloor = Math.max(0, localSettledFloor - item.markerStartCp);
        const bodyProg = localProgress - item.bodyStartCp;
        const bodyFloor = Math.max(0, localSettledFloor - item.bodyStartCp);

        const bodyNode =
          bodyProg > 0
            ? renderInlineRuns(
                item.runs,
                bodyProg,
                bodyFloor,
                palette,
                baseFontSize,
                palette.foreground,
                palette.foreground,
              )
            : null;

        rows.push(
          <View
            key={idx}
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              paddingLeft: item.indent * 14,
            }}
          >
            <Text
              style={{
                color: palette.foregroundMuted,
                fontSize: baseFontSize,
                lineHeight: baseLineHeight,
                marginRight: 8,
                minWidth: item.marker === "•" ? 10 : 18,
              }}
            >
              {renderListMarkerTrail(item.marker, markerProg, markerFloor, palette)}
            </Text>
            <Text selectable style={[proseBase, { flex: 1 }]}>
              {bodyNode}
            </Text>
          </View>,
        );
      }
      if (rows.length === 0) return null;
      return <View style={{ gap: 4 }}>{rows}</View>;
    }

    case "code":
    case "table": {
      const codeFontSize = Math.max(12, baseFontSize - 2);
      const codeLineHeight = Math.round(codeFontSize * 1.5);
      const singleRun = plan.runs.length === 1 ? plan.runs[0]! : undefined;
      const frozenChunks: string[] = [];
      let tailRuns: readonly IndexedInlineRun[] = plan.runs;
      let tailProgress = localProgress;
      let tailFloor = localSettledFloor;

      if (
        singleRun !== undefined &&
        Number.isFinite(localProgress) &&
        singleRun.cpCount > 240
      ) {
        const settledCp = Math.min(
          singleRun.cpCount,
          Math.max(localSettledFloor, Math.floor(localProgress - ASSISTANT_INK_TRAIL_WIDTH)),
        );
        if (settledCp > 160) {
          const settledUtf16 = singleRun.cpOffsets[settledCp]!;
          let lineCount = 0;
          let chunkStart = 0;
          let nl = singleRun.text.indexOf("\n", 0);
          while (nl !== -1 && nl < settledUtf16) {
            lineCount += 1;
            if (lineCount === CODE_CHUNK_LINES) {
              frozenChunks.push(singleRun.text.slice(chunkStart, nl));
              chunkStart = nl + 1;
              lineCount = 0;
            }
            nl = singleRun.text.indexOf("\n", nl + 1);
          }
          if (frozenChunks.length > 0) {
            const cutCp = findExactCpIndex(singleRun.cpOffsets, chunkStart);
            const remText = singleRun.text.slice(chunkStart);
            const remOffsets = singleRun.cpOffsets.slice(cutCp).map((v) => v - chunkStart);
            tailRuns =
              remOffsets.length > 1
                ? [
                    {
                      text: remText,
                      kind: singleRun.kind,
                      startCp: 0,
                      cpCount: remOffsets.length - 1,
                      cpOffsets: remOffsets,
                    },
                  ]
                : [];
            tailProgress = Math.max(0, localProgress - cutCp);
            tailFloor = Math.max(0, localSettledFloor - cutCp);
          }
        }
      }

      const content =
        tailRuns.length > 0
          ? renderInlineRuns(
              tailRuns,
              tailProgress,
              tailFloor,
              palette,
              codeFontSize,
              palette.foreground,
              palette.foreground,
            )
          : null;
      if (frozenChunks.length === 0 && content === null && plan.lang === "") return null;
      return (
        <View
          style={{
            backgroundColor: palette.surface1,
            borderColor: palette.border,
            borderWidth: HAIRLINE_WIDTH,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
          }}
        >
          {plan.kind === "code" && plan.lang !== "" ? (
            <Text
              style={{
                color: palette.foregroundMuted,
                fontFamily: MONO_FONT,
                fontSize: 11,
                lineHeight: 15,
                marginBottom: frozenChunks.length > 0 || content !== null ? 6 : 0,
              }}
            >
              {plan.lang}
            </Text>
          ) : null}
          {frozenChunks.map((chunk, cIdx) => (
            <StaticCodeChunk
              key={cIdx}
              text={chunk}
              color={palette.foreground}
              fontSize={codeFontSize}
              lineHeight={codeLineHeight}
            />
          ))}
          {content !== null ? (
            <Text
              selectable
              style={{
                color: palette.foreground,
                fontFamily: MONO_FONT,
                fontSize: codeFontSize,
                lineHeight: codeLineHeight,
              }}
            >
              {content}
            </Text>
          ) : null}
        </View>
      );
    }

    case "paragraph":
    default: {
      if (plan.cpCount === 0) return null;
      const content = renderInlineRuns(
        plan.runs,
        localProgress,
        localSettledFloor,
        palette,
        baseFontSize,
        palette.foreground,
        palette.foreground,
      );
      if (content === null) return null;
      return (
        <Text selectable style={proseBase}>
          {content}
        </Text>
      );
    }
  }
}

interface StaticAssistantBlockProps {
  readonly plan: AssistantBloomBlockPlan;
  readonly palette: BloomPalette;
  readonly baseFontSize: number;
  readonly baseLineHeight: number;
}

const StaticAssistantBlock = memo(function StaticAssistantBlock({
  plan,
  palette,
  baseFontSize,
  baseLineHeight,
}: StaticAssistantBlockProps) {
  return (
    <View>
      {renderBloomBlockContent({
        plan,
        localProgress: Number.POSITIVE_INFINITY,
        localSettledFloor: plan.cpCount,
        palette,
        baseFontSize,
        baseLineHeight,
      })}
    </View>
  );
});

interface IndexedBlockPlan {
  readonly raw: string;
  readonly plan: AssistantBloomBlockPlan;
  readonly startCp: number;
  readonly cpCount: number;
}

interface SettledBlocksListProps {
  readonly indexedPlans: readonly IndexedBlockPlan[];
  readonly count: number;
  readonly epoch: number;
  readonly palette: BloomPalette;
  readonly baseFontSize: number;
  readonly baseLineHeight: number;
  readonly blockGap: number;
}

/**
 * Freezes all fully settled leading blocks behind a single `React.memo` boundary:
 * while `<ActiveBloomStage>` ticks at 60fps on the trailing block, React skips
 * rendering and diffing the entire settled list (`O(0)` Fiber work per frame).
 */
const SettledBlocksList = memo(
  function SettledBlocksList({
    indexedPlans,
    count,
    epoch,
    palette,
    baseFontSize,
    baseLineHeight,
    blockGap,
  }: SettledBlocksListProps) {
    if (count <= 0) return null;
    const nodes: ReactNode[] = [];
    const end = Math.min(count, indexedPlans.length);
    for (let i = 0; i < end; i += 1) {
      nodes.push(
        <StaticAssistantBlock
          key={`${epoch}:${i}`}
          plan={indexedPlans[i]!.plan}
          palette={palette}
          baseFontSize={baseFontSize}
          baseLineHeight={baseLineHeight}
        />,
      );
    }
    return <View style={{ gap: blockGap }}>{nodes}</View>;
  },
  (prev, next) => {
    if (
      prev.count !== next.count ||
      prev.epoch !== next.epoch ||
      prev.palette !== next.palette ||
      prev.baseFontSize !== next.baseFontSize ||
      prev.baseLineHeight !== next.baseLineHeight ||
      prev.blockGap !== next.blockGap
    ) {
      return false;
    }
    for (let i = 0; i < next.count; i += 1) {
      if (prev.indexedPlans[i]?.plan !== next.indexedPlans[i]?.plan) return false;
    }
    return true;
  },
);

interface ActiveBloomStageProps {
  readonly indexedPlans: readonly IndexedBlockPlan[];
  readonly closedCount: number;
  readonly committedTotalCp: number;
  readonly cursorRef: MutableRefObject<number>;
  readonly settledFloorRef: MutableRefObject<number>;
  readonly velocityRef: MutableRefObject<number>;
  readonly revealedBlocksRef: MutableRefObject<Set<number>>;
  readonly phase: "streaming" | "complete";
  readonly epoch: number;
  readonly rowIdentity: string;
  readonly agentId: string | undefined;
  readonly palette: BloomPalette;
  readonly baseFontSize: number;
  readonly baseLineHeight: number;
  readonly blockGap: number;
  readonly onPullBufferedText: () => boolean;
  readonly onSyncState: () => void;
  readonly onBloomSettledChange: (settled: boolean) => void;
}

/**
 * Leaf-isolated 60fps stage: owns `requestAnimationFrame` on the single active
 * trailing block so parent `AssistantMessageBloom` and settled blocks above
 * never re-render on animation frames.
 */
const ActiveBloomStage = memo(function ActiveBloomStage({
  indexedPlans,
  closedCount,
  committedTotalCp,
  cursorRef,
  settledFloorRef,
  velocityRef,
  revealedBlocksRef,
  phase,
  epoch,
  rowIdentity,
  agentId,
  palette,
  baseFontSize,
  baseLineHeight,
  blockGap,
  onPullBufferedText,
  onSyncState,
  onBloomSettledChange,
}: ActiveBloomStageProps) {
  const [, setTick] = useState<number>(0);

  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const handoffBoostRef = useRef<boolean>(false);
  const lastCascadeReportAtRef = useRef<number>(0);
  const lastLiveActivityAtRef = useRef<number>(0);

  const prevRowIdentityRef = useRef<string>(rowIdentity);
  if (prevRowIdentityRef.current !== rowIdentity) {
    prevRowIdentityRef.current = rowIdentity;
    handoffBoostRef.current = false;
  }

  const cursorNeedsAnim =
    committedTotalCp > 0 &&
    cursorRef.current < committedTotalCp + ASSISTANT_INK_TRAIL_WIDTH - 0.02;
  const appActive = useAppActive(cursorNeedsAnim);

  const phaseRef = useRef<"streaming" | "complete">(phase);
  phaseRef.current = phase;
  const agentIdRef = useRef<string | undefined>(agentId);
  agentIdRef.current = agentId;
  const committedTotalCpRef = useRef<number>(committedTotalCp);
  committedTotalCpRef.current = committedTotalCp;
  const pullRef = useRef(onPullBufferedText);
  pullRef.current = onPullBufferedText;
  const syncRef = useRef(onSyncState);
  syncRef.current = onSyncState;
  const settledCbRef = useRef(onBloomSettledChange);
  settledCbRef.current = onBloomSettledChange;

  const cursorNeedsAnimRef = useRef<boolean>(cursorNeedsAnim);
  cursorNeedsAnimRef.current = cursorNeedsAnim;
  const appActiveRef = useRef<boolean>(appActive);
  appActiveRef.current = appActive;

  useEffect(() => {
    settledCbRef.current(!cursorNeedsAnim);
  }, [cursorNeedsAnim]);

  useEffect(() => {
    if (!cursorNeedsAnim) {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      handoffBoostRef.current = false;
      if (phaseRef.current !== "streaming") {
        clearActiveBloom(agentIdRef.current);
      }
      syncRef.current();
      return;
    }

    if (!appActive) {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = 0;
      syncRef.current();
      return;
    }

    const onSuccessorWaiting = () => {
      handoffBoostRef.current = true;
    };

    const publishCascade = (wallNow: number) => {
      if (wallNow - lastCascadeReportAtRef.current >= CASCADE_REPORT_THROTTLE_MS) {
        lastCascadeReportAtRef.current = wallNow;
        const remCp = Math.max(
          0,
          committedTotalCpRef.current + ASSISTANT_INK_TRAIL_WIDTH - cursorRef.current,
        );
        const speed = Math.max(55, velocityRef.current);
        const estMs = Math.min(400, Math.max(80, (remCp / speed) * 1000));
        reportActiveBloom(agentIdRef.current, estMs, onSuccessorWaiting, wallNow);
      }
      if (wallNow - lastLiveActivityAtRef.current >= LIVE_ACTIVITY_HEARTBEAT_MS) {
        lastLiveActivityAtRef.current = wallNow;
        markAgentLiveActivity(agentIdRef.current, wallNow);
      }
    };

    publishCascade(Date.now());
    if (rafRef.current !== null) return;

    let lastEmitAt = 0;
    const tick = (frameNow: number) => {
      rafRef.current = null;
      if (!cursorNeedsAnimRef.current || !appActiveRef.current) {
        lastFrameRef.current = 0;
        return;
      }
      const now = frameNow > 0 ? frameNow : nowMs();
      // Skip non-emit VSync frames (e.g. odd frames on 120Hz ProMotion displays)
      // before advancing cursor or allocating state snapshots, preserving full dt
      // for the next emitted frame.
      if (lastEmitAt !== 0 && now - lastEmitAt < INK_EMIT_INTERVAL_MS) {
        rafRef.current = globalThis.requestAnimationFrame(tick);
        return;
      }
      const rawDt =
        lastFrameRef.current === 0
          ? STREAM_FRAME_INTERVAL_MS
          : Math.max(1, now - lastFrameRef.current);
      lastFrameRef.current = now;

      // Replenish tokenized Markdown buffer before cursor approaches low-water mark
      if (committedTotalCpRef.current - cursorRef.current < 72) {
        pullRef.current();
      }

      const step = advanceAssistantInkCursor({
        current: cursorRef.current,
        target: committedTotalCpRef.current,
        velocity: velocityRef.current,
        dtMs: rawDt,
        phase: phaseRef.current,
        speedBoost: handoffBoostRef.current ? BLOOM_HANDOFF_SPEED_BOOST : 1,
        trailWidth: ASSISTANT_INK_TRAIL_WIDTH,
      });
      cursorRef.current = step.cursor;
      velocityRef.current = step.velocity;

      if (step.settled) {
        // Check once more if raw buffered tokens arrived right as we reached `committedTotalCp`
        if (pullRef.current()) {
          rafRef.current = globalThis.requestAnimationFrame(tick);
          return;
        }
        settledFloorRef.current = committedTotalCpRef.current;
        lastFrameRef.current = 0;
        handoffBoostRef.current = false;
        if (phaseRef.current !== "streaming") {
          clearActiveBloom(agentIdRef.current);
        }
        syncRef.current();
        settledCbRef.current(true);
        setTick((v) => (v + 1) & 0x7fffffff);
        return;
      }

      publishCascade(Date.now());
      syncRef.current();
      lastEmitAt = now;
      setTick((v) => (v + 1) & 0x7fffffff);
      rafRef.current = globalThis.requestAnimationFrame(tick);
    };

    lastFrameRef.current = 0;
    rafRef.current = globalThis.requestAnimationFrame(tick);
  }, [cursorNeedsAnim, appActive, rowIdentity]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      clearActiveBloom(agentIdRef.current);
      syncRef.current();
    };
  }, []);

  const cursor = cursorRef.current;
  const settledFloor = settledFloorRef.current;

  let frozenCount = 0;
  while (frozenCount < closedCount && frozenCount < indexedPlans.length) {
    const entry = indexedPlans[frozenCount]!;
    const blockEnd = entry.startCp + entry.cpCount;
    if (cursor >= blockEnd + ASSISTANT_INK_TRAIL_WIDTH || settledFloor >= blockEnd) {
      revealedBlocksRef.current.add(frozenCount);
      frozenCount += 1;
    } else {
      break;
    }
  }

  const activeNodes: ReactNode[] = [];
  for (let i = frozenCount; i < indexedPlans.length; i += 1) {
    const entry = indexedPlans[i]!;
    if (entry.startCp > cursor && i > 0) break;

    const localProgress = Math.max(0, cursor - entry.startCp);
    const localSettledFloor = Math.max(0, settledFloor - entry.startCp);
    const content = renderBloomBlockContent({
      plan: entry.plan,
      localProgress,
      localSettledFloor,
      palette,
      baseFontSize,
      baseLineHeight,
    });
    if (content !== null) {
      activeNodes.push(<View key={`${epoch}:${i}`}>{content}</View>);
    }
  }

  return (
    <View style={ROOT_STYLE}>
      <View key={`${epoch}:blocks`} style={{ gap: blockGap }}>
        <SettledBlocksList
          indexedPlans={indexedPlans}
          count={frozenCount}
          epoch={epoch}
          palette={palette}
          baseFontSize={baseFontSize}
          baseLineHeight={baseLineHeight}
          blockGap={blockGap}
        />
        {activeNodes}
      </View>
    </View>
  );
});

export function AssistantMessageBloom({
  theme,
  layout,
  agentId,
  timestamp,
  item,
}: PluginTimelineItemProps<AssistantBloomData>) {
  const { text, phase, bloomKey } = item.data;
  // Match Paseo `density.blockGap = { xs: 12, md: 16 }` (`styles/density.ts:33`).
  const blockGap = layout.compact ? 12 : 16;
  const baseFontSize = isWebPlatform() ? 14 : 15;
  const baseLineHeight = 22;

  const agentStatus = useAgent(agentId ?? "", (snapshot) => snapshot.status);
  const hasRaf =
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function";
  const reducedMotion = prefersReducedMotion();

  const rowAt = normalizeRowTimestamp(timestamp);
  const rowIdentity = bloomKey ? `${agentId ?? ""}\0${bloomKey}` : `${agentId ?? ""}\0${rowAt}`;

  const rawTotalCp = useMemo(() => (text.length <= 256 ? countCodePoints(text) : 256), [text]);
  const persisted = readLiveBloomState(bloomKey);
  const initialCanBloom =
    hasRaf &&
    !reducedMotion &&
    (persisted !== undefined
      ? persisted.everStreamed
      : shouldStartAssistantBloomFromZero({
          phase,
          totalCp: rawTotalCp,
          agentStatus,
        }));

  const prevIdentityRef = useRef<string>(rowIdentity);
  const instanceEpochRef = useRef<number>(0);
  const prevTextRef = useRef<string>(text);
  const everStreamedRef = useRef<boolean>(initialCanBloom);
  const cursorRef = useRef<number>(
    persisted !== undefined
      ? persisted.cursor
      : initialCanBloom
        ? 0
        : Number.POSITIVE_INFINITY,
  );
  const settledFloorRef = useRef<number>(
    persisted !== undefined ? persisted.settledFloor : initialCanBloom ? 0 : Number.POSITIVE_INFINITY,
  );
  const velocityRef = useRef<number>(persisted !== undefined ? persisted.velocity : 0);
  const revealedBlocksRef = useRef<Set<number>>(
    persisted !== undefined ? persisted.revealedBlocks : new Set<number>(),
  );
  const unifiedSettledRef = useRef<boolean>(
    persisted !== undefined ? persisted.unifiedSettled : false,
  );

  // Buffered Markdown feed: decouples 50–100 Hz WebSocket token pushes from
  // `splitStableMarkdownBlocks` + `parseAssistantBloomBlock` on the main thread.
  const latestRawTextRef = useRef<string>(text);
  latestRawTextRef.current = text;
  const [committedText, setCommittedText] = useState<string>(text);
  const committedTextRef = useRef<string>(committedText);
  committedTextRef.current = committedText;
  const committedTotalCpRef = useRef<number>(0);
  const lastCommitAtRef = useRef<number>(Date.now());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [bloomSettled, setBloomSettled] = useState<boolean>(!initialCanBloom);
  const [unifiedReady, setUnifiedReady] = useState<boolean>(unifiedSettledRef.current);
  const mountedAlreadyUnifiedRef = useRef<boolean>(
    !initialCanBloom || (persisted?.unifiedSettled === true && phase === "complete"),
  );
  const unifiedSwapRafRef = useRef<number | null>(null);

  const nativeAnim = canUseNativeAnimated();
  const mountFadeRef = useRef<InstanceType<typeof Animated.Value> | null>(null);
  const shouldFadeContainerRef = useRef<boolean>(
    initialCanBloom && persisted === undefined && cursorRef.current === 0,
  );
  if (nativeAnim && shouldFadeContainerRef.current && mountFadeRef.current === null) {
    mountFadeRef.current = new Animated.Value(0);
  }

  useEffect(() => {
    if (!nativeAnim || !shouldFadeContainerRef.current || !mountFadeRef.current) return;
    const easing =
      typeof Easing?.out === "function" && Easing?.cubic ? Easing.out(Easing.cubic) : undefined;
    const anim = Animated.timing(mountFadeRef.current, {
      toValue: 1,
      duration: ROW_ENTRANCE_DURATION_MS,
      useNativeDriver: true,
      ...(easing !== undefined ? { easing } : {}),
    });
    anim.start();
    return () => {
      anim.stop();
    };
  }, [nativeAnim]);

  const blockCacheRef = useRef<Map<number, { raw: string; plan: AssistantBloomBlockPlan }>>(
    new Map(),
  );

  if (prevIdentityRef.current !== rowIdentity) {
    const isContinuation =
      everStreamedRef.current &&
      prevTextRef.current.length > 0 &&
      text.startsWith(prevTextRef.current);
    prevIdentityRef.current = rowIdentity;
    if (!isContinuation) {
      instanceEpochRef.current += 1;
      blockCacheRef.current.clear();
      const nextPersisted = readLiveBloomState(bloomKey);
      if (nextPersisted !== undefined) {
        everStreamedRef.current = nextPersisted.everStreamed && hasRaf && !reducedMotion;
        cursorRef.current = nextPersisted.cursor;
        settledFloorRef.current = nextPersisted.settledFloor;
        velocityRef.current = nextPersisted.velocity;
        revealedBlocksRef.current = nextPersisted.revealedBlocks;
        unifiedSettledRef.current = nextPersisted.unifiedSettled;
        mountedAlreadyUnifiedRef.current =
          !everStreamedRef.current || (nextPersisted.unifiedSettled && phase === "complete");
      } else {
        const fresh =
          hasRaf &&
          !reducedMotion &&
          shouldStartAssistantBloomFromZero({
            phase,
            totalCp: rawTotalCp,
            agentStatus,
          });
        everStreamedRef.current = fresh;
        cursorRef.current = fresh ? 0 : Number.POSITIVE_INFINITY;
        settledFloorRef.current = fresh ? 0 : Number.POSITIVE_INFINITY;
        velocityRef.current = 0;
        revealedBlocksRef.current = new Set<number>();
        unifiedSettledRef.current = false;
        mountedAlreadyUnifiedRef.current = !fresh;
      }
    }
  } else if (text !== prevTextRef.current) {
    const prevText = prevTextRef.current;
    const prevVisibleTotal = committedTotalCpRef.current;
    if (hasRaf && !reducedMotion && (phase === "streaming" || text.length > prevText.length)) {
      if (!everStreamedRef.current) {
        everStreamedRef.current = true;
        settledFloorRef.current = prevVisibleTotal;
        cursorRef.current = prevVisibleTotal;
        velocityRef.current = 0;
      } else if (text.startsWith(prevText)) {
        if (cursorRef.current > prevVisibleTotal) {
          settledFloorRef.current = Math.max(settledFloorRef.current, prevVisibleTotal);
          cursorRef.current = prevVisibleTotal;
        }
      } else {
        const commonUtf16 = commonUtf16PrefixLength(prevText, text);
        const commonCp = countCodePoints(text.slice(0, commonUtf16));
        settledFloorRef.current = Math.min(settledFloorRef.current, commonCp);
        if (cursorRef.current > commonCp) {
          settledFloorRef.current = Math.max(settledFloorRef.current, commonCp);
          cursorRef.current = commonCp;
        }
      }
      unifiedSettledRef.current = false;
      mountedAlreadyUnifiedRef.current = false;
    } else if (!everStreamedRef.current) {
      cursorRef.current = Number.POSITIVE_INFINITY;
      settledFloorRef.current = Number.POSITIVE_INFINITY;
    }
  }
  prevTextRef.current = text;

  const everStreamed = everStreamedRef.current;

  const mustSyncImmediate =
    !everStreamed ||
    phase === "complete" ||
    committedText === "" ||
    !text.startsWith(committedText);
  const effectiveTokenizedText = mustSyncImmediate ? text : committedText;

  const rawSplit = useMemo(
    () => splitStableMarkdownBlocks(effectiveTokenizedText),
    [effectiveTokenizedText],
  );
  const { indexedPlans, committedTotalCp } = useMemo(() => {
    const cache = blockCacheRef.current;
    const allRaws =
      rawSplit.activeBlock !== ""
        ? [...rawSplit.settledBlocks, rawSplit.activeBlock]
        : [...rawSplit.settledBlocks];
    const out: IndexedBlockPlan[] = [];
    let cpOffset = 0;
    for (let i = 0; i < allRaws.length; i += 1) {
      const raw = allRaws[i]!;
      const hit = cache.get(i);
      let plan: AssistantBloomBlockPlan;
      if (hit !== undefined && hit.raw === raw) {
        plan = hit.plan;
      } else {
        plan = parseAssistantBloomBlock(raw);
        cache.set(i, { raw, plan });
      }
      out.push({ raw, plan, startCp: cpOffset, cpCount: plan.cpCount });
      cpOffset += plan.cpCount;
    }
    if (cache.size > allRaws.length + 4) {
      for (const k of cache.keys()) {
        if (k >= allRaws.length) cache.delete(k);
      }
    }
    return { indexedPlans: out, committedTotalCp: cpOffset };
  }, [rawSplit]);
  committedTotalCpRef.current = committedTotalCp;

  useEffect(() => {
    const now = Date.now();
    if (
      !everStreamed ||
      shouldTokenizeBufferedAssistantText({
        committedText: committedTextRef.current,
        nextText: text,
        phase,
        cursorCp: cursorRef.current,
        committedTotalCp: committedTotalCpRef.current,
        elapsedSinceCommitMs: now - lastCommitAtRef.current,
      })
    ) {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (committedTextRef.current !== text) {
        lastCommitAtRef.current = now;
        committedTextRef.current = text;
        setCommittedText(text);
      }
      return;
    }

    if (flushTimerRef.current === null) {
      const waitMs = Math.max(16, ASSISTANT_BUFFER_MAX_HOLD_MS - (now - lastCommitAtRef.current));
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        const latest = latestRawTextRef.current;
        if (committedTextRef.current !== latest) {
          lastCommitAtRef.current = Date.now();
          committedTextRef.current = latest;
          setCommittedText(latest);
        }
      }, waitMs);
    }
  }, [text, phase, everStreamed, rowIdentity]);

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, []);

  const pullBufferedText = useCallback((): boolean => {
    const latest = latestRawTextRef.current;
    if (committedTextRef.current === latest) return false;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    lastCommitAtRef.current = Date.now();
    committedTextRef.current = latest;
    setCommittedText(latest);
    return true;
  }, []);

  const syncState = useCallback(() => {
    if (!bloomKey) return;
    const state: LiveBloomState = {
      everStreamed: everStreamedRef.current,
      cursor: cursorRef.current,
      settledFloor: settledFloorRef.current,
      velocity: velocityRef.current,
      unifiedSettled: unifiedSettledRef.current,
      pulseYielded: yieldedPulseRowRef.current === rowIdentity,
      revealedBlocks: revealedBlocksRef.current,
    };
    writeLiveBloomState(bloomKey, state);
  }, [bloomKey, rowIdentity]);

  const handleBloomSettledChange = useCallback((settled: boolean) => {
    setBloomSettled((prev) => (prev === settled ? prev : settled));
  }, []);

  const yieldedPulseRowRef = useRef<string | null>(
    persisted?.pulseYielded ? rowIdentity : null,
  );

  useEffect(() => {
    if (phase === "streaming" && everStreamed) {
      markAgentLiveActivity(agentId, Date.now());
      if (yieldedPulseRowRef.current !== rowIdentity) {
        yieldedPulseRowRef.current = rowIdentity;
        syncState();
        yieldRowPulse(agentId, rowAt);
      }
      setBloomSettled(false);
    }
  }, [agentId, phase, rowIdentity, everStreamed, rowAt, syncState]);

  const tailSettling =
    phase === "streaming" ||
    !bloomSettled ||
    cursorRef.current < committedTotalCp + ASSISTANT_INK_TRAIL_WIDTH - 0.02;
  const needsUnifiedMerge =
    everStreamed &&
    shouldMergeToUnifiedMarkdown({
      phase,
      tailSettling,
      blockCount: indexedPlans.length,
    });

  useEffect(() => {
    setUnifiedReady(unifiedSettledRef.current);
  }, [rowIdentity]);

  useEffect(() => {
    return () => {
      if (
        unifiedSwapRafRef.current !== null &&
        typeof globalThis.cancelAnimationFrame === "function"
      ) {
        globalThis.cancelAnimationFrame(unifiedSwapRafRef.current);
        unifiedSwapRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!needsUnifiedMerge) {
      if (
        unifiedSwapRafRef.current !== null &&
        typeof globalThis.cancelAnimationFrame === "function"
      ) {
        globalThis.cancelAnimationFrame(unifiedSwapRafRef.current);
        unifiedSwapRafRef.current = null;
      }
      if (unifiedReady) {
        unifiedSettledRef.current = false;
        setUnifiedReady(false);
      }
      return;
    }
    if (unifiedReady) return;
    const fallback = setTimeout(() => {
      unifiedSettledRef.current = true;
      syncState();
      setUnifiedReady(true);
    }, UNIFIED_MERGE_FALLBACK_MS);
    return () => clearTimeout(fallback);
  }, [needsUnifiedMerge, unifiedReady, rowIdentity, text, syncState]);

  const handleUnifiedLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event?.nativeEvent?.layout?.height ?? 0;
      if (height <= 0) return;
      if (typeof globalThis.requestAnimationFrame === "function") {
        if (unifiedSwapRafRef.current !== null) return;
        unifiedSwapRafRef.current = globalThis.requestAnimationFrame(() => {
          unifiedSwapRafRef.current = null;
          unifiedSettledRef.current = true;
          syncState();
          setUnifiedReady(true);
        });
      } else {
        unifiedSettledRef.current = true;
        syncState();
        setUnifiedReady(true);
      }
    },
    [syncState],
  );

  const palette = useMemo<BloomPalette>(
    () => ({
      foreground: theme.colors.foreground,
      foregroundMuted: theme.colors.foregroundMuted,
      accent: theme.colors.accent,
      surface1: theme.colors.surface1,
      surface2: theme.colors.surface2,
      border: theme.colors.border,
    }),
    [
      theme.colors.foreground,
      theme.colors.foregroundMuted,
      theme.colors.accent,
      theme.colors.surface1,
      theme.colors.surface2,
      theme.colors.border,
    ],
  );

  // Idle / reopened / reduced-motion / virtualized-remounted unified row:
  // render a single native `<Markdown>` on frame 0 with zero animation wrappers.
  if (!everStreamed || (mountedAlreadyUnifiedRef.current && unifiedReady && phase === "complete")) {
    return (
      <View style={ROOT_STYLE}>
        <Markdown>{text}</Markdown>
      </View>
    );
  }

  if (indexedPlans.length === 0) {
    return <View style={ROOT_STYLE} />;
  }

  const epoch = instanceEpochRef.current;
  const showUnifiedInPlace = needsUnifiedMerge && unifiedReady && !unifiedSettledRef.current ? false : needsUnifiedMerge && unifiedReady;

  const stage = (
    <View style={{ position: "relative" }}>
      {!showUnifiedInPlace ? (
        <ActiveBloomStage
          indexedPlans={indexedPlans}
          closedCount={rawSplit.settledBlocks.length}
          committedTotalCp={committedTotalCp}
          cursorRef={cursorRef}
          settledFloorRef={settledFloorRef}
          velocityRef={velocityRef}
          revealedBlocksRef={revealedBlocksRef}
          phase={phase}
          epoch={epoch}
          rowIdentity={rowIdentity}
          agentId={agentId}
          palette={palette}
          baseFontSize={baseFontSize}
          baseLineHeight={baseLineHeight}
          blockGap={blockGap}
          onPullBufferedText={pullBufferedText}
          onSyncState={syncState}
          onBloomSettledChange={handleBloomSettledChange}
        />
      ) : null}
      {needsUnifiedMerge ? (
        <View
          key={`${epoch}:unified`}
          collapsable={false}
          onLayout={showUnifiedInPlace ? undefined : handleUnifiedLayout}
          pointerEvents={showUnifiedInPlace ? "auto" : "none"}
          style={showUnifiedInPlace ? ROOT_STYLE : UNIFIED_PREWARM_STYLE}
        >
          <Markdown>{text}</Markdown>
        </View>
      ) : null}
    </View>
  );

  if (nativeAnim && shouldFadeContainerRef.current && mountFadeRef.current) {
    const AnimatedView = Animated.View;
    return <AnimatedView style={{ opacity: mountFadeRef.current }}>{stage}</AnimatedView>;
  }

  return stage;
}
