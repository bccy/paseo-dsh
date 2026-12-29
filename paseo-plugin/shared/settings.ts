import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ROW_MARGIN_Y_DEFAULT = 4;
export const EXPANDED_MAX_HEIGHT_DEFAULT = 260;

/**
 * Host-scoped presentation knobs for the DSH timeline rows and the tool drawer.
 *
 * Since Paseo 0.23.0 stacks plugin-projected work rows (`tool_call`, `thought`,
 * `todo_list`) with zero host gap (`gapBelow = 0`), defaulting `rowMarginY` to
 * `4` yields an 8px inter-row rhythm on the very first frame without waiting
 * for the asynchronous host settings RPC (avoiding a post-reload layout jump).
 */
export const timelineStyleSettings = defineSettings({
  id: "timeline-style",
  scope: "host",
  version: 6,
  migrate(values) {
    if (!isRecord(values)) return values;
    const {
      liveToolRowMarginY: _droppedLiveTool,
      liveRowMarginY,
      toolRowMarginY,
      liveReasoningRowMarginY: _droppedLiveReasoning,
      rowMarginY,
      ...rest
    } = values;
    // v1-v4 kept tool-row and streaming-row margins separate; v5 collapses them
    // into `rowMarginY`. Preserve explicit tuning in priority order, falling
    // back to the current default (`ROW_MARGIN_Y_DEFAULT`) when none was stored.
    const merged = typeof rowMarginY === "number"
      ? rowMarginY
      : typeof toolRowMarginY === "number"
        ? toolRowMarginY
        : typeof liveRowMarginY === "number"
          ? liveRowMarginY
          : ROW_MARGIN_Y_DEFAULT;
    rest["rowMarginY"] = merged;
    if (typeof rest["expandedMaxHeight"] !== "number") {
      rest["expandedMaxHeight"] = EXPANDED_MAX_HEIGHT_DEFAULT;
    }
    return rest;
  },
  schema: z.object({
    rowMarginY: z.number().min(-16).max(24).default(ROW_MARGIN_Y_DEFAULT),
    toolRowPaddingY: z.number().min(0).max(12).default(0),
    toolRowMinHeight: z.number().min(12).max(64).default(24),
    toolRowGap: z.number().min(0).max(24).default(6),
    expandedMaxHeight: z.number().min(120).max(640).default(EXPANDED_MAX_HEIGHT_DEFAULT),
    commandMaxHeightRatio: z.number().min(0.1).max(0.6).default(0.25),
    commandMinHeight: z.number().min(60).max(360).default(150),
  }),
});

/**
 * The language this plugin draws its own UI in. `auto` follows the relayed
 * locale (or the client default); `en` and `zh-CN` force one of the bundled
 * catalogs.
 *
 * Host-scoped on purpose: the client entry reads the stored choice once at load
 * via `settingsRpc`, and only host-scoped settings share that server-backed
 * store with `useSettings`.
 */
export const languageSettings = defineSettings({
  id: "language",
  scope: "host",
  version: 1,
  schema: z.object({
    language: z.enum(["auto", "en", "zh-CN"]).default("auto"),
  }),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type TimelineStyleValues = z.output<typeof timelineStyleSettings.schema>;
export type TimelineStyleKey = keyof TimelineStyleValues;

export type LanguageValues = z.output<typeof languageSettings.schema>;
export type LanguageChoice = LanguageValues["language"];

export const TIMELINE_STYLE_DEFAULTS: TimelineStyleValues = {
  rowMarginY: ROW_MARGIN_Y_DEFAULT,
  toolRowPaddingY: 0,
  toolRowMinHeight: 24,
  toolRowGap: 6,
  expandedMaxHeight: EXPANDED_MAX_HEIGHT_DEFAULT,
  commandMaxHeightRatio: 0.25,
  commandMinHeight: 150,
};

export const LANGUAGE_DEFAULTS: LanguageValues = {
  language: "auto",
};

/**
 * Editor order for the Display settings screen. Label and hint copy lives in
 * `client/locale.ts` so the shared contract stays language-agnostic.
 */
export const TIMELINE_STYLE_KEYS = [
  "rowMarginY",
  "toolRowPaddingY",
  "toolRowMinHeight",
  "toolRowGap",
  "expandedMaxHeight",
  "commandMaxHeightRatio",
  "commandMinHeight",
] as const satisfies readonly TimelineStyleKey[];

/**
 * Resolve the pixel cap for an expanded command block from the current window
 * height, falling back to `commandMinHeight` when the window height is unknown
 * or non-positive.
 */
export function resolveCommandMaxHeight(
  style: Pick<TimelineStyleValues, "commandMaxHeightRatio" | "commandMinHeight">,
  windowHeight: number,
): number {
  if (Number.isFinite(windowHeight) && windowHeight > 0) {
    return Math.max(style.commandMinHeight, Math.round(windowHeight * style.commandMaxHeightRatio));
  }
  return style.commandMinHeight;
}
