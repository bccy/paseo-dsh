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

/** Default prose baseline aligned with Paseo host `FONT_SIZE.content` (`15px / 21px`). */
export const GENUI_BODY_FONT_SIZE = 15;
export const GENUI_BODY_LINE_HEIGHT = 21;

/** Default UI baseline aligned with Paseo host `FONT_SIZE.base` (`14px`). */
export const GENUI_DEFAULT_UI_FONT_SIZE = 14;

/** Default monospace code baseline aligned with Paseo host `FONT_SIZE.code` (`12px / 19px`). */
export const GENUI_CODE_FONT_SIZE = 12;
export const GENUI_CODE_LINE_HEIGHT = 19;

const CONTENT_FONT_MIN = 10;
const CONTENT_FONT_MAX = 28;
const UI_FONT_MIN = 10;
const UI_FONT_MAX = 26;
const CODE_FONT_MIN = 9;
const CODE_FONT_MAX = 24;
const MIN_SCALED_FONT_SIZE = 8;

export interface HostFontSizeTokens {
  readonly sm?: number;
  readonly base?: number;
  readonly lg?: number;
  readonly xl?: number;
  readonly content?: number;
  readonly code?: number;
}

export interface GenUiTypography {
  readonly contentFontSize: number;
  readonly contentLineHeight: number;
  readonly codeFontSize: number;
  readonly codeLineHeight: number;
  readonly uiScale: number;
  readonly contentScale: number;
  readonly codeScale: number;
}

export const DEFAULT_GENUI_TYPOGRAPHY: GenUiTypography = {
  contentFontSize: GENUI_BODY_FONT_SIZE,
  contentLineHeight: GENUI_BODY_LINE_HEIGHT,
  codeFontSize: GENUI_CODE_FONT_SIZE,
  codeLineHeight: GENUI_CODE_LINE_HEIGHT,
  uiScale: 1,
  contentScale: 1,
  codeScale: 1,
};

function clampFiniteFontSize(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolves live typography metrics from Paseo's public `PluginTheme.fontSize`
 * (`Settings > Appearance > Interface / Content / Code size`), defaulting to
 * Paseo's standard 15/14/12 baseline when an older host omits `fontSize`.
 */
export function resolveGenUiTypography(
  theme?: { readonly fontSize?: HostFontSizeTokens | null } | null,
): GenUiTypography {
  const sizes = theme?.fontSize;
  if (!sizes) return DEFAULT_GENUI_TYPOGRAPHY;

  const contentFontSize =
    clampFiniteFontSize(sizes.content, CONTENT_FONT_MIN, CONTENT_FONT_MAX) ?? GENUI_BODY_FONT_SIZE;
  const contentScale = contentFontSize / GENUI_BODY_FONT_SIZE;
  const contentLineHeight =
    contentFontSize === GENUI_BODY_FONT_SIZE
      ? GENUI_BODY_LINE_HEIGHT
      : Math.round(contentFontSize * (GENUI_BODY_LINE_HEIGHT / GENUI_BODY_FONT_SIZE));

  const codeFontSize =
    clampFiniteFontSize(sizes.code, CODE_FONT_MIN, CODE_FONT_MAX) ?? GENUI_CODE_FONT_SIZE;
  const codeScale = codeFontSize / GENUI_CODE_FONT_SIZE;
  const codeLineHeight =
    codeFontSize === GENUI_CODE_FONT_SIZE
      ? GENUI_CODE_LINE_HEIGHT
      : Math.round(codeFontSize * (GENUI_CODE_LINE_HEIGHT / GENUI_CODE_FONT_SIZE));

  const uiBase = clampFiniteFontSize(sizes.base, UI_FONT_MIN, UI_FONT_MAX);
  const uiScale = uiBase !== null ? uiBase / GENUI_DEFAULT_UI_FONT_SIZE : contentScale;

  return {
    contentFontSize,
    contentLineHeight,
    codeFontSize,
    codeLineHeight,
    uiScale,
    contentScale,
    codeScale,
  };
}

/** Quantizes scaled font sizes to 0.5pt increments with an 8pt readability floor. */
export function scaleGenUiFontSize(size: number, scale: number): number {
  if (!Number.isFinite(size) || size <= 0) return size;
  if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return size;
  return Math.max(MIN_SCALED_FONT_SIZE, Math.round(size * scale * 2) / 2);
}

/** Scales line height proportionally while preserving a >= 1.2x leading floor. */
export function scaleGenUiLineHeight(lineHeight: number, scale: number, scaledFontSize: number): number {
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return lineHeight;
  if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return lineHeight;
  return Math.max(Math.ceil(scaledFontSize * 1.2), Math.round(lineHeight * scale));
}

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

/** Intrinsic small tile/control types that fit comfortably in narrower wrapping flex tracks. */
const COMPACT_TILE_TYPES = new Set([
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

const ROW_TILE_MIN_WIDTH = 112;
const ROW_BLOCK_MIN_WIDTH = 240;
const GRID_CELL_MIN_WIDTH = 168;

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

export interface GenUiRowItemLayout {
  readonly flexGrow: number;
  readonly flexShrink: number;
  readonly flexBasis: number;
  readonly minWidth: number;
  readonly maxWidth: "100%";
}

/**
 * Computes responsive wrapping flex item geometry for `Row` from real container
 * width and live font scale instead of hard-coding compact percentages or
 * forcing vertical stacks by viewport flag.
 */
export function resolveRowItemLayout(options: {
  readonly containerWidth: number;
  readonly childType: string;
  readonly childCount: number;
  readonly compact: boolean;
  readonly uiScale?: number;
}): GenUiRowItemLayout {
  const scale = Math.max(0.85, options.uiScale ?? 1);
  const rawMin = COMPACT_TILE_TYPES.has(options.childType)
    ? Math.round(ROW_TILE_MIN_WIDTH * scale)
    : Math.round(ROW_BLOCK_MIN_WIDTH * scale);
  const fallbackWidth = options.compact ? 340 : 640;
  const effectiveWidth = options.containerWidth > 0 ? options.containerWidth : fallbackWidth;
  const minWidth = options.childCount <= 1 ? effectiveWidth : Math.min(effectiveWidth, rawMin);
  return {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: minWidth,
    minWidth,
    maxWidth: "100%",
  };
}

/**
 * Computes responsive column count for `Grid` from real measured container width
 * and live font scale, allowing wide phones, landscape, and split-screen tablets
 * to flow into multiple columns naturally instead of hard-locking to 1 column.
 */
export function resolveGridColumns(
  containerWidth: number,
  requestedColumns: number | null,
  compact: boolean,
  uiScale = 1,
  gap?: number,
): number {
  const target = Math.max(1, Math.min(4, requestedColumns ? Math.round(requestedColumns) : 2));
  if (!(containerWidth > 0)) {
    return compact ? 1 : target;
  }
  const effectiveGap = gap ?? (compact ? 8 : 10);
  const minCellWidth = Math.round(GRID_CELL_MIN_WIDTH * Math.max(0.85, uiScale));
  const maxFit = Math.max(1, Math.floor((containerWidth + effectiveGap) / (minCellWidth + effectiveGap)));
  return Math.min(target, maxFit);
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
 * Decides whether a `KeyValue` row should stack vertically (`label` on top,
 * left-aligned value below) based on actual measured container pixel width and
 * scaled font size rather than fixed character counts or a compact boolean.
 */
export function resolveKeyValueRowStacked(options: {
  readonly containerWidth: number;
  readonly compact: boolean;
  readonly key: string;
  readonly valueText: string | null;
  readonly fontSize?: number;
  readonly paddingHorizontal?: number;
  readonly gap?: number;
}): boolean {
  const { valueText } = options;
  if (valueText === null) return false;
  if (valueText.includes("\n")) return true;

  const effectiveWidth = options.containerWidth > 0 ? options.containerWidth : options.compact ? 320 : 560;
  const paddingHorizontal = options.paddingHorizontal ?? (options.compact ? 10 : 12);
  const gap = options.gap ?? 12;
  const available = Math.max(80, effectiveWidth - paddingHorizontal * 2 - gap);
  const fontSize = Math.max(10, options.fontSize ?? 12.5);
  const charPx = fontSize * 0.58;
  const keyPx = estimateVisualWidth(options.key.trim()) * charPx;
  const valPx = estimateVisualWidth(valueText.trim()) * charPx;

  return keyPx + valPx > available || valPx > available * 0.72;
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

/** Prose typography style inside GenUI `Text` / `MarkdownText` blocks, following host `theme.fontSize`. */
export function genUiMarkdownBodyStyle(
  colors: Pick<TokenColors, "foreground">,
  colorOverride?: string,
  theme?: { readonly fontSize?: HostFontSizeTokens | null } | null,
): {
  color: string;
  fontSize: number;
  lineHeight: number;
} {
  const typography = resolveGenUiTypography(theme);
  return {
    color: colorOverride ?? colors.foreground,
    fontSize: typography.contentFontSize,
    lineHeight: typography.contentLineHeight,
  };
}

/** Code block typography style inside GenUI `MarkdownText`, following host `theme.fontSize`. */
export function genUiMarkdownCodeStyle(
  colors: Pick<TokenColors, "foreground">,
  theme?: { readonly fontSize?: HostFontSizeTokens | null } | null,
): {
  color: string;
  fontFamily: "monospace";
  fontSize: number;
  lineHeight: number;
} {
  const typography = resolveGenUiTypography(theme);
  return {
    color: colors.foreground,
    fontFamily: "monospace",
    fontSize: typography.codeFontSize,
    lineHeight: typography.codeLineHeight,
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
