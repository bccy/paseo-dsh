/**
 * Shared style tokens for the DSH-shaped timeline rows.
 *
 * Every number here is copied from DSH's own stylesheet (`docs/RENDER-PLAN.md`,
 * `/tmp/dsh-blocks-2-report.md`, and `docs/preview/tool-rows-dsh-vs-proposed.png`)
 * so each block stops carrying its own idea of "13px" and "8px". The values are
 * grouped by the block they belong to. The fold counts at the end are consumed
 * by the meta-driven blocks; the two caps DSH puts on a terminal card (150px on
 * the command banner, 224px on the output region) are deliberately **not**
 * declared here, because no block applies them yet — a constant nothing reads
 * is a promise the code does not keep. The gap is tracked in
 * `docs/RENDER-PLAN.md` §4 ("仍未做"), not as tokens here.
 *
 * Deliberately free of React and React Native imports, so the offline harness
 * can compile and `require` this module with plain `node`
 * (`harness/style-check.cjs`). That also means `StyleSheet.hairlineWidth` cannot
 * be read here: the renderer passes RN's device hairline into the style
 * builders, and `HAIRLINE` below is the design value DSH uses (`.5px`).
 *
 * @module dsh-paseo/client/tokens
 */

/**
 * The slice of Paseo's theme this module needs.
 *
 * Structural, so `PluginTheme["colors"]` is assignable to it without an import
 * (which would drag the host runtime into the offline harness).
 */
export interface TokenColors {
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  /** The theme's link colour (DSH uses `--dsw-alias-link` for every web URL). */
  readonly accent: string;
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
}

/* -------------------------------------------------------------------------- */
/* Row head                                                                   */
/* -------------------------------------------------------------------------- */

/** DSH draws every collapsed tool row on a fixed 24px line. */
export const ROW_HEIGHT = 24;
/** The row's summary and title size (`--dsh-content-font-size-secondary`). */
export const ROW_FONT_SIZE = 13;
/** …and its line box: `calc(24px + var(--dsh-content-font-delta, 0px))`. */
export const ROW_LINE_HEIGHT = 24;
/**
 * No vertical padding on the row itself: the 24px line box is the whole row, so
 * two adjacent rows sit 24px apart. (`paddingVertical` used to be 3/5.)
 */
export const ROW_PADDING_VERTICAL = 0;
/**
 * Space between the head and the expanded block.
 *
 * The row root has no gap of its own in DSH (`.o3BgMG_root` is a bare
 * `flex-direction: column`, no `gap`, no `padding`): the space comes from the
 * card's own `margin: 4px 0 4px 4px`, which every expanded surface carries —
 * `.o3BgMG_codeBody, .o3BgMG_terminalBody, .o3BgMG_diffBody, .o3BgMG_readBody,
 * .o3BgMG_imageBody, .o3BgMG_searchBody, .o3BgMG_webBody` and `.o3BgMG_ioCard`
 * all share that one rule. 4 is therefore the value that reproduces DSH's
 * head-to-body rhythm (3 used to leave every expanded block 1px tight).
 */
export const ROW_GAP = 4;
/** Icon -> title, DSH's `.leading { margin-right: 6px }`. */
export const ROW_HEAD_GAP = 6;
/** Left inset of the expanded block. DSH: `margin: 4px 0 4px 4px` (was 12). */
export const BODY_INDENT = 4;

/** The 2x2 rounded square between title and summary — a square, not a dot. */
export const SEP_SIZE = 2;
/** `border-radius: 1px` on a 2px box: square with its corners just taken off. */
export const SEP_RADIUS = 1;
/** `margin: 0 8px` on the separator. */
export const SEP_MARGIN = 8;

/** The `+A -R` suffix is two pixels smaller than the summary (`13px - 2px`). */
export const DIFF_STAT_FONT_SIZE = 11;
/** `margin-left: 10px` on the diff stat. */
export const DIFF_STAT_MARGIN_LEFT = 10;

/** The row's root: the fixed line box, with no padding of its own. */
export function rowRootStyle(): {
  gap: number;
  paddingVertical: number;
} {
  return { gap: ROW_GAP, paddingVertical: ROW_PADDING_VERTICAL };
}

/** The head line: icon, title, separator, summary, suffix on one 24px row. */
export function rowHeadStyle(): {
  flexDirection: "row";
  alignItems: "center";
  gap: number;
  height: number;
} {
  return {
    flexDirection: "row",
    alignItems: "center",
    gap: ROW_HEAD_GAP,
    height: ROW_HEIGHT,
  };
}

/** The row's label ("运行命令", "编辑"): always muted, never a state signal. */
export function rowLabelTextStyle(colors: TokenColors): {
  color: string;
  fontSize: number;
  lineHeight: number;
} {
  return { color: colors.foregroundMuted, fontSize: ROW_FONT_SIZE, lineHeight: ROW_LINE_HEIGHT };
}

/**
 * The row's summary: the UI font at 13/24, **not** monospace, always muted.
 *
 * DSH's summary inherits the UI font; Paseo's stock row sets `monospace`, which
 * is the most visible remaining difference between the two. The absence of a
 * `fontFamily` here is the decision, so it is asserted offline.
 *
 * It carries no state colour of its own either — the leading icon is the row's
 * only state signal (see `rowIconColor`).
 */
export function summaryTextStyle(colors: TokenColors): {
  color: string;
  fontSize: number;
  lineHeight: number;
  flex: number;
  minWidth: number;
} {
  return {
    color: colors.foregroundMuted,
    fontSize: ROW_FONT_SIZE,
    lineHeight: ROW_LINE_HEIGHT,
    flex: 1,
    minWidth: 0,
  };
}

/** The 2x2 separator's box. */
export function separatorStyle(colors: TokenColors): {
  width: number;
  height: number;
  borderRadius: number;
  marginHorizontal: number;
  backgroundColor: string;
} {
  return {
    width: SEP_SIZE,
    height: SEP_SIZE,
    borderRadius: SEP_RADIUS,
    marginHorizontal: SEP_MARGIN,
    backgroundColor: colors.foregroundMuted,
  };
}

/**
 * The `+A -R` suffix: 11px monospace, each half in its own semantic colour.
 *
 * The margin sits on the `+` run only; the `-` run carries the separating space
 * inside its own string so the two halves stay exactly as far apart as the single
 * grey run they replaced.
 */
export function diffStatTextStyle(colors: TokenColors, kind: "added" | "removed"): {
  flexShrink: number;
  marginLeft: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    marginLeft: kind === "added" ? DIFF_STAT_MARGIN_LEFT : 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: DIFF_STAT_FONT_SIZE,
    lineHeight: ROW_LINE_HEIGHT,
    color: diffStatColor(colors, kind),
  };
}

/* -------------------------------------------------------------------------- */
/* Divider & frameless expanded block                                         */
/* -------------------------------------------------------------------------- */

/** DSH's hairline divider thickness: `.5px solid var(--dsw-alias-border-l1)`. */
export const HAIRLINE = 0.5;

/** A full-bleed hairline: DSH draws them at the same `.5px` as the border. */
export function dividerStyle(
  colors: TokenColors,
  hairline: number = HAIRLINE,
): {
  height: number;
  backgroundColor: string;
} {
  return { height: hairline, backgroundColor: colors.border };
}

/* -------------------------------------------------------------------------- */
/* Frameless expanded block (Scheme A)                                        */
/* -------------------------------------------------------------------------- */

/** Left padding between the 2px vertical rail and the expanded block body. */
export const FRAMELESS_PADDING_LEFT = 10;
/** Subtle 2px vertical rail linking the expanded content back to its row head. */
export const FRAMELESS_BORDER_WIDTH = 2;
/** Vertical gap between stacked pieces inside a frameless expanded block. */
export const FRAMELESS_GAP = 4;

/**
 * Frameless expanded block container: transparent surface, no card radius or
 * surrounding border — only a subtle 2px left rail in `colors.border` tying
 * the expanded flow to its row head.
 */
export function framelessBlockStyle(colors: TokenColors): {
  paddingLeft: number;
  borderLeftWidth: number;
  borderLeftColor: string;
  gap: number;
} {
  return {
    paddingLeft: FRAMELESS_PADDING_LEFT,
    borderLeftWidth: FRAMELESS_BORDER_WIDTH,
    borderLeftColor: colors.border,
    gap: FRAMELESS_GAP,
  };
}

/**
 * Minimal transparent metadata / copy bar above a frameless block body,
 * separated from the scroll area by a hairline instead of a raised `surface2` strip.
 */
export function framelessHeadStyle(
  colors: TokenColors,
  hairline: number = HAIRLINE,
): {
  flexDirection: "row";
  alignItems: "center";
  justifyContent: "space-between";
  gap: number;
  paddingBottom: number;
  borderBottomWidth: number;
  borderBottomColor: string;
} {
  return {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: CARD_HEAD_GAP,
    paddingBottom: FRAMELESS_GAP,
    borderBottomWidth: hairline,
    borderBottomColor: colors.border,
  };
}

/** Unified vertical cap for every scrollable expanded block region. */
export function expandedScrollStyle(maxHeight: number): { maxHeight: number } {
  return { maxHeight };
}

/* -------------------------------------------------------------------------- */
/* Code surfaces                                                              */
/* -------------------------------------------------------------------------- */

/** The only family any of these blocks uses: code is monospace, prose is not. */
export const CODE_FONT_FAMILY = "monospace";
/** DSH's `--dsw-font-markdown-code-block`: 11px. */
export const CODE_FONT_SIZE = 11;
/** …at 19px of line. Diff, read and search blocks all use it. */
export const CODE_LINE_HEIGHT = 19;

/* -------------------------------------------------------------------------- */
/* Command banner and output (DSH's TerminalBlock)                            */
/* -------------------------------------------------------------------------- */

/** `--dsw-font-markdown-code-block-small`: 11px. */
export const COMMAND_FONT_SIZE = 11;
/**
 * The card rebinds `--dsl-terminal-line-height` to 18px
 * (`.o3BgMG_terminalBody { --dsl-terminal-font: var(--dsw-font-markdown-code-block-small);
 * --dsl-terminal-line-height: 18px }`), and every line box on it reads that
 * variable — `.line { min-height: var(--dsl-terminal-line-height) }` for the
 * output, `.promptLine { line-height: var(--dsl-terminal-line-height) }` for the
 * command. Both are 18 here because both are 18 there.
 */
export const OUTPUT_LINE_HEIGHT = 18;
/**
 * The command banner is 18, the same as the output: `.promptLine` sets
 * `line-height: var(--dsl-terminal-line-height)`, i.e. the rebound 18px.
 *
 * The 16px this used to carry is the line height *inside*
 * `--dsw-font-markdown-code-block-small` (`11px/16px var(--ds-font-family-code)`,
 * the shorthand `--dsl-terminal-font` expands to) — and a declared
 * `line-height` on the element beats that inherited shorthand, so 16 was never
 * the banner's line box.
 */
export const COMMAND_LINE_HEIGHT = 18;

export const OUTPUT_FONT_SIZE = 11;

/**
 * The command: the same grey as the row's own title.
 *
 * DSH paints this line at full contrast (it is the subject of the card), but the
 * user asked for the whole expanded card to read as one quiet grey block like
 * the thinking row: only the diff's own `+`/`-` lines keep a colour. See
 * `docs/FIELD-NOTES.md` #46.
 */
export function commandTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: COMMAND_FONT_SIZE,
    lineHeight: COMMAND_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** The printed output: 11/18, the expanded card's one grey (DSH's `.line`). */
export function outputTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: OUTPUT_FONT_SIZE,
    lineHeight: OUTPUT_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/**
 * Read/search/unknown bodies and the block's leading subject.
 *
 * Grey, not `foreground`: this is the style every non-diff expanded block falls
 * back to, and the user asked for those blocks to read like the thinking row
 * (see `commandTextStyle`).
 */
export function codeTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/* -------------------------------------------------------------------------- */
/* Diff                                                                       */
/* -------------------------------------------------------------------------- */

export type DiffKind = "add" | "del" | "context";

/** DSH's `box-shadow: inset 3px 0 0 …`, rebuilt as a real left border in RN. */
export const DIFF_BAR_WIDTH = 3;
/** Added/removed wash over the card: 8% on light, 12% on dark. */
export const DIFF_TINT_LIGHT = 0.08;
export const DIFF_TINT_DARK = 0.12;
/** The `+`/`-` marker column, so a full-width body still aligns under itself. */
export const DIFF_MARKER_WIDTH = 12;

export interface DiffLineStyle {
  borderLeftWidth: number;
  borderLeftColor: string;
  backgroundColor?: string;
}

/**
 * One diff line's chrome.
 *
 * Every line carries the same 3px left border, transparent on context rows:
 * DSH's bar is an inset shadow and does not consume layout, while a real border
 * does — a context line without one would sit 3px to the left of its neighbours
 * and the hunk would read as misaligned.
 *
 * In the frameless expanded layout, diff rows paint directly on the timeline
 * surface (`colors.surface0`), so the renderer passes
 * `isLightSurface(colors.surface0)` as `light`.
 */
export function diffLineStyle(colors: TokenColors, kind: DiffKind, light: boolean): DiffLineStyle {
  const base: DiffLineStyle = { borderLeftWidth: DIFF_BAR_WIDTH, borderLeftColor: "transparent" };
  if (kind === "add") {
    return {
      ...base,
      borderLeftColor: colors.statusSuccess,
      backgroundColor: diffTint(colors.statusSuccess, light),
    };
  }
  if (kind === "del") {
    return {
      ...base,
      borderLeftColor: colors.statusDanger,
      backgroundColor: diffTint(colors.statusDanger, light),
    };
  }
  return base;
}

/** A diff line's text: semantic on add/remove, muted on context. */
export function diffTextColor(colors: TokenColors, kind: DiffKind): string {
  if (kind === "add") return colors.statusSuccess;
  if (kind === "del") return colors.statusDanger;
  return colors.foregroundMuted;
}

/** The marker column and the code text of one diff line. */
export function diffMarkerTextStyle(colors: TokenColors, kind: DiffKind): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  width: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    width: DIFF_MARKER_WIDTH,
    color: diffTextColor(colors, kind),
  };
}

export function diffBodyTextStyle(colors: TokenColors, kind: DiffKind): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  flex: number;
  minWidth: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    flex: 1,
    minWidth: 0,
    color: diffTextColor(colors, kind),
  };
}

/* -------------------------------------------------------------------------- */
/* Colour decisions                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The row's leading icon: red when the call failed, green when an edit completed,
 * muted on every other state.
 *
 * **Deliberate deviation from DSH**, recorded in `docs/RENDER-PLAN.md`. DSH keeps
 * the glyph muted and reddens the *summary text* instead, and it has no success
 * colour for an edit at all; here the glyph is the row's state signal and the
 * label and summary stay muted, so a failure and a finished edit read while
 * *scanning* the timeline rather than by stopping to read the summary line.
 *
 * A running edit stays muted — it has not succeeded yet — and a canceled row is
 * neither success nor failure, so it stays muted too.
 */
export function rowIconColor(colors: TokenColors, status: string, edit: boolean): string {
  if (status === "failed") return colors.statusDanger;
  if (edit && status === "completed") return colors.statusSuccess;
  return colors.foregroundMuted;
}

/** The `+A -R` suffix: the added count green, the removed count red. */
export function diffStatColor(colors: TokenColors, kind: "added" | "removed"): string {
  return kind === "added" ? colors.statusSuccess : colors.statusDanger;
}

const WITH_ALPHA_RGB_CACHE_MAX = 64;
const withAlphaRgbCache = new Map<string, string | null>();

function resolveRgbPrefix(color: string): string | null {
  const cached = withAlphaRgbCache.get(color);
  if (cached !== undefined) return cached;
  const trimmed = color.trim();
  let prefix: string | null = null;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(trimmed);
  if (hex !== null) {
    const digits = hex[1];
    const full =
      digits.length === 3 || digits.length === 4
        ? digits
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : digits;
    if (full.length === 6 || full.length === 8) {
      const value = Number.parseInt(full.slice(0, 6), 16);
      prefix = `rgba(${(value >> 16) & 0xff}, ${(value >> 8) & 0xff}, ${value & 0xff}, `;
    } else {
      // Preserve exact legacy fallback for malformed hex lengths (5/7 digits -> returns trimmed).
      prefix = "";
    }
  } else {
    const rgb = /^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i.exec(trimmed);
    if (rgb !== null) {
      prefix = `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, `;
    }
  }
  if (withAlphaRgbCache.size >= WITH_ALPHA_RGB_CACHE_MAX) {
    const oldest = withAlphaRgbCache.keys().next().value;
    if (oldest !== undefined) withAlphaRgbCache.delete(oldest);
  }
  withAlphaRgbCache.set(color, prefix);
  return prefix;
}

/** `alpha` of `color`, as `rgba(...)`. */
export function withAlpha(color: string, alpha: number): string {
  const prefix = resolveRgbPrefix(color);
  if (prefix === null) {
    // A colour we cannot take apart (a CSS variable, an `oklch()`, a named
    // colour) keeps the bar and the coloured text but drops the wash: painting
    // the line in the solid semantic colour would swallow the text on top of it.
    return "transparent";
  }
  if (prefix === "") return color.trim();
  return `${prefix}${alpha})`;
}

/** The added/removed line wash for one theme. */
export function diffTint(color: string, light: boolean): string {
  return withAlpha(color, light ? DIFF_TINT_LIGHT : DIFF_TINT_DARK);
}

/**
 * Whether a colour reads as light, so the diff wash uses 8% instead of 12%.
 *
 * The same luminance rule `./shimmer-css` uses for the sweep, duplicated here
 * because that module imports React Native and this one must load in plain
 * `node`.
 */
export function isLightSurface(color: string): boolean {
  const luminance = (r: number, g: number, b: number) => (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const trimmed = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex !== null) {
    const digits = hex[1];
    const full =
      digits.length === 3
        ? digits
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : digits;
    const value = Number.parseInt(full, 16);
    return luminance((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff) > 0.5;
  }
  const rgb = /^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i.exec(trimmed);
  if (rgb !== null) return luminance(Number(rgb[1]), Number(rgb[2]), Number(rgb[3])) > 0.5;
  return false;
}

/* -------------------------------------------------------------------------- */
/* Diff summary                                                               */
/* -------------------------------------------------------------------------- */

export interface DiffTotals {
  readonly added: number;
  readonly removed: number;
}

/** Lines a unified diff adds or removes, ignoring `+++`/`---` file headers. */
export function diffTotals(body: string): DiffTotals {
  let added = 0;
  let removed = 0;
  // Above a hunk's first line, `--- x` / `+++ y` are the file headers; inside a
  // hunk they are content, because a deleted line whose text began with `-- `
  // renders as `--- …` and an added one that began with `++ ` renders as
  // `+++ …`. Skipping every such line therefore undercounted any diff touching
  // a SQL or Lua `--` comment or a Markdown `---` rule. Counting the lines each
  // hunk declares is what tells the two apart — a hunk is over when its own
  // `@@ -a,b +c,d @@` has been consumed, and the file-header state resumes.
  let oldLeft = 0;
  let newLeft = 0;
  const len = body.length;
  for (let pos = 0; pos <= len; ) {
    const nl = body.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    const first = pos < end ? body.charCodeAt(pos) : -1;
    if (oldLeft <= 0 && newLeft <= 0) {
      if (first === 64 /* '@' */) {
        const line = body.slice(pos, end);
        const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunk !== null) {
          // A missing count means one line, per the unified-diff grammar.
          oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
          newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
      }
      if (
        end - pos >= 3 &&
        ((first === 45 /* '-' */ && body.charCodeAt(pos + 1) === 45 && body.charCodeAt(pos + 2) === 45) ||
          (first === 43 /* '+' */ && body.charCodeAt(pos + 1) === 43 && body.charCodeAt(pos + 2) === 43))
      ) {
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
    }
    if (first === 43 /* '+' */) {
      added += 1;
      newLeft -= 1;
    } else if (first === 45 /* '-' */) {
      removed += 1;
      oldLeft -= 1;
    } else {
      oldLeft -= 1;
      newLeft -= 1;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { added, removed };
}

/**
 * Whether a body is a real diff rather than a file's raw text.
 *
 * `write` carries the file's contents verbatim (the server reads
 * `input.content`), so counting its `-` lines would turn a Markdown bullet into
 * a deletion. A body counts as a diff when every non-empty line carries a diff
 * prefix — which is what the `edit` path produces (unified diff, or `- old` /
 * `+ new` synthesized by the data layer).
 */
export function diffShaped(body: string): boolean {
  const len = body.length;
  let hasNonEmpty = false;
  for (let pos = 0; pos <= len; ) {
    const nl = body.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    if (end > pos) {
      hasNonEmpty = true;
      const ch = body.charCodeAt(pos);
      // Must start with '+', '-', ' ', '@', or '\\'.
      if (ch !== 43 && ch !== 45 && ch !== 32 && ch !== 64 && ch !== 92) {
        return false;
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return hasNonEmpty;
}

/**
 * The `+A -R` totals for a row, or null when the row shows no stat.
 *
 * DSH drops the stat on a row that settled with a cue (error/stopped) — the
 * summary has already become the error line — and only counts a real diff. A
 * `write` body of raw contents therefore yields null instead of a fabricated
 * `+0 -3`; giving `write` a real hunk diff is the next phase's job.
 */
export function diffStat(data: {
  readonly diff: boolean;
  readonly body: string;
  readonly status: string;
}): DiffTotals | null {
  if (data.status === "failed" || data.status === "canceled") return null;
  if (!data.diff) return null;
  const totals = diffTotals(data.body);
  if (totals.added + totals.removed === 0) return null;
  return diffShaped(data.body) ? totals : null;
}

/* -------------------------------------------------------------------------- */
/* Card head (DSH's `CodeToolbar`)                                            */
/* -------------------------------------------------------------------------- */

/** `.heading { gap: 12px }` between the language tag and the title. */
export const CARD_HEAD_GAP = 12;
/** `font: 11px/18px` on the whole banner; the language tag is monospace. */
export const CARD_HEAD_FONT_SIZE = 11;
export const CARD_HEAD_LINE_HEIGHT = 18;
/** `.status { margin-right: 8px }`, so the copy control is not glued to it. */
export const CARD_HEAD_STATUS_MARGIN_RIGHT = 8;
/** `.actions { gap: 4px }`. */
export const CARD_HEAD_ACTION_GAP = 4;

/** `.heading { gap: 12px; min-width: 0 }` — the language tag and the title. */
export function cardHeadHeadingStyle(): {
  flexDirection: "row";
  alignItems: "baseline";
  gap: number;
  flexShrink: number;
  minWidth: number;
} {
  return { flexDirection: "row", alignItems: "baseline", gap: CARD_HEAD_GAP, flexShrink: 1, minWidth: 0 };
}

/** `.actions { gap: 4px }` — the status and the copy control. */
export function cardHeadActionsStyle(): {
  flexDirection: "row";
  alignItems: "center";
  gap: number;
  flexShrink: number;
} {
  return { flexDirection: "row", alignItems: "center", gap: CARD_HEAD_ACTION_GAP, flexShrink: 0 };
}

/** The language tag: `--dsw-alias-label-tertiary`, monospace, never shrunk. */
export function cardHeadLangTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CARD_HEAD_FONT_SIZE,
    lineHeight: CARD_HEAD_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** The title (usually the path): tertiary, one line, ellipsised by the caller. */
export function cardHeadTitleTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 1,
    fontSize: CARD_HEAD_FONT_SIZE,
    lineHeight: CARD_HEAD_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** The status slot DSH uses for the read card's `显示 X / Y 行`. */
export function cardHeadStatusTextStyle(colors: TokenColors): {
  flexShrink: number;
  marginRight: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    marginRight: CARD_HEAD_STATUS_MARGIN_RIGHT,
    fontSize: CARD_HEAD_FONT_SIZE,
    lineHeight: CARD_HEAD_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** The copy control: DSH's `.copyButton`, 13px secondary, no chrome of its own. */
export function cardHeadActionTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontSize: ROW_FONT_SIZE,
    lineHeight: SEARCH_SUMMARY_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/* -------------------------------------------------------------------------- */
/* Search block (DSH's `SearchBlock`)                                         */
/* -------------------------------------------------------------------------- */

/** `.summary { font: var(--dsw-font-xs-13) }` = 13px/20px, one ellipsised line. */
export const SEARCH_SUMMARY_FONT_SIZE = 13;
export const SEARCH_SUMMARY_LINE_HEIGHT = 20;
/** `--dsl-search-line-height: 22px` on every row (a `min-height`, not a line box). */
export const SEARCH_LINE_MIN_HEIGHT = 22;
/** `.line { padding-left: 14px }`. */
export const SEARCH_LINE_PADDING_LEFT = 14;
/** `.fileHeader { gap: 8px }` between a group's path and its match count. */
export const SEARCH_FILE_GAP = 8;
/** `.empty { padding: 12px 14px }`. */
export const SEARCH_EMPTY_PADDING_VERTICAL = 12;
export const SEARCH_EMPTY_PADDING_HORIZONTAL = 14;

/** The statistics line: 13/20 secondary, takes the free space, one line. */
export function searchSummaryTextStyle(colors: TokenColors): {
  flex: number;
  minWidth: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flex: 1,
    minWidth: 0,
    fontSize: SEARCH_SUMMARY_FONT_SIZE,
    lineHeight: SEARCH_SUMMARY_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/**
 * One search row's box: a 22px slot, indented 14px.
 *
 * DSH keeps matches on one line (`white-space: pre`) and scrolls sideways; RN
 * has no `pre`, so the renderer puts these rows inside a horizontal scroll view
 * and the text is never asked to shrink (`flexShrink: 0` on the text styles).
 */
export function searchLineStyle(): {
  flexDirection: "row";
  alignItems: "flex-start";
  minHeight: number;
  paddingLeft: number;
} {
  return {
    flexDirection: "row",
    alignItems: "flex-start",
    minHeight: SEARCH_LINE_MIN_HEIGHT,
    paddingLeft: SEARCH_LINE_PADDING_LEFT,
  };
}

/** The same slot for a file group's header, which sets its own side padding. */
export function searchFileHeadStyle(): {
  flexDirection: "row";
  alignItems: "flex-start";
  gap: number;
  minHeight: number;
  paddingHorizontal: number;
} {
  return {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: SEARCH_FILE_GAP,
    minHeight: SEARCH_LINE_MIN_HEIGHT,
    paddingHorizontal: SEARCH_LINE_PADDING_LEFT,
  };
}

/** A match's `行号: ` prefix — 11/19 monospace, tertiary, never shrunk. */
export function searchLineNumberTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** A match line's text — grey like the rest of the card, never shrunk (it scrolls). */
export function searchLineTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** A group's path: bold 600 grey, DSH's `.filePath` weight on our muted colour. */
export function searchFilePathTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontWeight: "600";
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    fontWeight: "600",
    color: colors.foregroundMuted,
  };
}

/** A group's match count: tertiary, DSH's `.fileCount`. */
export function searchFileCountTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** `.empty { padding: 12px 14px }`, tertiary. */
export function searchEmptyTextStyle(colors: TokenColors): {
  paddingVertical: number;
  paddingHorizontal: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    paddingVertical: SEARCH_EMPTY_PADDING_VERTICAL,
    paddingHorizontal: SEARCH_EMPTY_PADDING_HORIZONTAL,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/* -------------------------------------------------------------------------- */
/* Read block (DSH's `ReadBlock`)                                             */
/* -------------------------------------------------------------------------- */

/** `.gutter { margin-right: 12px }`, between the line number and the code. */
export const READ_GUTTER_MARGIN = 12;
/**
 * The gutter's width in DSH is `max(3, digits)ch` — a `ch` is the width of `0` in
 * the current font, and RN has no `ch`, so the same measure is taken here as
 * `0.6em` of the 11px code size.
 */
export const READ_GUTTER_MIN_DIGITS = 3;
export const READ_GUTTER_CHAR_WIDTH = 6.6;

/** The gutter's width for the widest line number in the block, in device px. */
export function readGutterWidth(digits: number): number {
  return Math.max(READ_GUTTER_MIN_DIGITS, digits) * READ_GUTTER_CHAR_WIDTH;
}

/** One read row: gutter + content, kept on one line. */
export function readLineStyle(): {
  flexDirection: "row";
  alignItems: "flex-start";
  minHeight: number;
} {
  return { flexDirection: "row", alignItems: "flex-start", minHeight: CODE_LINE_HEIGHT };
}

/** The line number: right-aligned, tertiary, and never selected (see renderer). */
export function readGutterTextStyle(colors: TokenColors, digits: number): {
  width: number;
  marginRight: number;
  textAlign: "right";
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    width: readGutterWidth(digits),
    marginRight: READ_GUTTER_MARGIN,
    textAlign: "right",
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** The code itself: grey like the card's chrome, never shrunk (it scrolls instead). */
export function readLineTextStyle(colors: TokenColors): {
  flexShrink: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    flexShrink: 0,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** A diff row's path header and hunk header share one muted line style. */
export function diffChromeTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CODE_FONT_SIZE,
    lineHeight: CODE_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/* -------------------------------------------------------------------------- */
/* Web block (DSH's `WebBlock`)                                               */
/* -------------------------------------------------------------------------- */

/** `.fetch { gap: 6px }` between the URL and its status row. */
export const WEB_GAP = 6;
/** `.fetchUrl { font-family: code; font-size: 13px; line-height: 19px }`. */
export const WEB_URL_FONT_SIZE = 13;
export const WEB_URL_LINE_HEIGHT = 19;
/** `.fetchMeta { gap: 12px }`, `.status { font: 13px/20px }`. */
export const WEB_META_GAP = 12;
export const WEB_STATUS_FONT_SIZE = 13;
export const WEB_STATUS_LINE_HEIGHT = 20;
export const WEB_SOURCE_GAP = 10;
/**
 * RN has no `<ol>` and no `value` attribute, so the reference number is drawn as
 * a column of its own. DSH reserves `2.5em` of padding for it (~32px against the
 * 13px list font); the column here is that measure, minus the gap it already has.
 */
export const WEB_SOURCE_INDEX_WIDTH = 24;
export const WEB_SOURCE_INDEX_GAP = 8;
/** `.sourceLink { font-size: 14px; line-height: 20px; font-weight: 500 }`. */
export const WEB_SOURCE_LINK_FONT_SIZE = 14;
export const WEB_SOURCE_LINK_LINE_HEIGHT = 20;
/** `.snippet { margin-top: 2px; font-size: 13px; line-height: 19px }`. */
export const WEB_SNIPPET_FONT_SIZE = 13;
export const WEB_SNIPPET_LINE_HEIGHT = 19;
export const WEB_SNIPPET_MARGIN_TOP = 2;
/** `.published { margin-top: 2px; font: 13px/20px }`, and `.truncated` too. */
export const WEB_PUBLISHED_LINE_HEIGHT = 20;

/** The fetch shape's column: URL over a status/truncation row. */
export function webFetchStyle(): {
  flexDirection: "column";
  gap: number;
} {
  return { flexDirection: "column", gap: WEB_GAP };
}

/** The fetch URL: link colour, monospace 13/19, weight 500. */
export function webUrlTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontWeight: "500";
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: WEB_URL_FONT_SIZE,
    lineHeight: WEB_URL_LINE_HEIGHT,
    fontWeight: "500",
    color: colors.accent,
  };
}

/** The status row's `HTTP 200`: 13/20 secondary. */
export function webMetaTextStyle(colors: TokenColors): {
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontSize: WEB_STATUS_FONT_SIZE,
    lineHeight: WEB_STATUS_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** `.truncated { margin-top: 8px }` — zeroed inside the fetch card. */
export const WEB_TRUNCATED_MARGIN_TOP = 8;

/** The truncation notes (both shapes): 13/20 tertiary. */
export function webTruncatedTextStyle(
  colors: TokenColors,
  marginTop: number = 0,
): {
  marginTop: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    marginTop,
    fontSize: WEB_STATUS_FONT_SIZE,
    lineHeight: WEB_PUBLISHED_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** One numbered reference row: the number column plus the source. */
export function webSourceRowStyle(): {
  flexDirection: "row";
  alignItems: "flex-start";
  marginBottom: number;
} {
  return { flexDirection: "row", alignItems: "flex-start", marginBottom: WEB_SOURCE_GAP };
}

/** The reference number: right-aligned in its own column, muted. */
export function webSourceIndexTextStyle(colors: TokenColors): {
  width: number;
  marginRight: number;
  textAlign: "right";
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    width: WEB_SOURCE_INDEX_WIDTH,
    marginRight: WEB_SOURCE_INDEX_GAP,
    textAlign: "right",
    fontSize: WEB_SNIPPET_FONT_SIZE,
    lineHeight: WEB_SOURCE_LINK_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** A source's title (or hostname): link colour, 14/20, weight 500. */
export function webSourceLinkTextStyle(colors: TokenColors): {
  fontSize: number;
  lineHeight: number;
  fontWeight: "500";
  color: string;
} {
  return {
    fontSize: WEB_SOURCE_LINK_FONT_SIZE,
    lineHeight: WEB_SOURCE_LINK_LINE_HEIGHT,
    fontWeight: "500",
    color: colors.accent,
  };
}

/** A source's snippet: 13/19 secondary, 2px under the title. */
export function webSnippetTextStyle(colors: TokenColors): {
  marginTop: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    marginTop: WEB_SNIPPET_MARGIN_TOP,
    fontSize: WEB_SNIPPET_FONT_SIZE,
    lineHeight: WEB_SNIPPET_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/** A source's date: 13/20 tertiary, 2px under the snippet. */
export function webPublishedTextStyle(colors: TokenColors): {
  marginTop: number;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    marginTop: WEB_SNIPPET_MARGIN_TOP,
    fontSize: WEB_SNIPPET_FONT_SIZE,
    lineHeight: WEB_PUBLISHED_LINE_HEIGHT,
    color: colors.foregroundMuted,
  };
}

/* -------------------------------------------------------------------------- */
/* Goal result card                                                           */
/* -------------------------------------------------------------------------- */

/**
 * DSH's details card for the goal tools (`dsh-client-ui-tool`'s
 * `ToolDetails.module.css`): a title line, then `.fields` 6px below it as a
 * `5.5em | 1fr` grid with a 12px column gap and 4px between rows; the label is
 * the caption colour. At the row's 13px that 5.5em is 71.5px, rounded to 72.
 */
export const GOAL_FIELDS_MARGIN_TOP = 6;
export const GOAL_FIELD_ROW_GAP = 4;
export const GOAL_FIELD_COLUMN_GAP = 12;
export const GOAL_FIELD_LABEL_WIDTH = 72;
export const GOAL_CARD_LINE_HEIGHT = 20;

/* -------------------------------------------------------------------------- */
/* Unified process-layer & content/GenUI baseline tokens                      */
/* -------------------------------------------------------------------------- */

/**
 * Shared editorial typography baseline for assistant prose and GenUI surfaces.
 *
 * Matches `client/assistant-stream.tsx` (15px / 21px body, 12px / 19px code)
 * so assistant text and inline GenUI blocks read as one continuous document
 * separated cleanly from the quieter 13px / 24px process layer above.
 */
export const CONTENT_FONT_SIZE = 15;
export const CONTENT_LINE_HEIGHT = 21;
export const CONTENT_CODE_FONT_SIZE = 12;
export const CONTENT_CODE_LINE_HEIGHT = 19;

/** Vertical breathing padding around assistant prose segments. */
export const CONTENT_PADDING_VERTICAL = 12;
/** Vertical breathing margin around GenUI blocks/cards separating them from prose & process rows. */
export const CONTENT_BLOCK_MARGIN_VERTICAL = 8;
/** Minimum breathing separation between a process-layer group and a content-layer block. */
export const PROCESS_TO_CONTENT_GAP = 8;

/** De-noised GenUI outer card radius (replaces heavier 12-16px boxes). */
export const GENUI_CARD_RADIUS = 10;
/** Nested sub-container radius inside a GenUI card. */
export const GENUI_SUBCARD_RADIUS = 8;
/** Inner horizontal & vertical padding for a de-noised GenUI card. */
export const GENUI_CARD_PADDING_HORIZONTAL = 14;
export const GENUI_CARD_PADDING_VERTICAL = 12;
/** Default vertical stack gap inside a GenUI card. */
export const GENUI_CARD_GAP = 10;

/**
 * Frameless 2px vertical semantic rail for expanded process blocks.
 *
 * Identical to {@link framelessBlockStyle} with an optional semantic rail
 * colour override (e.g. `colors.statusDanger` for error details or
 * `colors.statusWarning` for exhausted fallback notices).
 */
export function framelessRailStyle(
  colors: TokenColors,
  railColor?: string,
): {
  paddingLeft: number;
  borderLeftWidth: number;
  borderLeftColor: string;
  gap: number;
} {
  return {
    paddingLeft: FRAMELESS_PADDING_LEFT,
    borderLeftWidth: FRAMELESS_BORDER_WIDTH,
    borderLeftColor: railColor ?? colors.border,
    gap: FRAMELESS_GAP,
  };
}

/** Indented wrapper aligning a process row's expanded rail under its head icon. */
export function processExpandedContainerStyle(): {
  marginLeft: number;
  gap: number;
} {
  return {
    marginLeft: BODY_INDENT,
    gap: ROW_GAP,
  };
}

/** Shared body text style for content-layer prose and GenUI paragraphs (15/21). */
export function contentBodyTextStyle(colors: TokenColors): {
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontSize: CONTENT_FONT_SIZE,
    lineHeight: CONTENT_LINE_HEIGHT,
    color: colors.foreground,
  };
}

/** Shared code text style for content-layer and GenUI code surfaces (12/19). */
export function contentCodeTextStyle(colors: TokenColors): {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  color: string;
} {
  return {
    fontFamily: CODE_FONT_FAMILY,
    fontSize: CONTENT_CODE_FONT_SIZE,
    lineHeight: CONTENT_CODE_LINE_HEIGHT,
    color: colors.foreground,
  };
}

/**
 * De-noised GenUI card surface container aligned with `PluginTheme["colors"]`:
 * 10px radius, hairline border, quiet `surface1` fill, and 8px vertical breathing room.
 */
export function genuiCardStyle(
  colors: TokenColors,
  hairline: number = HAIRLINE,
): {
  borderRadius: number;
  borderWidth: number;
  borderColor: string;
  backgroundColor: string;
  paddingHorizontal: number;
  paddingVertical: number;
  marginVertical: number;
  gap: number;
} {
  return {
    borderRadius: GENUI_CARD_RADIUS,
    borderWidth: hairline,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    paddingHorizontal: GENUI_CARD_PADDING_HORIZONTAL,
    paddingVertical: GENUI_CARD_PADDING_VERTICAL,
    marginVertical: CONTENT_BLOCK_MARGIN_VERTICAL,
    gap: GENUI_CARD_GAP,
  };
}
