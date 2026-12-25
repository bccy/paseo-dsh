/**
 * What a reasoning row previews while collapsed.
 *
 * Copied from DSH's `ReasoningRow`, which is the authority here:
 *
 * ```js
 * const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text);
 * const summary = summaryText.replaceAll("**", "");
 * ```
 *
 * So a settled row previews its **first** line — not the last one it happened to
 * end on — and a streaming row previews the first line of the latest *completed*
 * paragraph, so the text advances a paragraph at a time instead of flickering on
 * every token. The row's own title is always "思考" (`message.think`); the
 * "已思考" string DSH has is for its collapsed whole-turn summary, a different
 * element.
 *
 * Pure functions, so the behaviour can be asserted without a device.
 *
 * @module dsh-paseo/client/thinking-text
 */

/** DSH's `firstLine`: everything before the first newline. */
export function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

/** DSH's `latestCompletedParagraphFirstLine`. */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  for (;;) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd =
      nextParagraph === null
        ? text.length
        : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

/**
 * The collapsed preview for one reasoning row.
 *
 * `running` means "this block is the streaming tail", which for us is the same
 * signal the shimmer uses (`growing`).
 */
export function reasoningPreview(text: string, running: boolean): string {
  const summary = running ? latestCompletedParagraphFirstLine(text) : firstLine(text);
  return summary.replaceAll("**", "");
}

/**
 * Rough advance width of one character, in ems.
 *
 * CJK and emoji are about one em wide; Latin letters, digits and punctuation
 * about 0.55. Good enough to fill a preview line — this is a window, not a
 * layout pass.
 */
export function advanceEm(ch: string): number {
  return (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1 : 0.55;
}

/**
 * The **tail** of a thought, windowed to the `width` a single line has.
 *
 * This deliberately replaces `latestCompletedParagraphFirstLine` for the running
 * state. That rule only advances once the newest paragraph *contains a newline*,
 * so one long paragraph froze the preview while the expanded view kept growing.
 *
 * The window is measured in ems, not characters: counting every character as one
 * em left an all-Latin tail at ~58% of the line and a mixed one at ~65%, which
 * read as "the line got shorter". Only the tail is read — flattening the whole
 * thought on every frame would be O(n) per render. The trailing `…` marks that
 * more is still arriving (and that the line was cut) and costs one em.
 */
export function streamingTail(text: string, width: number, fontSize: number): string {
  if (!(width > 0) || !(fontSize > 0)) return "";
  const budget = width / fontSize;
  // Enough of the tail that even an all-narrow stretch can fill the budget.
  const from = Math.max(0, text.length - Math.ceil(budget / 0.55) - 2);
  const chars = [...text.slice(from).replaceAll("**", "").replace(/\s+/gu, " ").trim()];
  if (chars.length === 0) return "";
  /** Index of the first character that fits `limit` ems, walking from the end. */
  const firstFitting = (limit: number): number => {
    let used = 0;
    let start = chars.length;
    while (start > 0) {
      const em = advanceEm(chars[start - 1]);
      if (used + em > limit) break;
      used += em;
      start -= 1;
    }
    return start;
  };
  if (firstFitting(budget) === 0) return chars.join("");
  return `${chars.slice(firstFitting(Math.max(0.55, budget - 1))).join("")}…`;
}

/**
 * Flatten a live thinking stream (either raw DSH text or accumulated Chinese
 * translation) into one clean single-line string for leftward marquee
 * scrolling: removes line breaks, line-start Markdown prefixes (`#`, `>`,
 * unordered bullets), `**` / `` ` `` markers, and awkward ASCII spaces after
 * full-width CJK punctuation so the single-line stream reads cleanly.
 */
export function normalizeLeftScrollStream(text: string): string {
  return text
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]+|[-*•][ \t]+)/gmu, "")
    .replace(/\r?\n+/gu, " ")
    .replaceAll("**", "")
    .replaceAll("`", "")
    .replace(/…+$/u, "")
    .replace(/[ \t]+/gu, " ")
    .replace(/([。！？；：，、）】》」』])[ ]+/gu, "$1")
    .trim();
}

export function normalizeMarqueeUpdate(
  text: string,
  previous: { source: string; normalized: string } | null,
): string {
  if (!previous || !text.startsWith(previous.source)) return normalizeLeftScrollStream(text);
  if (text === previous.source) return previous.normalized;
  let boundary = previous.source.length - 1;
  while (boundary >= 0 && /[\s#>*•`…-]/u.test(previous.source[boundary]!)) boundary -= 1;
  if (boundary < 0) return normalizeLeftScrollStream(text);
  const anchor = previous.source[boundary]!;
  const prefixEnd = previous.normalized.lastIndexOf(anchor);
  if (prefixEnd < 0) return normalizeLeftScrollStream(text);
  return previous.normalized.slice(0, prefixEnd) + normalizeLeftScrollStream(text.slice(boundary));
}

export function createMarqueeLineFilter() {
  const seen = new Set<string>();
  let previous = "";
  let lineStart = 0;
  let committed = "";
  return (source: string, finished: boolean): string => {
    if (!source.startsWith(previous)) {
      seen.clear();
      lineStart = 0;
      committed = "";
    }
    const scanFrom = previous.length;
    previous = source;
    let newline = source.indexOf("\n", scanFrom);
    while (newline !== -1) {
      const line = source.slice(lineStart, newline);
      const key = line.trim();
      if (!seen.has(key)) {
        committed += line + "\n";
        if (key.length >= 24 && countCodePoints(key) >= 24) seen.add(key);
      }
      lineStart = newline + 1;
      newline = source.indexOf("\n", lineStart);
    }
    if (lineStart === 0) return source;
    const tail = source.slice(lineStart);
    const candidate = tail.trim();
    if (seen.has(candidate)) return committed;
    if (!finished && candidate !== "") {
      for (const line of seen) {
        if (line.startsWith(candidate)) return committed;
      }
    }
    return committed + tail;
  };
}

/**
 * Buffered generation-rate character cursor for the fallback collapsed thinking stream.
 *
 * Spreads bursty/translated paragraph arrivals across a `1.35s` cushion horizon so
 * sentence-by-sentence chunks glide continuously until the next paragraph arrives
 * (never rushing in 200ms and stalling), while steady-state speed (`backlog / 1.35`)
 * still locks 1:1 onto fast continuous generation.
 */
export function advanceLeftScrollCursor(
  current: number,
  target: number,
  dtMs: number,
): number {
  if (!Number.isFinite(target) || target <= 0) return 0;
  if (!Number.isFinite(current) || current < 0) return 0;
  if (target <= current) return target;
  if (!Number.isFinite(dtMs) || dtMs <= 0) return current;
  const clampedDt = Math.min(dtMs, 50);
  const backlog = target - current;
  const charsPerSec = Math.min(26, Math.max(6.5, backlog / 1.35));
  return Math.min(target, current + (charsPerSec * clampedDt) / 1000);
}

/** Gentle drift floor (px/s, ~6.5 Chinese chars/sec) so inter-paragraph tails keep moving smoothly. */
export const SMOOTH_MARQUEE_MIN_PX_PER_SEC = 85;
/**
 * Mobile OLED & full-row `SweepNative` anti-strobe ceiling (px/s, ~26 Chinese chars/sec):
 * - Keeps per-frame step <=2.8pt @120Hz / <=5.6pt @60Hz so full-row 3-beam shimmer +
 *   leftward marquee stay cleanly fused without multi-layer stroboscopic trails.
 * - Tracks normal/paragraph generation 1:1 via `backlogPx / 1.35` inside [85, 340] px/s.
 */
export const SMOOTH_MARQUEE_MAX_PX_PER_SEC = 340;
/**
 * Cushion horizon (seconds) bridging sentence/paragraph thinking chunks (`0.8–1.8s` apart):
 * - Paragraph chunks spread smoothly across ~1.35s so the bar never stops dead waiting.
 * - Continuous fast streams still converge to exact 1:1 generation speed (`v* = backlog* / 1.35 = V_gen`).
 */
export const SMOOTH_MARQUEE_HORIZON_SEC = 1.35;

/** High-backlog adaptive catch-up ceiling (px/s, ~108 Chinese chars/sec) so fast reasoning stays near the live tail. */
export const SMOOTH_MARQUEE_CATCHUP_MAX_PX_PER_SEC = 1400;
/** Drain-phase velocity bounds when finishing remaining thinking tail after stream settles. */
export const SMOOTH_MARQUEE_DRAIN_MIN_PX_PER_SEC = 280;
export const SMOOTH_MARQUEE_DRAIN_MAX_PX_PER_SEC = 1600;

/**
 * Dynamic marquee velocity curve: gentle `[85, 340] px/s` for small/normal
 * tails, ramping smoothly up to `1400 px/s` when large model bursts pile up
 * so collapsed thinking stays right behind the live tail, and accelerating
 * cleanly during final drain (`draining = true`) to reach the very end.
 */
export function computeDynamicMarqueeVelocityPxPerSec(
  totalBacklogPx: number,
  draining = false,
): number {
  if (!Number.isFinite(totalBacklogPx) || totalBacklogPx <= 0) return 0;
  if (draining) {
    return Math.min(
      SMOOTH_MARQUEE_DRAIN_MAX_PX_PER_SEC,
      Math.max(SMOOTH_MARQUEE_DRAIN_MIN_PX_PER_SEC, totalBacklogPx / 0.65),
    );
  }
  if (totalBacklogPx <= 420) {
    return Math.min(
      SMOOTH_MARQUEE_MAX_PX_PER_SEC,
      Math.max(SMOOTH_MARQUEE_MIN_PX_PER_SEC, totalBacklogPx / 1.2),
    );
  }
  return Math.min(
    SMOOTH_MARQUEE_CATCHUP_MAX_PX_PER_SEC,
    SMOOTH_MARQUEE_MAX_PX_PER_SEC + (totalBacklogPx - 420) * 1.15,
  );
}

/**
 * Continuous sub-pixel advancement (in CSS pixels) for 60/120fps GPU-composited
 * leftward marquee scrolling on Web/Safari, with optional velocity smoothing and
 * adaptive backlog catch-up so fast bursts keep up with the live tail.
 */
export function advanceSmoothPixelOffset(
  currentPx: number,
  targetPx: number,
  dtMs: number,
  prevVelocityPxPerSec?: number,
  adaptiveCatchup = false,
  draining = false,
): number {
  if (!Number.isFinite(targetPx) || targetPx <= 0) return 0;
  if (!Number.isFinite(currentPx) || currentPx < 0) return 0;
  if (targetPx <= currentPx) return targetPx;
  if (!Number.isFinite(dtMs) || dtMs <= 0) return currentPx;
  const clampedDt = Math.min(dtMs, 50);
  const backlogPx = targetPx - currentPx;
  const desiredPxPerSec = adaptiveCatchup
    ? computeDynamicMarqueeVelocityPxPerSec(backlogPx, draining)
    : Math.min(
        SMOOTH_MARQUEE_MAX_PX_PER_SEC,
        Math.max(SMOOTH_MARQUEE_MIN_PX_PER_SEC, backlogPx / SMOOTH_MARQUEE_HORIZON_SEC),
      );
  const pxPerSec =
    prevVelocityPxPerSec !== undefined &&
    Number.isFinite(prevVelocityPxPerSec) &&
    prevVelocityPxPerSec > 1
      ? prevVelocityPxPerSec +
        (desiredPxPerSec - prevVelocityPxPerSec) * (1 - Math.exp(-clampedDt / 90))
      : desiredPxPerSec;
  return Math.min(targetPx, currentPx + (pxPerSec * clampedDt) / 1000);
}

/**
 * Computes the `Animated.timing` duration (ms) for iOS/Android native-driver
 * smooth leftward marquee scrolling using the exact same 1:1 generation-rate
 * tracking horizon as {@link advanceSmoothPixelOffset}.
 */
export function computeSmoothMarqueeDurationMs(distancePx: number): number {
  if (!Number.isFinite(distancePx) || distancePx <= 0) return 0;
  const pxPerSec = Math.min(
    SMOOTH_MARQUEE_MAX_PX_PER_SEC,
    Math.max(SMOOTH_MARQUEE_MIN_PX_PER_SEC, distancePx / SMOOTH_MARQUEE_HORIZON_SEC),
  );
  return Math.max(16, Math.round((distancePx / pxPerSec) * 1000));
}

export interface PacedMarqueeStep {
  readonly velocityPxPerSec: number;
  readonly durationMs: number;
}

/**
 * Velocity-continuous segment planner for native-driver leftward marquee
 * handoffs. Uses `totalBacklogPx` (mounted + estimated queued off-window tail)
 * for dynamic catch-up speed, and `segmentPx` (current measured target delta)
 * for the active timing duration.
 */
export function computePacedMarqueeStep(
  segmentPx: number,
  dtSinceLastMs: number,
  prevVelocityPxPerSec = 0,
  totalBacklogPx = segmentPx,
  draining = false,
): PacedMarqueeStep {
  if (!Number.isFinite(segmentPx) || segmentPx <= 0) {
    return { velocityPxPerSec: 0, durationMs: 0 };
  }
  const effectiveBacklog =
    Number.isFinite(totalBacklogPx) && totalBacklogPx > segmentPx ? totalBacklogPx : segmentPx;
  const desired = computeDynamicMarqueeVelocityPxPerSec(effectiveBacklog, draining);
  let velocity = desired;
  if (Number.isFinite(prevVelocityPxPerSec) && prevVelocityPxPerSec > 1) {
    const rawDt = Number.isFinite(dtSinceLastMs) && dtSinceLastMs > 0 ? dtSinceLastMs : 0;
    const dt = Math.min(Math.max(rawDt, 90), 250);
    const alpha = 1 - Math.exp(-dt / 90);
    velocity = prevVelocityPxPerSec + (desired - prevVelocityPxPerSec) * alpha;
  }
  const minVel = draining ? SMOOTH_MARQUEE_DRAIN_MIN_PX_PER_SEC : SMOOTH_MARQUEE_MIN_PX_PER_SEC;
  const maxVel = draining
    ? SMOOTH_MARQUEE_DRAIN_MAX_PX_PER_SEC
    : SMOOTH_MARQUEE_CATCHUP_MAX_PX_PER_SEC;
  const clampedVelocity = Math.min(maxVel, Math.max(minVel, velocity));
  return {
    velocityPxPerSec: clampedVelocity,
    durationMs: Math.max(16, Math.round((segmentPx / clampedVelocity) * 1000)),
  };
}

/**
 * Computes the adaptive number of mounted native marquee chunks so standard
 * CJK streams stay at `minWindow` (4 chunks) while narrow Latin chunks expand
 * on demand so mounted width can always clear the retirement threshold.
 */
export function computeAdaptiveNativeWindowSize(params: {
  readonly retiredCount: number;
  readonly totalChunks: number;
  readonly chunkWidths: readonly (number | undefined)[];
  readonly lineWidth: number;
  readonly retireMarginPx: number;
  readonly minWindow?: number;
  readonly maxWindow?: number;
  readonly runwayPadPx?: number;
}): number {
  const {
    retiredCount,
    totalChunks,
    chunkWidths,
    lineWidth,
    retireMarginPx,
    minWindow = 4,
    maxWindow = 8,
    runwayPadPx = 64,
  } = params;
  const available = Math.max(0, totalChunks - retiredCount);
  if (available <= minWindow || !(lineWidth > 0)) return Math.min(available, minWindow);

  const firstW = chunkWidths[retiredCount];
  if (!(typeof firstW === "number" && Number.isFinite(firstW) && firstW >= 0)) {
    return Math.min(available, minWindow);
  }

  const retireThreshold = firstW + lineWidth + retireMarginPx;
  const comfortableTarget = retireThreshold + runwayPadPx;
  const softLimit = Math.min(available, maxWindow);

  let win = minWindow;
  while (win < available) {
    let sum = 0;
    let allMeasured = true;
    for (let i = retiredCount; i < retiredCount + win; i += 1) {
      const w = chunkWidths[i];
      if (typeof w === "number" && Number.isFinite(w) && w >= 0) {
        sum += w;
      } else {
        allMeasured = false;
        break;
      }
    }
    if (!allMeasured) break;
    if (win < softLimit ? sum >= comfortableTarget : sum > retireThreshold + 16) break;
    win += 1;
  }
  return win;
}

/** Quantizes the native marquee track container width into coarse 1024pt buckets. */
export function computeBucketedTrackWidth(
  retiredWidth: number,
  windowChunkCount: number,
  chunkChars: number,
  fontSize: number,
  lineWidth: number,
  rightFadePx: number,
  bucketPx = 1024,
): number {
  const safeRetired = Number.isFinite(retiredWidth) && retiredWidth > 0 ? retiredWidth : 0;
  const safeLine = Number.isFinite(lineWidth) && lineWidth > 0 ? lineWidth : 0;
  const minNeeded =
    safeRetired + Math.max(1, windowChunkCount) * Math.max(1, chunkChars) * fontSize * 1.85 + safeLine + rightFadePx + 256;
  const step = Math.max(256, bucketPx);
  return Math.ceil(minNeeded / step) * step;
}

/**
 * Splits a flattened marquee stream into code-point-safe fixed-size chunks so
 * native iOS `UILabel` backing textures stay tiny (avoiding the `@3x` 5461pt
 * Metal texture ceiling) and off-screen chunks can retire cleanly into a spacer.
 */
export function splitNativeMarqueeChunks(text: string, chunkChars = 24): string[] {
  if (!text) return [];
  const size = Math.max(1, Math.floor(chunkChars));
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) {
    out.push(chars.slice(i, i + size).join(""));
  }
  return out;
}

/** Left soft-dissolve width (px) on collapsed thinking marquee once scrolling left. */
export const MARQUEE_LEFT_FADE_PX = 36;
/** Right soft-dissolve width (px) + trailing spacer so incoming glyphs never hard-cut. */
export const MARQUEE_RIGHT_FADE_PX = 28;

/**
 * Build a multi-stop cubic Hermite smoothstep (`t^2 * (3 - 2t)`) CSS `mask-image`
 * for the collapsed thinking marquee's left and right edges, eliminating both
 * hard `overflow: hidden` cuts and 2-stop `linear-gradient` Mach-band creases.
 */
export function buildSmoothMarqueeMask(leftFadePx: number, rightFadePx: number): string {
  const L = Number.isFinite(leftFadePx) && leftFadePx >= 1 ? Math.round(leftFadePx * 2) / 2 : 0;
  const R = Number.isFinite(rightFadePx) && rightFadePx >= 1 ? Math.round(rightFadePx * 2) / 2 : 0;
  if (L <= 0 && R <= 0) return "";

  const fmt = (v: number) => (Number.isInteger(v) ? `${v}px` : `${v.toFixed(1)}px`);
  const leftStops =
    L > 0
      ? [
          "transparent 0px",
          `rgba(0, 0, 0, 0.16) ${fmt(L * 0.25)}`,
          `rgba(0, 0, 0, 0.5) ${fmt(L * 0.5)}`,
          `rgba(0, 0, 0, 0.84) ${fmt(L * 0.75)}`,
          `black ${fmt(L)}`,
        ].join(", ")
      : "black 0px";

  const rightStops =
    R > 0
      ? [
          `black calc(100% - ${fmt(R)})`,
          `rgba(0, 0, 0, 0.84) calc(100% - ${fmt(R * 0.75)})`,
          `rgba(0, 0, 0, 0.5) calc(100% - ${fmt(R * 0.5)})`,
          `rgba(0, 0, 0, 0.16) calc(100% - ${fmt(R * 0.25)})`,
          "transparent 100%",
        ].join(", ")
      : "black 100%";

  return `linear-gradient(to right, ${leftStops}, ${rightStops})`;
}

/**
 * Sample cubic Hermite smoothstep (`u^2 * (3 - 2u)`) strip opacities (`2pt`/strip)
 * for native iOS/Android `surface0` marquee edge curtains.
 */
export function buildHermiteEdgeFadeAlphas(
  steps = 14,
  edge: "left" | "right" = "left",
): number[] {
  const count = Math.max(2, Math.floor(steps));
  const out: number[] = [];
  for (let k = 0; k < count; k += 1) {
    const u = edge === "left" ? 1 - (k + 0.5) / count : (k + 0.5) / count;
    const smooth = u * u * (3 - 2 * u);
    out.push(Number(smooth.toFixed(3)));
  }
  return out;
}

/** Count Unicode code points without allocating a full character array. */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** Width (code points) of the soft front-to-back emergence wave in expanded thinking body. */
export const EXPANDED_BLOOM_WAVE_WIDTH = 24;
/** Fixed absolute code-point cell stride inside the expanded bloom wave so fragment strings hit RN `TextMeasureCache`. */
export const EXPANDED_BLOOM_GRID_CHARS = 2;
/** Transparent lookahead characters pre-placed within the current line/paragraph so wrapping stays steady without injecting multi-line transparent air. */
export const EXPANDED_BLOOM_LOOKAHEAD_CHARS = 24;
/** Fixed alignment stride for expanded transparent lookahead tails so tail fragment strings stay stable across frames. */
export const EXPANDED_BLOOM_LOOKAHEAD_GRID_CHARS = 6;
/** Jitter-buffer drain horizon (ms) while batch translations are still arriving (~0.8–1.5s intervals) so consecutive paragraphs flow continuously without sprint-then-pause gaps. */
export const EXPANDED_TRANSLATE_DEJITTER_HORIZON_MS = 1_550;

export interface ExpandedInkPacerOptions {
  /** Wave width in code points (defaults to `EXPANDED_BLOOM_WAVE_WIDTH`). */
  readonly waveWidth?: number;
  /**
   * True while upstream translation batches are still in flight: engages the
   * ~1.55s dejitter absorption horizon so each translated paragraph flows
   * steadily into the next instead of sprinting dry and pausing between batches.
   */
  readonly buffered?: boolean;
}

export interface ExpandedInkPacerStep {
  readonly cursor: number;
  readonly rateCps: number;
}

/**
 * Stateful C1-smooth ink-reveal pacer for expanded thinking bodies.
 *
 * - In `buffered` mode (live or progressive chunked translation still in flight),
 *   absorbs ~0.8–1.5s translation batch latency using a ~1.55s drain horizon
 *   with smooth EMA velocity inertia (220ms accel / 340ms decel) so paragraphs
 *   connect into one continuous stream instead of sprinting and freezing.
 * - Once translation completes (`buffered: false`) or on native non-translated
 *   streams, transitions smoothly into a brisk settle pace without dragging.
 */
export function stepExpandedInkPacer(
  current: number,
  currentRateCps: number,
  target: number,
  dtMs: number,
  options?: ExpandedInkPacerOptions,
): ExpandedInkPacerStep {
  const waveWidth = options?.waveWidth ?? EXPANDED_BLOOM_WAVE_WIDTH;
  const buffered = options?.buffered === true;
  if (!Number.isFinite(target) || target <= 0) {
    return { cursor: 0, rateCps: 0 };
  }
  const settledTarget = target + waveWidth;
  const safeCursor = Number.isFinite(current) && current >= 0 ? current : 0;
  if (safeCursor >= settledTarget) {
    return { cursor: settledTarget, rateCps: 0 };
  }
  const safeRate = Number.isFinite(currentRateCps) && currentRateCps > 0 ? currentRateCps : 0;
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return { cursor: safeCursor, rateCps: safeRate };
  }
  const clampedDt = Math.min(dtMs, 50);
  const unread = Math.max(0, target - safeCursor);

  let desiredRate: number;
  if (buffered) {
    if (unread > 0) {
      const horizonSec = EXPANDED_TRANSLATE_DEJITTER_HORIZON_MS / 1000;
      if (unread <= 200) {
        desiredRate = Math.max(22, unread / horizonSec);
      } else {
        const rateAt200 = 200 / horizonSec;
        desiredRate = Math.min(260, rateAt200 + (unread - 200) * 0.95);
      }
    } else {
      const gentleTail = Math.max(24, waveWidth / 0.65);
      desiredRate = safeRate > 0 ? Math.max(24, Math.min(safeRate, gentleTail)) : gentleTail;
    }
  } else {
    if (unread > 0) {
      desiredRate =
        unread <= 20
          ? 26 + unread * 1.0
          : Math.min(360, 46 + (unread - 20) * 1.7);
    } else {
      desiredRate = Math.max(32, waveWidth / 0.45);
    }
  }

  const startRate = safeRate > 0 ? safeRate : Math.min(desiredRate, buffered ? 32 : 42);
  const tauMs = desiredRate >= startRate ? 220 : 340;
  const blend = 1 - Math.exp(-clampedDt / tauMs);
  const nextRate = startRate + (desiredRate - startRate) * blend;
  const nextCursor = Math.min(settledTarget, safeCursor + (nextRate * clampedDt) / 1000);
  return {
    cursor: nextCursor,
    rateCps: nextCursor >= settledTarget ? 0 : nextRate,
  };
}

export interface LinearGlideStep {
  readonly value: number;
  readonly velocity: number;
  readonly settled: boolean;
}

/**
 * C1-continuous velocity-limited linear glider shared by expanded thinking
 * `< maxHeight` box growth and `ScrollView` bottom-follow (`scrollTo`),
 * turning discrete +21pt/+42pt line wraps into smooth 1–2pt/frame motion.
 */
export function stepLinearScrollGlide(
  current: number,
  velocity: number,
  target: number,
  dtMs: number,
): LinearGlideStep {
  const safeTarget = Number.isFinite(target) && target > 0 ? target : 0;
  const safeCur = Number.isFinite(current) && current > 0 ? current : 0;
  if (safeCur >= safeTarget - 0.35) {
    return { value: safeTarget, velocity: 0, settled: true };
  }
  const safeVel = Number.isFinite(velocity) && velocity > 0 ? velocity : 0;
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return { value: safeCur, velocity: safeVel, settled: false };
  }
  const dtSec = Math.min(dtMs, 50) / 1000;
  const gap = safeTarget - safeCur;
  const desiredVel = Math.min(480, Math.max(28, gap * 4.8));
  const maxAccel = 1_400 + safeVel * 6.5;
  const maxDecel = 1_200 + safeVel * 8.0;
  const nextVel =
    desiredVel >= safeVel
      ? Math.min(desiredVel, safeVel + maxAccel * dtSec)
      : Math.max(desiredVel, safeVel - maxDecel * dtSec);
  const nextVal = safeCur + nextVel * dtSec;
  if (nextVal >= safeTarget - 0.35) {
    return { value: safeTarget, velocity: 0, settled: true };
  }
  return { value: nextVal, velocity: nextVel, settled: false };
}

/**
 * Advance the floating-point code-point wave front for expanded thinking body
 * emergence: stays calm (~24–40 chars/sec) on small incremental chunks while
 * scaling smoothly with backlog (~480ms drain horizon, up to 360 chars/sec) so
 * whole translated paragraphs emerge fluidly without multi-second lag.
 */
export function advanceExpandedInkCursor(
  current: number,
  target: number,
  dtMs: number,
  waveWidth = EXPANDED_BLOOM_WAVE_WIDTH,
): number {
  if (!Number.isFinite(target) || target <= 0) return 0;
  const settledTarget = target + waveWidth;
  if (!Number.isFinite(current) || current < 0) return 0;
  if (current >= settledTarget) return settledTarget;
  if (!Number.isFinite(dtMs) || dtMs <= 0) return current;
  const clampedDt = Math.min(dtMs, 50);
  const unread = Math.max(0, target - current);
  const charsPerSec =
    unread > 0
      ? unread <= 20
        ? 22 + unread * 0.9
        : Math.min(360, 40 + (unread - 20) * 1.65)
      : Math.max(28, waveWidth / 0.55);
  return Math.min(settledTarget, current + (charsPerSec * clampedDt) / 1000);
}

export interface ExpandedBloomSegment {
  readonly text: string;
  /** Smooth alpha in `[0, 1]`; `0` means pre-laid-out invisible lookahead, `1` means settled. */
  readonly alpha: number;
}

/**
 * Build fixed-grid front-to-back emergence runs for an expanded thinking tail.
 *
 * Fragment boundaries are anchored on an absolute `EXPANDED_BLOOM_GRID_CHARS`
 * grid with `settledEnd` locked in phase with `waveEnd`, so React Native's
 * layout-wise `TextMeasureCache` hits across frames when only alpha colors
 * advance at 60Hz, while keeping upcoming text pre-laid-out at `alpha: 0`.
 */
export function buildExpandedBloomSegments(
  text: string | readonly string[],
  waveProgress: number,
  waveWidth = EXPANDED_BLOOM_WAVE_WIDTH,
  settledFloor = 0,
  lookaheadChars = EXPANDED_BLOOM_LOOKAHEAD_CHARS,
): ExpandedBloomSegment[] {
  if (text.length === 0) return [];
  if (!Number.isFinite(waveProgress)) {
    return [{ text: typeof text === "string" ? text : text.join(""), alpha: 1 }];
  }
  const chars = typeof text === "string" ? Array.from(text) : text;
  const len = chars.length;
  if (waveProgress >= len + waveWidth) {
    return [{ text: typeof text === "string" ? text : chars.join(""), alpha: 1 }];
  }

  const grid = EXPANDED_BLOOM_GRID_CHARS;
  const floorEnd = Number.isFinite(settledFloor) ? Math.max(0, Math.min(len, Math.floor(settledFloor))) : 0;
  const rawWaveEnd = Math.ceil(Math.max(0, waveProgress) / grid) * grid;
  const waveEnd = Math.min(len, Math.max(floorEnd, rawWaveEnd));
  const waveGridCells = Math.ceil(Math.max(1, waveWidth) / grid) + 1;
  const anchoredSolid = Math.max(0, waveEnd - waveGridCells * grid);
  const settledEnd = Math.min(waveEnd, Math.max(floorEnd, anchoredSolid));
  const segments: ExpandedBloomSegment[] = [];

  if (settledEnd > 0) {
    segments.push({ text: chars.slice(0, settledEnd).join(""), alpha: 1 });
  }

  let pos = settledEnd;
  while (pos < waveEnd) {
    const nextGrid = Math.floor(pos / grid) * grid + grid;
    const cellEnd = Math.min(waveEnd, nextGrid);
    const age = waveProgress - pos;
    const t = Math.max(0, Math.min(1, age / waveWidth));
    const smooth = t * t * (3 - 2 * t);
    const alpha =
      smooth <= 0.005
        ? 0
        : smooth >= 0.995
          ? 1
          : Math.max(0.01, Math.min(0.99, Math.round(smooth * 100) / 100));
    segments.push({ text: chars.slice(pos, cellEnd).join(""), alpha });
    pos = cellEnd;
  }

  if (waveEnd < len && lookaheadChars > 0) {
    // Pre-lay out a bounded grid-aligned lookahead window strictly within the
    // current paragraph (stop at the first newline) so intra-line wrapping
    // stays steady while newly arrived paragraphs never inject multi-line
    // transparent air that jumps ScrollView height.
    const rawLookEnd = Math.min(len, waveEnd + lookaheadChars);
    let lookEnd = Math.min(
      len,
      Math.ceil(rawLookEnd / EXPANDED_BLOOM_LOOKAHEAD_GRID_CHARS) *
        EXPANDED_BLOOM_LOOKAHEAD_GRID_CHARS,
    );
    for (let i = waveEnd; i < lookEnd; i += 1) {
      if (chars[i] === "\n" || chars[i] === "\r") {
        lookEnd = i;
        break;
      }
    }
    if (lookEnd > waveEnd) {
      segments.push({ text: chars.slice(waveEnd, lookEnd).join(""), alpha: 0 });
    }
  }

  return segments;
}

export interface SettledBodySplitAdvance {
  /** Settled text before the newline run (no trailing newline). */
  readonly frozenDelta: string;
  /** UTF-16 offset in `activeText` where the remaining active tail begins. */
  readonly nextActiveStart: number;
  /** Number of code points consumed from `activeText` (including the newline run). */
  readonly consumedCodePoints: number;
  /** Extra blank lines (`newlineCount - 1`) to preserve as top margin on the active block. */
  readonly gapLines: number;
}

/**
 * Find the furthest newline boundary inside `activeText` that lies strictly
 * before `settledLocalCodePoints` (and leaves non-empty remaining text) so
 * completed paragraphs can freeze into a memoized static `<Text>` while only
 * the live tail paragraph runs ink-bloom rendering.
 */
export function findSettledBodySplit(
  activeText: string,
  settledLocalCodePoints: number,
): SettledBodySplitAdvance | null {
  if (!activeText || settledLocalCodePoints <= 0) return null;
  let cp = 0;
  let maxUtf16 = 0;
  while (maxUtf16 < activeText.length && cp < settledLocalCodePoints) {
    const code = activeText.charCodeAt(maxUtf16);
    if (code >= 0xd800 && code <= 0xdbff && maxUtf16 + 1 < activeText.length) {
      const next = activeText.charCodeAt(maxUtf16 + 1);
      if (next >= 0xdc00 && next <= 0xdfff) maxUtf16 += 1;
    }
    maxUtf16 += 1;
    cp += 1;
  }
  if (maxUtf16 <= 0 || maxUtf16 >= activeText.length) return null;

  const nlRunRe = /(?:\r?\n)+/g;
  let bestStart = -1;
  let bestEnd = -1;
  let bestGapLines = 0;
  let match: RegExpExecArray | null;
  while ((match = nlRunRe.exec(activeText)) !== null) {
    const runStart = match.index;
    const runEnd = runStart + match[0].length;
    if (runEnd > maxUtf16) break;
    if (runStart > 0 && runEnd < activeText.length) {
      bestStart = runStart;
      bestEnd = runEnd;
      const nlCount = (match[0].match(/\n/g) ?? []).length;
      bestGapLines = Math.max(0, nlCount - 1);
    }
  }
  if (bestStart < 0 || bestEnd < 0) return null;
  return {
    frozenDelta: activeText.slice(0, bestStart),
    nextActiveStart: bestEnd,
    consumedCodePoints: countCodePoints(activeText.slice(0, bestEnd)),
    gapLines: bestGapLines,
  };
}

/**
 * Format an observed thinking duration in milliseconds for the right-aligned
 * thinking-row timer.
 *
 * Returns `""` below 100ms (or for non-finite values) so instant or replayed
 * rows never show a noisy `0.0s` badge. Rounds tenths before checking the 60s
 * boundary so `59_950ms`–`59_999ms` formats as `"1m 0s"` rather than `"60.0s"`.
 */
export function formatThinkingDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 100) return "";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSec = Math.floor(tenths / 10);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}
