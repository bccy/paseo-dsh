/**
 * Pure character-by-character "ink fade trail" streaming math for live
 * timeline rows (Plan A: soft trailing fade + subtle leading highlight).
 *
 * Kept free of React and React Native imports so offline harnesses can test
 * the cadence, Unicode code-point slicing, and trail gradients directly under
 * plain Node (`harness/newest-check.cjs`).
 *
 * @module dsh-paseo/client/stream-reveal
 */

/** Number of characters spanned by the soft fade-in trail at the active edge. */
export const STREAM_TRAIL_WIDTH = 5.5;
/** Brief lead-in delay (ms) so the row and leading icon soften in first. */
export const STREAM_LEAD_DELAY_MS = 45;
/** Extra settle time (ms) after the last char appears so its trail finishes. */
export const STREAM_TAIL_SETTLE_MS = 170;
/** Minimum active character-stream duration (ms) at standard pace. */
export const STREAM_MIN_DURATION_MS = 420;
/** Maximum active character-stream duration (ms) at standard pace. */
export const STREAM_MAX_DURATION_MS = 760;
/**
 * Maximum summary code points animated before handing off to native single-line
 * ellipsis. Prevents wasting frames on characters clipped past a phone screen.
 */
export const STREAM_MAX_VISIBLE_CHARS = 48;
/** Minimum interval between rendered stream ticks (~60fps cap). */
export const STREAM_FRAME_INTERVAL_MS = 16;
/** Official 60Hz hard frame interval ceiling (16.6667ms), matching Paseo's `text-reveal.ts`. */
export const MAX_60HZ_FRAME_INTERVAL_MS = 1000 / 60;
/** Official 30Hz indicator step grid (33.3333ms), matching Paseo's `indicator-motion/steps.ts`. */
export const INDICATOR_STEP_MS = 1000 / 30;

/** Whole number of 30Hz indicator steps closest to `periodMs` (at least 1). */
export function getIndicatorSteps(periodMs: number): number {
  return Math.max(1, Math.round(periodMs / INDICATOR_STEP_MS));
}

export interface FrameBudgetState {
  /** Theoretical phase anchor advanced by exact `intervalMs` steps (enforces long-term <= 60.0Hz). */
  readonly anchorMs: number;
  /** Actual timestamp of the most recently emitted frame (prevents duplicate/backwards emits). */
  readonly lastActualMs: number;
}

export interface FrameBudgetStep {
  readonly elapsedMs: number;
  readonly frameAtMs: number;
  readonly state: FrameBudgetState;
}

const MAX_BUDGET_STALL_MS = 250;

/**
 * Phase-anchor frame gate enforcing a strict long-term ceiling (never faster
 * than `Math.max(MAX_60HZ_FRAME_INTERVAL_MS, minIntervalMs)`).
 *
 * Unlike naive remainder resets, advancing `anchorMs` by whole theoretical
 * intervals preserves negative jitter error so continuous slightly-fast ticks
 * (e.g. 16.3ms) cannot exceed 60.0Hz long-term, while genuine 60Hz screens with
 * zero-mean ±0.5ms vsync jitter drop zero frames. Duplicate timestamps are
 * rejected, and backwards clock jumps or long stalls cleanly re-anchor.
 */
export function advanceFrameBudget(
  previous: FrameBudgetState | null,
  timestampMs: number,
  minIntervalMs = MAX_60HZ_FRAME_INTERVAL_MS,
): FrameBudgetStep | null {
  if (!Number.isFinite(timestampMs)) return null;
  const intervalMs = Math.max(
    MAX_60HZ_FRAME_INTERVAL_MS,
    Number.isFinite(minIntervalMs) ? minIntervalMs : MAX_60HZ_FRAME_INTERVAL_MS,
  );
  if (previous === null) {
    const state: FrameBudgetState = { anchorMs: timestampMs, lastActualMs: timestampMs };
    return { elapsedMs: intervalMs, frameAtMs: timestampMs, state };
  }

  const actualDelta = timestampMs - previous.lastActualMs;
  // Forbid emitting two frames on the exact same timestamp.
  if (actualDelta === 0) return null;
  // Clock went backwards (e.g. Date.now fallback NTP adjustment): re-anchor cleanly.
  if (actualDelta < 0) {
    const state: FrameBudgetState = { anchorMs: timestampMs, lastActualMs: timestampMs };
    return { elapsedMs: intervalMs, frameAtMs: timestampMs, state };
  }
  // Reject sub-frame double-emits on 120/144/240Hz screens (~10.3ms) while
  // letting 90Hz (11.11ms) and zero-mean ±0.5ms 60Hz jitter stay smooth;
  // long-term <= 60.0Hz average is strictly enforced by `anchorMs` below.
  if (actualDelta < MAX_60HZ_FRAME_INTERVAL_MS * 0.62) {
    return null;
  }

  // Long stall / foreground resume: re-anchor cleanly without bursting catch-up frames.
  if (actualDelta > MAX_BUDGET_STALL_MS || timestampMs - previous.anchorMs > intervalMs * 4) {
    const state: FrameBudgetState = { anchorMs: timestampMs, lastActualMs: timestampMs };
    return { elapsedMs: Math.min(actualDelta, MAX_BUDGET_STALL_MS), frameAtMs: timestampMs, state };
  }

  const toleranceMs = Math.min(2.0, intervalMs * 0.08);
  const sinceAnchor = timestampMs - previous.anchorMs;
  if (sinceAnchor < intervalMs - toleranceMs) {
    return null;
  }
  const steps = Math.max(1, Math.floor((sinceAnchor + toleranceMs) / intervalMs));
  const nextAnchor = previous.anchorMs + steps * intervalMs;
  const state: FrameBudgetState = { anchorMs: nextAnchor, lastActualMs: timestampMs };
  return {
    elapsedMs: Math.max(1, actualDelta),
    frameAtMs: nextAnchor,
    state,
  };
}

const CODE_POINTS_CACHE_MAX = 32;
const CODE_POINTS_CACHE_MAX_LEN = 512;
const codePointsCache = new Map<string, readonly string[]>();

/** Cached Unicode code-point split for short row labels/summaries so 60Hz frames avoid repeated `Array.from`. */
function toCodePoints(text: string): readonly string[] {
  if (text.length === 0) return [];
  if (text.length > CODE_POINTS_CACHE_MAX_LEN) return Array.from(text);
  const cached = codePointsCache.get(text);
  if (cached !== undefined) return cached;
  const chars = Array.from(text);
  if (codePointsCache.size >= CODE_POINTS_CACHE_MAX) {
    const oldest = codePointsCache.keys().next().value;
    if (oldest !== undefined) codePointsCache.delete(oldest);
  }
  codePointsCache.set(text, chars);
  return chars;
}

export function visibleSummaryCodePoints(text: string): readonly string[] {
  const prefix = toCodePoints(text.slice(0, STREAM_MAX_VISIBLE_CHARS * 2));
  return prefix.length <= STREAM_MAX_VISIBLE_CHARS ? prefix : prefix.slice(0, STREAM_MAX_VISIBLE_CHARS);
}

export interface InkTrailSegment {
  readonly text: string;
  /** Smoothly ramped opacity in `[0.14, 1]`. */
  readonly opacity: number;
  /** Leading edge highlight tier: `2` = brightest edge, `1` = mid fade, `0` = settled. */
  readonly highlight: 0 | 1 | 2;
}

export interface RowStreamProgress {
  readonly labelProgress: number;
  readonly summaryProgress: number;
  readonly showSeparator: boolean;
  readonly showStat: boolean;
  readonly totalChars: number;
}

/**
 * Compute the character-streaming duration for a line at standard pace.
 *
 * CJK and other non-ASCII glyphs carry higher visual density so they get a
 * slightly slower rhythm than ASCII paths/flags; total duration stays clamped
 * within `[420, 760]` ms so short lines feel deliberate and long lines stay crisp.
 */
export function calcStreamDurationMs(text: string): number {
  if (text.length === 0) return 0;
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 127 ? 1.45 : 0.65;
  }
  return Math.round(
    Math.max(STREAM_MIN_DURATION_MS, Math.min(STREAM_MAX_DURATION_MS, units * 21)),
  );
}

/**
 * Compute the floating-point character cursor at `elapsedMs` past the lead-in.
 *
 * Uses a mostly uniform reading cadence (`82%` linear + `18%` gentle ease-out)
 * followed by a tail-settle tail so the final characters fade all the way to 1.
 */
export function streamCursorAt(
  elapsedMs: number,
  streamMs: number,
  totalChars: number,
  tailSettleMs = STREAM_TAIL_SETTLE_MS,
  trailWidth = STREAM_TRAIL_WIDTH,
): number {
  if (totalChars <= 0) return Number.POSITIVE_INFINITY;
  if (elapsedMs < 0) return 0;
  const rawP = streamMs <= 0 ? 1 : Math.min(1, elapsedMs / streamMs);
  const easedP = 0.82 * rawP + 0.18 * (1 - (1 - rawP) * (1 - rawP));
  const tailExtra =
    elapsedMs > streamMs && tailSettleMs > 0
      ? Math.min(trailWidth + 0.5, ((elapsedMs - streamMs) / tailSettleMs) * (trailWidth + 0.5))
      : elapsedMs > streamMs
        ? trailWidth + 0.5
        : 0;
  return easedP * totalChars + tailExtra;
}

/**
 * Split `text` into a settled prefix plus trailing per-character ink-fade
 * segments at the current floating-point `progressChars` cursor.
 *
 * Splits by Unicode code points (`Array.from`) so surrogate pairs and emoji
 * are never torn in half. Once `progressChars >= chars.length + trailWidth`,
 * returns a single settled segment with the full text.
 */
export function buildInkTrailSegments(
  text: string,
  progressChars: number,
  trailWidth = STREAM_TRAIL_WIDTH,
  settledFloor = 0,
): InkTrailSegment[] {
  if (text.length === 0 || progressChars <= 0) return [];
  if (!Number.isFinite(progressChars)) {
    return [{ text, opacity: 1, highlight: 0 }];
  }
  const chars = toCodePoints(
    text.length > CODE_POINTS_CACHE_MAX_LEN ? text.slice(0, Math.ceil(progressChars) * 2) : text,
  );
  const len = chars.length;
  if (progressChars >= len + trailWidth) {
    return [{ text, opacity: 1, highlight: 0 }];
  }

  const headEnd = Math.min(len, Math.ceil(progressChars));
  const floorEnd = Number.isFinite(settledFloor) ? Math.max(0, Math.floor(settledFloor)) : 0;
  const settledEnd = Math.min(
    headEnd,
    Math.max(floorEnd, Math.floor(progressChars - trailWidth)),
  );
  const segments: InkTrailSegment[] = [];

  if (settledEnd > 0) {
    segments.push({
      text: chars.slice(0, settledEnd).join(""),
      opacity: 1,
      highlight: 0,
    });
  }

  for (let i = settledEnd; i < headEnd; i += 1) {
    const age = progressChars - i;
    const t = Math.max(0, Math.min(1, age / trailWidth));
    const smooth = t * t * (3 - 2 * t);
    const alpha = 0.14 + 0.86 * smooth;
    const highlight: 0 | 1 | 2 = t < 0.5 ? 2 : t < 0.8 ? 1 : 0;
    segments.push({
      text: chars[i],
      opacity: Number(alpha.toFixed(3)),
      highlight,
    });
  }

  return segments;
}

/**
 * Derive label & summary cursors and separator/stat visibility for one row.
 *
 * Streaming starts from the left action label ("运行命令" / "思考") and flows
 * continuously into the summary. Once the visible summary budget has settled,
 * `summaryProgress` switches to `Infinity` so the complete original summary
 * renders natively (preserving `numberOfLines={1}` truncation).
 */
export function splitRowStreamProgress(
  label: string,
  summary: string,
  cursor: number,
  streamSummary = true,
  maxSummaryChars = STREAM_MAX_VISIBLE_CHARS,
  trailWidth = STREAM_TRAIL_WIDTH,
): RowStreamProgress {
  const labelLen = toCodePoints(label).length;
  const effectiveSummaryLen = streamSummary
    ? Math.min(toCodePoints(summary.slice(0, 2 * Math.ceil(maxSummaryChars))).length, maxSummaryChars)
    : 0;
  const totalChars = labelLen + effectiveSummaryLen;

  if (!Number.isFinite(cursor)) {
    return {
      labelProgress: Number.POSITIVE_INFINITY,
      summaryProgress: Number.POSITIVE_INFINITY,
      showSeparator: true,
      showStat: true,
      totalChars,
    };
  }

  const labelProgress = cursor;
  const rawSummaryProgress = cursor - labelLen;
  const summaryProgress = !streamSummary
    ? Number.POSITIVE_INFINITY
    : rawSummaryProgress >= effectiveSummaryLen + trailWidth
      ? Number.POSITIVE_INFINITY
      : rawSummaryProgress;

  return {
    labelProgress,
    summaryProgress,
    showSeparator: !streamSummary ? cursor >= labelLen - 0.2 : rawSummaryProgress > -0.2,
    showStat: totalChars === 0 || cursor >= totalChars * 0.88,
    totalChars,
  };
}
