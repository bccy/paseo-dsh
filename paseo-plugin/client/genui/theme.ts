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

/** Prose baseline aligned 1:1 with `dsh-assistant-stream` (`15px / 21px`). */
export const GENUI_BODY_FONT_SIZE = 15;
export const GENUI_BODY_LINE_HEIGHT = 21;

/** Monospace code baseline aligned 1:1 with `dsh-assistant-stream` (`12px / 19px`). */
export const GENUI_CODE_FONT_SIZE = 12;
export const GENUI_CODE_LINE_HEIGHT = 19;

/** Noise-reduced card radii: 10px outer frame, 8px nested surfaces. */
export const GENUI_CARD_RADIUS = 10;
export const GENUI_INNER_RADIUS = 8;

/** Unified vertical breathing room around rendered GenUI blocks. */
export const GENUI_BLOCK_MARGIN_VERTICAL = 8;

/** Restrained translucent wash alpha applied to outer `surface1` cards. */
export const GENUI_SURFACE_WASH_ALPHA = 0.72;

/** Native-driver opacity fade-in duration after a streaming block closes. */
export const GENUI_FADE_IN_DURATION_MS = 280;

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
    padding: compact ? 12 : 14,
    gap: compact ? 8 : 10,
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
 * Compilation gate: NEVER compile per streaming chunk while a fence is still open.
 * Compilation runs once after the closing fence arrives (`complete === true`).
 */
export function shouldCompileGenUiBlock(complete: boolean): boolean {
  return complete === true;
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

