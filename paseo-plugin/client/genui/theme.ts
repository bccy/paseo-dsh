/**
 * Unified visual tokens, surface helpers, and streaming-gate state decisions
 * for the integrated GenUI module in `paseo-dsh`.
 *
 * Kept strictly free of React and React Native imports so offline Node tests
 * (`test/genui-*.test.cjs`) can assert every typography baseline, container
 * geometry rule, theme token mapping, and streaming gate directly.
 *
 * @module dsh-paseo/client/genui/theme
 */
import {
  HAIRLINE,
  ROW_FONT_SIZE,
  ROW_HEAD_GAP,
  ROW_HEIGHT,
  ROW_LINE_HEIGHT,
  withAlpha,
  type TokenColors,
} from "../tokens";
import type { GenUiLanguage, GenUiMessagePhase } from "../../shared/genui/segment";
import type { Tone } from "../../shared/genui/logic/values";

/** Prose baseline aligned 1:1 with `dsh-assistant-stream` (`15px / 21px`). */
export const GENUI_BODY_FONT_SIZE = 15;
export const GENUI_BODY_LINE_HEIGHT = 21;

/** Monospace code baseline aligned 1:1 with `dsh-assistant-stream` (`12px / 19px`). */
export const GENUI_CODE_FONT_SIZE = 12;
export const GENUI_CODE_LINE_HEIGHT = 19;

/** Noise-reduced card radii: 10px outer frame, 8px nested surfaces, 6px badges. */
export const GENUI_CARD_RADIUS = 10;
export const GENUI_INNER_RADIUS = 8;
export const GENUI_BADGE_RADIUS = 6;
export const GENUI_BADGE_DOT_SIZE = 5.5;

/** Unified vertical breathing room around rendered GenUI blocks. */
export const GENUI_BLOCK_MARGIN_VERTICAL = 6;

/** Restrained translucent wash alpha applied to outer `surface1` cards. */
export const GENUI_SURFACE_WASH_ALPHA = 0.72;

/** Native-driver opacity fade-in duration when a live GenUI block first appears. */
export const GENUI_FADE_IN_DURATION_MS = 280;

/**
 * Throttle interval (ms) for progressive `compileStreaming` while a ```` ```ui ````
 * fence is still streaming open (~5Hz cap: smooth block-by-block growth with
 * negligible CPU/battery overhead on mobile).
 */
export const GENUI_STREAM_COMPILE_THROTTLE_MS = 200;

/** Compact tile/control components that stay in a wrapping horizontal row on mobile. */
const COMPACT_ROW_HORIZONTAL_TYPES = new Set([
  "Metric",
  "Badge",
  "Icon",
  "Gauge",
  "Sparkline",
  "Progress",
  "Swatches",
  "Button",
  "Choice",
  "Toggle",
  "Stepper",
  "Rating",
  "DateInput",
  "Input",
  "Select",
  "File",
]);

/** Wide block components that should stack vertically on narrow mobile viewports. */
const COMPACT_ROW_WIDE_TYPES = new Set([
  "Table",
  "Chart",
  "Form",
  "Code",
  "Snippet",
  "Diff",
  "Logs",
  "StackTrace",
  "Diagram",
  "Map",
  "Waterfall",
  "Timeline",
  "Board",
  "Roadmap",
  "Plan",
  "Decision",
  "Findings",
  "Coverage",
  "Dependencies",
  "Pipeline",
  "Benchmark",
  "Treemap",
  "EditableTable",
  "Calendar",
  "CalendarHeatmap",
  "Carousel",
  "Card",
  "Details",
  "Tabs",
  "Draft",
  "List",
  "KeyValue",
  "Steps",
  "Sources",
  "Walkthrough",
  "Quiz",
  "Flashcards",
  "Changes",
  "Commits",
  "PullRequest",
  "Threads",
  "Tests",
  "Json",
  "Environments",
  "Acceptance",
  "Compare",
  "Transcript",
  "Provenance",
]);

/** Single-line streaming build status row metrics aligned with thinking/tool rows. */
export const GENUI_STATUS_ROW_HEIGHT = ROW_HEIGHT;
export const GENUI_STATUS_FONT_SIZE = ROW_FONT_SIZE;
export const GENUI_STATUS_LINE_HEIGHT = ROW_LINE_HEIGHT;
export const GENUI_STATUS_ROW_GAP = ROW_HEAD_GAP;

/**
 * Returns the restrained card surface color derived strictly from `PluginTheme.colors`
 * so custom themes (such as `zaynetheme`) and both light/dark modes work automatically.
 */
export function genUiCardSurfaceColor(colors: Pick<TokenColors, "surface1" | "surface2">, depth: number): string {
  if (depth === 0) {
    return withAlpha(colors.surface1, GENUI_SURFACE_WASH_ALPHA);
  }
  return colors.surface2;
}

/** Style descriptor for `Card` and top-level GenUI frames. */
export function genUiCardContainerStyle(
  colors: Pick<TokenColors, "surface1" | "surface2" | "border">,
  options: {
    readonly depth: number;
    readonly compact: boolean;
    readonly hairline?: number;
  },
): {
  borderRadius: number;
  borderWidth: number;
  borderColor: string;
  backgroundColor: string;
  padding: number;
  gap: number;
} {
  const { depth, compact, hairline = HAIRLINE } = options;
  return {
    borderRadius: depth === 0 ? GENUI_CARD_RADIUS : GENUI_INNER_RADIUS,
    borderWidth: hairline,
    borderColor: colors.border,
    backgroundColor: genUiCardSurfaceColor(colors, depth),
    padding: compact ? 10 : 14,
    gap: compact ? 6 : 10,
  };
}

/**
 * Decides whether a `Row` on a compact (mobile) viewport should stay as a
 * wrapping horizontal row instead of collapsing into a tall vertical column.
 * Keeps `Metric` / `Badge` / `Choice` / `Slider` tiles side-by-side while
 * stacking wide blocks (`Table`, `Chart`, `Card`, `Form`, etc.) vertically.
 */
export function shouldCompactRowStayHorizontal(childTypes: readonly string[]): boolean {
  if (childTypes.length < 2) return false;
  if (childTypes.every((type) => COMPACT_ROW_HORIZONTAL_TYPES.has(type))) return true;
  if (childTypes.length <= 3 && childTypes.every((type) => !COMPACT_ROW_WIDE_TYPES.has(type))) {
    return true;
  }
  return false;
}

/** Responsive wrapping flexBasis for compact horizontal `Row` items. */
export function genUiCompactRowItemFlexBasis(count: number): `${number}%` {
  if (count === 3) return "30%";
  return "47%";
}

/** Estimates monospace-equivalent visual width (CJK/full-width chars count as 2). */
function estimateVisualWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp > 0x2e7f ? 2 : 1;
  }
  return width;
}

/**
 * Decides whether a single `KeyValue` text pair is too wide for side-by-side
 * mobile layout and should stack vertically (`label` on top, left-aligned value
 * below) to prevent vertical-center misalignment and ragged right-aligned wraps.
 */
export function shouldStackKeyValuePair(
  compact: boolean,
  key: string,
  valueText: string | null,
): boolean {
  if (!compact || valueText === null) return false;
  if (valueText.includes("\n")) return true;
  const valWidth = estimateVisualWidth(valueText.trim());
  if (valWidth > 22) return true;
  const keyWidth = estimateVisualWidth(key.trim());
  return keyWidth + valWidth > 32;
}

/**
 * Returns `true` when any text entry in a compact `KeyValue` list needs
 * stacked layout, so sibling text rows in the same block align consistently.
 */
export function shouldStackKeyValueTextRows(
  compact: boolean,
  entries: readonly { readonly key: string; readonly valueText: string | null }[],
): boolean {
  if (!compact) return false;
  return entries.some((entry) => shouldStackKeyValuePair(compact, entry.key, entry.valueText));
}

/**
 * Decides whether a `Table` on a compact (mobile) viewport should default to
 * stacked row cards instead of a horizontally scrolling wide table.
 */
/** Default presentation for `Table` on all viewports; compact wide tables offer a toggle to cards. */
export const GENUI_TABLE_DEFAULT_VIEW = "table" as const;

/**
 * Returns `true` when a compact (mobile) `Table` has enough columns (`>= 3`)
 * and rows to offer an inline `表格 | 卡片` view switcher (defaulting to `"table"`).
 */
export function canTableToggleToCards(
  compact: boolean,
  columnCount: number,
  rowCount: number,
): boolean {
  return compact && columnCount >= 3 && rowCount > 0;
}

/** Backwards-compatible alias for `canTableToggleToCards`. */
export const shouldTableDefaultToCards = canTableToggleToCards;

/**
 * Borderless soft-tinted style descriptor for GenUI `Badge` and compact status
 * pills: uses a subtle translucent wash and 6px radius to read cleanly beside
 * rounded buttons without heavy hairline outlines.
 */
export function genUiBadgeStyle(
  colors: Pick<
    TokenColors,
    "foreground" | "foregroundMuted" | "accent" | "statusSuccess" | "statusWarning" | "statusDanger"
  >,
  tone: Tone,
  inTable = false,
): {
  color: string;
  backgroundColor: string;
  borderWidth: 0;
  borderRadius: number;
  paddingHorizontal: number;
  paddingVertical: number;
  dotSize: number;
} {
  const color =
    tone === "good"
      ? colors.statusSuccess
      : tone === "warn"
        ? colors.statusWarning
        : tone === "bad"
          ? colors.statusDanger
          : tone === "info"
            ? colors.accent
            : colors.foregroundMuted;
  return {
    color,
    backgroundColor: tone === "neutral" ? withAlpha(colors.foreground, 0.07) : withAlpha(color, 0.13),
    borderWidth: 0,
    borderRadius: GENUI_BADGE_RADIUS,
    paddingHorizontal: inTable ? 6 : 7,
    paddingVertical: 2,
    dotSize: GENUI_BADGE_DOT_SIZE,
  };
}

/** Outer wrapper spacing for a rendered GenUI block inside the chat timeline. */
export function genUiBlockWrapperStyle(): {
  gap: number;
  marginVertical: number;
} {
  return {
    gap: 6,
    marginVertical: GENUI_BLOCK_MARGIN_VERTICAL,
  };
}

/** Prose typography style inside GenUI `Text` / `MarkdownText` blocks. */
export function genUiMarkdownBodyStyle(
  colors: Pick<TokenColors, "foreground">,
  colorOverride?: string,
): {
  color: string;
  fontSize: number;
  lineHeight: number;
} {
  return {
    color: colorOverride ?? colors.foreground,
    fontSize: GENUI_BODY_FONT_SIZE,
    lineHeight: GENUI_BODY_LINE_HEIGHT,
  };
}

/** Code block typography style inside GenUI `MarkdownText`. */
export function genUiMarkdownCodeStyle(
  colors: Pick<TokenColors, "foreground">,
): {
  color: string;
  fontFamily: "monospace";
  fontSize: number;
  lineHeight: number;
} {
  return {
    color: colors.foreground,
    fontFamily: "monospace",
    fontSize: GENUI_CODE_FONT_SIZE,
    lineHeight: GENUI_CODE_LINE_HEIGHT,
  };
}

/** Single-line streaming build status row style aligned with DSH thinking/tool rows. */
export function genUiBuildStatusRowStyle(): {
  flexDirection: "row";
  alignItems: "center";
  gap: number;
  height: number;
} {
  return {
    flexDirection: "row",
    alignItems: "center",
    gap: GENUI_STATUS_ROW_GAP,
    height: GENUI_STATUS_ROW_HEIGHT,
  };
}

/** Text style for the single-line streaming build status row (`13px / 24px`). */
export function genUiBuildStatusTextStyle(
  colors: Pick<TokenColors, "foregroundMuted">,
  overrideColor?: string | null,
): {
  color: string;
  fontSize: number;
  lineHeight: number;
} {
  return {
    color: overrideColor ?? colors.foregroundMuted,
    fontSize: GENUI_STATUS_FONT_SIZE,
    lineHeight: GENUI_STATUS_LINE_HEIGHT,
  };
}

/** Localized single-line build status copy while a GenUI fence is still streaming open. */
export function genUiBuildStatusLabel(language: GenUiLanguage): string {
  return language === "app" ? "正在构建交互应用…" : "正在构建视图…";
}

/**
 * Final single-shot compile gate: returns `true` once the closing fence arrives
 * (`complete === true`) so the full spec is compiled authoritatively.
 */
export function shouldCompileGenUiBlock(complete: boolean): boolean {
  return complete === true;
}

/**
 * Progressive streaming compile gate: allows throttled `compileStreaming`
 * (~`GENUI_STREAM_COMPILE_THROTTLE_MS`) while a ```` ```ui ```` fence is open
 * and non-empty so cards grow organically instead of snapping full-screen.
 */
export function shouldStreamCompileGenUi(complete: boolean, code: string): boolean {
  return !complete && code.trim().length > 0;
}

/**
 * Returns `true` when a compiled `Program` contains meaningful visible content
 * (not just `$state` declarations or an empty `Card("Title", [])` shell).
 */
export function hasRenderableGenUiContent(
  program: {
    readonly roots: readonly {
      readonly type: string;
      readonly name?: string;
      readonly args?: readonly { readonly type: string; readonly items?: readonly unknown[] }[];
      readonly named?: readonly {
        readonly name: string;
        readonly value: { readonly type: string; readonly items?: readonly unknown[] };
      }[];
    }[];
  } | null,
): boolean {
  if (!program || program.roots.length === 0) return false;
  return program.roots.some((root) => {
    if (root.type !== "call") return true;
    const name = root.name;
    const args = root.args ?? [];
    const namedChildren = root.named?.find((entry) => entry.name === "children")?.value;
    if (name === "Card") {
      const childrenArg = args.length >= 2 ? args[1] : namedChildren;
      if (childrenArg && childrenArg.type === "list" && (childrenArg.items?.length ?? 0) === 0) {
        return false;
      }
    }
    if (name === "Row" || name === "Stack" || name === "Grid" || name === "Carousel") {
      const childrenArg = args.length >= 1 ? args[0] : namedChildren;
      if (childrenArg && childrenArg.type === "list" && (childrenArg.items?.length ?? 0) === 0) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Smooth reveal gate:
 * - Historic/replayed messages (`phase === "complete"` or omitted, and never
 *   observed streaming during this mount) render statically with zero height
 *   clipping or fade-in animation.
 * - Live blocks (either still streaming open, or transitioning from open to
 *   closed, or arriving while `phase === "streaming"`) enable smooth 60Hz
 *   linear height unfold + one-shot native opacity fade-in.
 */
export function shouldAnimateGenUiReveal(state: {
  readonly wasIncomplete: boolean;
  readonly complete: boolean;
  readonly phase?: GenUiMessagePhase;
}): boolean {
  return !state.complete || state.wasIncomplete || state.phase === "streaming";
}

/**
 * Entrance animation gate:
 * - Historic/replayed messages (`phase === "complete"` or omitted, and never observed
 *   incomplete during this mount) render statically at `opacity: 1` with zero flash.
 * - Live blocks that transition from open (`complete === false`) to closed (`complete === true`),
 *   or close while the parent message is still in `phase === "streaming"`, fade in once
 *   from `0 -> 1` via `Animated.timing(..., { useNativeDriver: true })`.
 */
export function shouldAnimateGenUiFadeIn(state: {
  readonly wasIncomplete: boolean;
  readonly complete: boolean;
  readonly phase?: GenUiMessagePhase;
}): boolean {
  if (!state.complete) return false;
  return state.wasIncomplete || state.phase === "streaming";
}

/**
 * Monotonic latch for `GenUiFadeIn`'s wrapper tree identity: once a mounted
 * block enters `<Animated.View>` for a live fade-in, it MUST keep that wrapper
 * across subsequent `phase: "streaming" -> "complete"` re-renders so React
 * never unmounts/remounts `<LiveUi>` or sandboxed iframes mid-turn.
 */
export function latchGenUiFadeInWrapper(
  alreadyWrapped: boolean,
  animate: boolean,
  nativeSupported: boolean,
): boolean {
  return alreadyWrapped || (animate && nativeSupported);
}
