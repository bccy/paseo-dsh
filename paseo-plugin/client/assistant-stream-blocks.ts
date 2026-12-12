/**
 * Pure Markdown block splitting, 30fps wave pacing, and `inline-thinking`
 * style single-line transparent-lookahead `0.000 -> 1.000` ink-bloom math for
 * live streaming assistant replies (`dsh-assistant-stream`).
 *
 * Kept free of React / React Native imports so offline Node tests exercise
 * every boundary without `Intl.Segmenter`.
 *
 * @module dsh-paseo/client/assistant-stream-blocks
 */

export type InkBlockKind = "paragraph" | "heading" | "bullet" | "ordered" | "blockquote" | "code";

export type InlineSpanStyle = "plain" | "bold" | "italic" | "code" | "bold-code" | "link";

/**
 * Independent tail-fade cursor guarding characters before a pause boundary `end`
 * with the exact `waveWidth` frozen at pause time, so resuming with a huge burst
 * (which dynamically widens the main wave) never dims earlier glyphs back down
 * and never snaps partially faded lines to `alpha = 1`.
 */
export interface TailWave {
  /** Optional lower bound (default `0`); set to `block.displayStart` for block-scoped guards. */
  readonly start?: number;
  readonly end: number;
  readonly cursor: number;
  readonly waveWidth: number;
}

export interface StyledInlineSpan {
  readonly text: string;
  readonly style: InlineSpanStyle;
  readonly start: number;
  readonly end: number;
}

export interface ParsedInkBlock {
  readonly kind: InkBlockKind;
  readonly text: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly level?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly marker?: string;
  readonly spans?: readonly StyledInlineSpan[];
}

export interface StreamingMarkdownBlock {
  readonly startOffset: number;
  readonly endOffset: number;
  /** Monotonic start offset in unified display coordinates across all blocks. */
  readonly displayStart: number;
  /** Monotonic end offset in unified display coordinates across all blocks. */
  readonly displayEnd: number;
  readonly text: string;
  readonly gapBefore: "none" | "paragraph";
  readonly ink: ParsedInkBlock | null;
}

export interface InkAlphaRun {
  readonly text: string;
  readonly alpha: number;
  readonly style?: InlineSpanStyle;
}

export interface RevealPacerStep {
  readonly cursorUtf16: number;
  readonly rateCps: number;
}

export interface SmoothHeightStep {
  readonly height: number;
  readonly velocity: number;
  readonly settled: boolean;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const STANDALONE_IMAGE_RE = /^\s*!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const LIST_ITEM_START_RE = /^ {0,3}(?:[-*+]|\d+[.)])\s+/;
const HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/;
const HR_RE = /^ {0,3}(?:[-*_]\s*){3,}$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const MATH_FENCE_RE = /^ {0,3}\$\$\s*$/;
/**
 * Only treat genuine non-trivial inline Markdown OUTSIDE backticks as needing
 * host `<Markdown>`: links/images (`[...](...)`, `[...][...]`, `![`), LaTeX (`$`),
 * GFM strikethrough (`~~`), backslash escapes (`\`), real HTML/autolinks (`<tag`,
 * `<https://`), and boundary-delimited `_italic_` or `__bold__`.
 * Plain tildes (`0 ~ 300ms`), intra-word underscores (`foo_bar`), bare `<`,
 * and ANY punctuation inside closed `` `code` `` stay on the smooth ink-wave path.
 */
const PLAIN_COMPLEX_MD_RE =
  /!\[|\[[^\]]*\]\(|\[[^\]]+\]\[|~~|\$|\\|<(?:https?:\/\/|[A-Za-z/])|(?:^|[\s(\[（【])(?:__[^\s_]|_[^_\s])/;
/**
 * Streaming-only complex Markdown gate: identical to `PLAIN_COMPLEX_MD_RE`
 * except plain `[label](url)` links are parsed into `"link"` ink spans while
 * streaming (then handed cleanly to host `<Markdown>` once ink settles so
 * links keep native tap/menu behavior without popping mid-stream).
 */
const STREAMING_COMPLEX_MD_RE =
  /!\[|\[[^\]]+\]\[|~~|\$|\\|<(?:https?:\/\/|[A-Za-z/])|(?:^|[\s(\[（【])(?:__[^\s_]|_[^_\s])/;
const SIMPLE_INLINE_MD_RE = /[`*]/;
const STREAMING_INLINE_MD_RE = /[`*[]/;
const ATX_HEADING_BODY_RE = /^ {0,3}(#{1,6})\s+(.+)$/;
const BULLET_BODY_RE = /^ {0,3}[-*+]\s+(.+)$/;
const ORDERED_BODY_RE = /^ {0,3}(\d+[.)])\s+(.+)$/;
const PENDING_SYNTAX_PREFIX_RE = /^ {0,3}(?:#+|[-*+]\s*$|\d+[.)]?\s*$|>\s*$)/;

/**
 * Exact 30.000Hz theoretical frame period (`1000 / 30` ms = 2 vsyncs at 60Hz,
 * 4 vsyncs at 120Hz). Combined with `advanceFrameBudget`'s deadline tolerance,
 * this locks cleanly onto 30.0fps with zero 3:2 pulldown alternation.
 */
export const INK_FRAME_INTERVAL_MS = 1000 / 30;
/** Exact 60.000Hz theoretical frame period (`1000 / 60` ms) for smooth vertical height glides. */
export const INK_FAST_FRAME_INTERVAL_MS = 1000 / 60;
/** Exact 20.000Hz theoretical frame period (`1000 / 20` ms = 3 vsyncs at 60Hz, 6 at 120Hz) for calm slow fades. */
export const INK_CALM_FRAME_INTERVAL_MS = 1000 / 20;
/** Default/reference wave width (~3 CJK lines); live streaming scales smoothly across ~1.5..5.5 lines. */
export const INK_WAVE_WIDTH = 72;
/** Smooth asymptotic wave-width bounds (~1.2 lines calm, ~3.5-4.5 lines cruising, ~6 lines extreme bursts). */
export const INK_WAVE_MIN_WIDTH = 24;
export const INK_WAVE_MAX_WIDTH = 160;
/** Target per-glyph ink-bloom fade duration (ms) used to derive wave width and tail settle speed. */
export const INK_GLYPH_FADE_MS = 360;
/** Default transparent pre-layout lookahead for non-paragraph blocks (~1.2 to ~2.2 lines). */
export const INK_LOOKAHEAD_CHARS = 36;
export const INK_LOOKAHEAD_MIN_CHARS = 24;
export const INK_LOOKAHEAD_MAX_CHARS = 58;
/** Wider intra-paragraph transparent lookahead (~4.6 to ~7.3 lines) used ONLY for active/adjacent plain paragraphs on Native. */
export const PARAGRAPH_LOOKAHEAD_MIN_CHARS = 112;
export const PARAGRAPH_LOOKAHEAD_MAX_CHARS = 176;
/** Cap non-paragraph cross-block transparent lookahead to <= 44 chars (~2 lines) for both mount timing AND pre-layout run budget. */
export const CROSS_BLOCK_LOOKAHEAD_MAX_CHARS = 44;
/** Extra leading headroom (in physical line heights) kept ahead of active line bottom so spring lag and network jitter never touch the 16pt floor cushion. */
export const SUBLINE_LEAD_LINES = 3.0;
/** Proportional backlog-drain horizons (ms): smooths 100ms bridge packets and glides gently to a finish. */
export const PACER_DEJITTER_HORIZON_MS = 260;
export const PACER_COMPLETE_HORIZON_MS = 460;
export const PACER_OPENING_RATE_CPS = 42;
/**
 * Frame-rate invariant ODE acceleration cap (`dr/dt <= k*r + a0`) for live
 * streaming bursts: eliminates single-frame 9x rate spikes while preserving
 * uncapped backlog-proportional catch-up.
 */
const PACER_ACCEL_EXP_RATE = 5.3;
const PACER_ACCEL_BASE_CPS_PER_SEC = 500;
const VISIBLE_FLOOR_CUSHION_BAND_PT = 16;
const VISIBLE_FLOOR_PULL_TAU_MS = 36;
const PREDICTED_FLOOR_MAX_OMEGA_BOOST = 3.5;
/**
 * Minimum native height commit step (> 0.5pt) so every committed height change
 * crosses BOTH RN iOS `RCTScrollViewComponentView.mm:1111` (`ABS(deltaY) > 0.5`,
 * which discards smaller deltas without accumulating remainder) AND LegendList's
 * `isNativeLayoutNoise` (~0.468pt at @3x). Sub-threshold deltas stay intact inside
 * `displayHeight` and commit cleanly once accumulated past this threshold.
 */
export const NATIVE_SCROLL_MIN_STEP_PT = 0.6;
export const INK_TAIL_SETTLE_MS = INK_GLYPH_FADE_MS;
export const INK_BLOOM_DURATION_MS = 540;
export const INK_BLOOM_MIN_ALPHA = 0.005;
/**
 * Critically-damped natural angular frequency (rad/s) for normal single-line wraps
 * (`gap <= 1 line`, zero overshoot) plus smoothstep high-throughput chase ceiling
 * (`SMOOTH_HEIGHT_MAX_OMEGA`) engaged gently across 1 to 3 lines of lag so
 * fast bursts stay inside the transparent lookahead cushion without jerk spikes.
 */
export const SMOOTH_HEIGHT_OMEGA = 10.5;
export const SMOOTH_HEIGHT_MAX_OMEGA = 24;
export const SMOOTH_HEIGHT_LINE_PX = 21;
const SMOOTH_HEIGHT_RAMP_SPAN_PT = SMOOTH_HEIGHT_LINE_PX * 2;
export const SMOOTH_HEIGHT_EPSILON_PT = 0.5;
export const SMOOTH_HEIGHT_VEL_EPSILON = 4;
/** Keep gradient span count bounded (~21 steps) while preserving full silky ink-wave smoothness. */
const INK_ALPHA_MERGE_TOLERANCE = 0.048;

export interface BreathingFrameInput {
  readonly rateCps: number;
  readonly waveWidth: number;
  readonly heightVelPtPerSec: number;
  readonly heightGapPt: number;
}

/**
 * Self-regulating ink-wave width derived from constant per-glyph fade duration
 * (`rateCps * INK_GLYPH_FADE_MS`) with a smooth `tanh` soft-knee compression so
 * slow streams stay crisp (~18 chars / ~0.45s at 40cps), fast streams bloom across
 * ~3.5-4.5 lines, and extreme bursts never blur the whole screen.
 */
export function stepDynamicWaveWidth(
  currentWidth: number,
  rateCps: number,
  dtMs: number,
): number {
  const safeCurrent = Number.isFinite(currentWidth)
    ? Math.max(INK_WAVE_MIN_WIDTH, Math.min(INK_WAVE_MAX_WIDTH, currentWidth))
    : INK_WAVE_WIDTH;
  const safeRate = Number.isFinite(rateCps) && rateCps > 0 ? rateCps : 0;
  const rawTarget = safeRate * (INK_GLYPH_FADE_MS / 1000);
  const softSpan = INK_WAVE_MAX_WIDTH - INK_WAVE_MIN_WIDTH;
  const target = INK_WAVE_MIN_WIDTH + softSpan * Math.tanh(rawTarget / softSpan);
  if (!Number.isFinite(dtMs) || dtMs <= 0) return safeCurrent;
  const clampedDt = Math.min(dtMs, 80);
  // Frame-rate invariant ~180ms exponential approach prevents abrupt visual width jumps.
  const blend = 1 - Math.exp(-clampedDt / 180);
  const next = safeCurrent + (target - safeCurrent) * blend;
  return Number(Math.max(INK_WAVE_MIN_WIDTH, Math.min(INK_WAVE_MAX_WIDTH, next)).toFixed(2));
}

/** Scale compact transparent lookahead proportionally to dynamic wave width (~1.2 to ~2.2 lines). */
export function dynamicLookaheadForWave(waveWidth: number): number {
  const safeWave = Number.isFinite(waveWidth) ? waveWidth : INK_WAVE_WIDTH;
  return Math.round(
    Math.max(INK_LOOKAHEAD_MIN_CHARS, Math.min(INK_LOOKAHEAD_MAX_CHARS, safeWave * 0.5)),
  );
}

/** Wider plain-paragraph transparent lookahead (~4.6 to ~7.3 lines) to cushion 3.0..4.0-line sub-line advance across all screen widths. */
export function dynamicParagraphLookaheadForWave(waveWidth: number): number {
  const safeWave = Number.isFinite(waveWidth) ? waveWidth : INK_WAVE_WIDTH;
  return Math.round(
    Math.max(PARAGRAPH_LOOKAHEAD_MIN_CHARS, Math.min(PARAGRAPH_LOOKAHEAD_MAX_CHARS, safeWave * 1.25)),
  );
}

/**
 * Scope-isolated lookahead budget for `buildWaveInkRuns`:
 * - When `allowWideParagraph` is true (Native plain-paragraph sub-line pacing is active):
 *   plain `paragraph` blocks (both active and adjacent pre-mounted lookahead paragraphs)
 *   share `dynamicParagraphLookaheadForWave` (112..176 chars) so `measuredHeight` never
 *   hits a premature ceiling before the next paragraph mounts.
 * - Non-paragraph blocks (`code`, `blockquote`, `bullet`, `ordered`, `heading`) OR when
 *   `allowWideParagraph` is false (Web / non-paragraph context):
 *   unentered cross-block mounts stay strictly capped at `min(baseLookahead, 44)` chars
 *   and entered non-paragraph blocks stay on the compact `24..58`-char budget.
 */
export function resolveBlockLookaheadChars(
  kind: InkBlockKind,
  blockDisplayStart: number,
  cursorDisplay: number,
  waveWidth: number,
  allowWideParagraph = true,
): number {
  const baseLookahead = dynamicLookaheadForWave(waveWidth);
  if (allowWideParagraph && kind === "paragraph") {
    return dynamicParagraphLookaheadForWave(waveWidth);
  }
  if (Number.isFinite(cursorDisplay) && blockDisplayStart >= cursorDisplay) {
    return Math.min(baseLookahead, CROSS_BLOCK_LOOKAHEAD_MAX_CHARS);
  }
  return baseLookahead;
}

/**
 * Self-regulating cadence using exact integer vsync divisors (60Hz / 30Hz / 20Hz)
 * so 60Hz and 120Hz displays experience zero 3:2 pulldown alternation:
 * - Active vertical height glide (`heightGap >= 0.8pt` or `heightVel >= 10pt/s`):
 *   exact 60.000Hz (`1000 / 60` ms) for outer height smoothness while prose ink
 *   rendering stays decoupled at exact 30.000Hz inside `StreamingAssistantMessage`.
 * - Stationary horizontal ink fade: exact 30.000Hz (`1000 / 30` ms), breathing
 *   down to exact 20.000Hz (`1000 / 20` ms) on very slow streams.
 */
export function computeBreathingFrameIntervalMs(input: BreathingFrameInput): number {
  const rateCps = Number.isFinite(input.rateCps) && input.rateCps > 0 ? input.rateCps : 0;
  const waveWidth =
    Number.isFinite(input.waveWidth) && input.waveWidth > 0 ? input.waveWidth : INK_WAVE_WIDTH;
  const heightVel =
    Number.isFinite(input.heightVelPtPerSec) && input.heightVelPtPerSec > 0
      ? input.heightVelPtPerSec
      : 0;
  const heightGap =
    Number.isFinite(input.heightGapPt) && input.heightGapPt > 0 ? input.heightGapPt : 0;

  if (heightGap >= 0.8 || heightVel >= 10) {
    return INK_FAST_FRAME_INTERVAL_MS;
  }

  const peakAlphaSlopePerSec = (1.5 * rateCps) / Math.max(1, waveWidth);
  if (peakAlphaSlopePerSec <= 1.45) {
    return INK_CALM_FRAME_INTERVAL_MS;
  }
  return INK_FRAME_INTERVAL_MS;
}

/**
 * Exact discrete critically-damped spring step for streaming container height.
 * Automatically tightens natural frequency slightly on huge multi-paragraph jumps
 * while preserving zero overshoot on every step.
 */
export function stepSmoothHeight(
  currentHeight: number,
  currentVelocity: number,
  targetHeight: number,
  dtMs: number,
  omega?: number,
): SmoothHeightStep {
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) {
    return { height: 0, velocity: 0, settled: true };
  }
  if (!Number.isFinite(currentHeight) || currentHeight <= 0 || currentHeight >= targetHeight) {
    return { height: targetHeight, velocity: 0, settled: true };
  }
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return { height: currentHeight, velocity: Number.isFinite(currentVelocity) ? currentVelocity : 0, settled: false };
  }

  const gap = targetHeight - currentHeight;
  let resolvedOmega: number;
  if (omega !== undefined) {
    resolvedOmega = omega;
  } else if (gap > SMOOTH_HEIGHT_LINE_PX) {
    // C1-continuous smoothstep between 1 line (21pt) and 3 lines (63pt) of lag:
    // preserves the calm 10.5 rad/s single-line feel and halves acceleration jerk
    // on 2-line wraps while still keeping sustained fast bursts inside the buffer.
    const u = Math.max(0, Math.min(1, (gap - SMOOTH_HEIGHT_LINE_PX) / SMOOTH_HEIGHT_RAMP_SPAN_PT));
    const s = u * u * (3 - 2 * u);
    resolvedOmega = SMOOTH_HEIGHT_OMEGA + (SMOOTH_HEIGHT_MAX_OMEGA - SMOOTH_HEIGHT_OMEGA) * s;
  } else {
    resolvedOmega = SMOOTH_HEIGHT_OMEGA;
  }
  const dtSec = Math.min(dtMs, 80) / 1000;
  const vel = Number.isFinite(currentVelocity) && currentVelocity > 0 ? currentVelocity : 0;
  const x = currentHeight - targetHeight; // strictly negative while growing
  const exp = Math.exp(-resolvedOmega * dtSec);
  const coeff = vel + resolvedOmega * x;
  const nextX = (x + coeff * dtSec) * exp;
  const nextVel = (vel - resolvedOmega * coeff * dtSec) * exp;
  const nextHeight = Math.min(targetHeight, Math.max(currentHeight, targetHeight + nextX));

  if (targetHeight - nextHeight <= SMOOTH_HEIGHT_EPSILON_PT && Math.abs(nextVel) <= SMOOTH_HEIGHT_VEL_EPSILON) {
    return { height: targetHeight, velocity: 0, settled: true };
  }
  return { height: nextHeight, velocity: Math.max(0, nextVel), settled: false };
}

/**
 * Unified 60Hz height step combining the adaptive critically-damped spring,
 * an early soft pre-chase cushion (16pt ahead of `Math.max(visibleFloorHeight,
 * predictedFloorHeight)`), and a final hard safety floor on `visibleFloorHeight`
 * so visible glyphs (`alpha >= 0.05`) are never clipped while cached line
 * prediction absorbs upcoming wraps ~80ms BEFORE the wave crosses into them.
 */
export function stepHeightWithFloor(
  currentHeight: number,
  currentVelocity: number,
  measuredHeight: number,
  visibleFloorHeight: number,
  dtMs: number,
  predictedFloorHeight = 0,
): SmoothHeightStep {
  if (!Number.isFinite(measuredHeight) || measuredHeight <= 0) {
    return { height: 0, velocity: 0, settled: true };
  }
  const safeFloor =
    Number.isFinite(visibleFloorHeight) && visibleFloorHeight > 0
      ? Math.min(measuredHeight, visibleFloorHeight)
      : 0;
  const safePredicted =
    Number.isFinite(predictedFloorHeight) && predictedFloorHeight > 0
      ? Math.min(measuredHeight, predictedFloorHeight)
      : 0;

  // Gently pre-tighten spring angular frequency (bounded within SMOOTH_HEIGHT_MAX_OMEGA)
  // when the cached next physical line (`safePredicted`) sits ahead of `currentHeight`,
  // preserving pure C1 second-order spring dynamics with zero position-step jerk.
  let omegaOverride: number | undefined;
  if (safePredicted > currentHeight && measuredHeight > currentHeight) {
    const gap = measuredHeight - currentHeight;
    let baseOmega = SMOOTH_HEIGHT_OMEGA;
    if (gap > SMOOTH_HEIGHT_LINE_PX) {
      const u = Math.max(0, Math.min(1, (gap - SMOOTH_HEIGHT_LINE_PX) / SMOOTH_HEIGHT_RAMP_SPAN_PT));
      baseOmega = SMOOTH_HEIGHT_OMEGA + (SMOOTH_HEIGHT_MAX_OMEGA - SMOOTH_HEIGHT_OMEGA) * (u * u * (3 - 2 * u));
    }
    const predGap = safePredicted - currentHeight;
    const pu = Math.max(0, Math.min(1, predGap / SMOOTH_HEIGHT_LINE_PX));
    const predBoost = PREDICTED_FLOOR_MAX_OMEGA_BOOST * (pu * pu * (3 - 2 * pu));
    omegaOverride = Math.min(SMOOTH_HEIGHT_MAX_OMEGA, baseOmega + predBoost);
  }

  const hStep = stepSmoothHeight(currentHeight, currentVelocity, measuredHeight, dtMs, omegaOverride);
  let nextHeight = hStep.height;
  let nextVel = hStep.velocity;
  let hitHardFloor = false;

  const clampedDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 80) : 0;
  const dtSec = Math.max(0.001, clampedDt / 1000);

  // Early soft pre-chase cushion across the full 16pt band above actual `safeFloor`
  // so imminent wraps are absorbed smoothly BEFORE hitting the hard safety floor.
  const cushionTarget =
    safeFloor > 0 ? Math.min(measuredHeight, safeFloor + VISIBLE_FLOOR_CUSHION_BAND_PT) : 0;
  if (clampedDt > 0 && cushionTarget > nextHeight) {
    const prox = Math.max(0, Math.min(1, (cushionTarget - nextHeight) / VISIBLE_FLOOR_CUSHION_BAND_PT));
    const smoothProx = prox * prox * (3 - 2 * prox);
    const blend = (1 - Math.exp(-clampedDt / VISIBLE_FLOOR_PULL_TAU_MS)) * smoothProx;
    const lifted = nextHeight + (cushionTarget - nextHeight) * blend;
    if (lifted > nextHeight) {
      nextHeight = lifted;
      const pullVel = (nextHeight - currentHeight) / dtSec;
      const critCap = SMOOTH_HEIGHT_MAX_OMEGA * Math.max(0, measuredHeight - nextHeight);
      nextVel = Math.max(nextVel, Math.min(pullVel, critCap));
    }
  }

  // Final hard safety floor: strictly protects actually-visible glyphs (`safeFloor`).
  if (safeFloor > nextHeight) {
    nextHeight = safeFloor;
    hitHardFloor = true;
    const pullVel = (nextHeight - currentHeight) / dtSec;
    const critCap = SMOOTH_HEIGHT_MAX_OMEGA * Math.max(0, measuredHeight - nextHeight);
    nextVel = Math.max(nextVel, Math.min(pullVel, critCap));
  }

  const settled =
    (hStep.settled && !hitHardFloor && nextHeight >= safeFloor) ||
    (measuredHeight - nextHeight <= SMOOTH_HEIGHT_EPSILON_PT &&
      Math.abs(nextVel) <= SMOOTH_HEIGHT_VEL_EPSILON);
  if (settled) {
    return { height: measuredHeight, velocity: 0, settled: true };
  }
  return { height: nextHeight, velocity: nextHeight >= measuredHeight ? 0 : Math.max(0, nextVel), settled: false };
}

export interface NativeTextLineMetrics {
  readonly text?: string;
  readonly y: number;
  readonly width?: number;
  readonly height: number;
}

export interface SublineTargetResult {
  readonly visibleBottomPt: number;
  readonly predictedBottomPt: number;
  /** Continuous sub-line target `Y + safety + f * L` for plain paragraphs (`undefined` for non-paragraphs). */
  readonly sublineTargetPt?: number;
}

/**
 * Pure geometry helper computing visible bottom, +1-line capped prediction,
 * and (for plain paragraphs) the continuous sub-line height target
 * `Y + safetyPx + f * L`, where `f` uses actual laid-out line width ratio so
 * paused half-lines never falsely report 100% progress and trailing wave tails
 * never push past real text length.
 */
export function computeNativeLineFloorTargets(input: {
  readonly kind: InkBlockKind;
  readonly blockTopPt: number;
  readonly availableWidthPt: number;
  readonly lines: readonly NativeTextLineMetrics[];
  readonly visibleChars: number;
  readonly predictedChars: number;
  readonly cursorCharsInBlock: number;
  readonly safetyPx: number;
}): SublineTargetResult | null {
  const {
    kind,
    blockTopPt,
    availableWidthPt,
    lines,
    visibleChars,
    predictedChars,
    cursorCharsInBlock,
    safetyPx,
  } = input;
  if (
    !Number.isFinite(blockTopPt) ||
    lines.length === 0 ||
    (visibleChars <= 0 && cursorCharsInBlock <= 0)
  ) {
    return null;
  }

  let acc = 0;
  let targetLineIdx = lines.length - 1;
  let predictedLineIdx = lines.length - 1;
  let cursorLineIdx = lines.length - 1;
  let cursorLineStart = 0;
  let cursorLineEnd = 0;
  let foundVis = visibleChars <= 0;
  let foundPred = visibleChars <= 0;
  let foundCur = false;
  const clampedCursorChars = Math.max(0, cursorCharsInBlock);

  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i]!;
    const lineStart = acc;
    const lineLen = typeof ln.text === "string" ? ln.text.length : 0;
    const lineEnd = lineStart + lineLen;
    acc = lineEnd;
    if (!foundVis && lineEnd >= visibleChars) {
      targetLineIdx = i;
      foundVis = true;
    }
    if (!foundPred && lineEnd >= predictedChars) {
      predictedLineIdx = i;
      foundPred = true;
    }
    if (!foundCur && (lineEnd >= clampedCursorChars || i === lines.length - 1)) {
      cursorLineIdx = i;
      cursorLineStart = lineStart;
      cursorLineEnd = lineEnd;
      foundCur = true;
    }
    if (foundVis && foundPred && foundCur) break;
  }

  const padExtra = kind === "code" || kind === "blockquote" ? 12 : 0;
  let visibleBottomPt = 0;
  let predictedBottomPt = 0;
  if (visibleChars > 0) {
    const clampedPredictedIdx = Math.min(
      lines.length - 1,
      targetLineIdx + 1,
      Math.max(targetLineIdx, predictedLineIdx),
    );
    const targetLine = lines[targetLineIdx]!;
    const predictedLine = lines[clampedPredictedIdx]!;
    if (!Number.isFinite(targetLine.y) || !Number.isFinite(targetLine.height)) return null;

    visibleBottomPt =
      Math.ceil(blockTopPt + padExtra + targetLine.y + targetLine.height) + safetyPx;
    predictedBottomPt =
      Number.isFinite(predictedLine.y) && Number.isFinite(predictedLine.height)
        ? Math.max(
            visibleBottomPt,
            Math.ceil(blockTopPt + padExtra + predictedLine.y + predictedLine.height) + safetyPx,
          )
        : visibleBottomPt;
  }

  let sublineTargetPt: number | undefined;
  if (kind === "paragraph" && Number.isFinite(availableWidthPt) && availableWidthPt > 0) {
    const curLine = lines[cursorLineIdx]!;
    if (
      Number.isFinite(curLine.y) &&
      Number.isFinite(curLine.height) &&
      curLine.height > 0 &&
      typeof curLine.width === "number" &&
      Number.isFinite(curLine.width) &&
      curLine.width >= 0
    ) {
      const widthRatio = clamp01(curLine.width / availableWidthPt);
      const lineSpan = Math.max(1, cursorLineEnd - cursorLineStart);
      const charRatio = clamp01((clampedCursorChars - cursorLineStart) / lineSpan);
      const f = clamp01(widthRatio * charRatio);
      const lineBottomY = blockTopPt + curLine.y + curLine.height;
      sublineTargetPt = Math.max(
        visibleBottomPt,
        Number((lineBottomY + safetyPx + (SUBLINE_LEAD_LINES + f) * curLine.height).toFixed(2)),
      );
    }
  }

  if (visibleBottomPt <= 0 && sublineTargetPt === undefined) return null;

  return {
    visibleBottomPt,
    predictedBottomPt,
    ...(sublineTargetPt !== undefined ? { sublineTargetPt } : {}),
  };
}

export interface PacedSublineTargetState {
  readonly pacedTarget: number;
  readonly lastRawTarget: number;
  readonly lastRawChangeMs: number;
  readonly slopeEmaPtPerSec: number;
}

/**
 * Zero-steady-lag slew limiter for continuous sub-line targets:
 * - On steady intra-paragraph ramps (`delta <= 8pt`), learns the true real-time
 *   pt/s slope via time-invariant EMA and tracks `rawTarget` with 0pt lag.
 * - On abrupt step jumps (e.g. a +16pt paragraph gap or short-line wrap), spreads
 *   the jump smoothly at `<= 1.22x` cruising slope (without feeding back spring
 *   velocity) so scroll speed never surges to 2x across paragraph breaks.
 */
export function stepPacedSublineTarget(
  prev: PacedSublineTargetState | null,
  rawTarget: number,
  currentHeight: number,
  rateCps: number,
  nowMs: number,
  dtMs: number,
  visibleFloorHeight = 0,
): PacedSublineTargetState {
  const safeRaw = Number.isFinite(rawTarget) && rawTarget > 0 ? rawTarget : 0;
  const safeH = Number.isFinite(currentHeight) && currentHeight > 0 ? currentHeight : 0;
  const safeFloor =
    Number.isFinite(visibleFloorHeight) && visibleFloorHeight > 0
      ? Math.min(safeRaw, visibleFloorHeight)
      : 0;
  const safeRate = Number.isFinite(rateCps) && rateCps > 0 ? rateCps : 0;
  const clampedDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 80) : 0;
  const textEstPtPerSec = (safeRate * SMOOTH_HEIGHT_LINE_PX) / 20;

  if (prev === null || prev.pacedTarget <= 0 || safeRaw < prev.pacedTarget - 1) {
    return {
      pacedTarget: Math.max(safeFloor, safeRaw),
      lastRawTarget: safeRaw,
      lastRawChangeMs: nowMs,
      slopeEmaPtPerSec: textEstPtPerSec,
    };
  }

  let slopeEma = prev.slopeEmaPtPerSec;
  let lastRawTarget = prev.lastRawTarget;
  let lastRawChangeMs = prev.lastRawChangeMs;
  if (safeRaw > lastRawTarget + 0.05) {
    const rawDelta = safeRaw - lastRawTarget;
    const elapsedMs = Math.max(16, nowMs - lastRawChangeMs);
    // Sampling-interval-aware continuity threshold: rejects discrete +16pt paragraph
    // gaps at normal speeds while still learning genuine 300..450 cps bursts at 30Hz.
    const expectedWindowDelta = (textEstPtPerSec * Math.min(elapsedMs, 100)) / 1000;
    const maxContinuousDelta = Math.max(8, expectedWindowDelta * 1.45 + 3);
    if (rawDelta <= maxContinuousDelta) {
      const instRate = (rawDelta * 1000) / elapsedMs;
      const blend = 1 - Math.exp(-Math.min(elapsedMs, 120) / 220);
      slopeEma = slopeEma > 0 ? slopeEma + (instRate - slopeEma) * blend : instRate;
    }
    lastRawTarget = safeRaw;
    lastRawChangeMs = nowMs;
  }

  const baseSlope =
    slopeEma > 0 ? Math.max(slopeEma, textEstPtPerSec * 0.55) : textEstPtPerSec;
  // When dense short paragraphs or high-density bursts push `safeRaw` more than
  // 2 lines (42pt) ahead of `prev.pacedTarget`, add proportional smooth catch-up
  // so height glides continuously instead of waiting for +37pt hard-floor snaps.
  // Normal +16pt paragraph gaps stay well under 42pt (`excessBacklog === 0`).
  const excessBacklog = Math.max(0, safeRaw - prev.pacedTarget - SMOOTH_HEIGHT_LINE_PX * 2);
  const catchupRate = excessBacklog * 4.5;
  const capRatePtPerSec = (baseSlope > 0 ? baseSlope * 1.18 + 4 : 75) + catchupRate;
  const maxStep = (capRatePtPerSec * clampedDt) / 1000;
  // Never let the slew limiter hold `pacedTarget` below the real visible floor plus
  // 2 lines of spring headroom (`min(safeRaw, safeFloor + 42pt)`), so high-density
  // short-paragraph bursts keep spring momentum smooth across odd/even 60Hz frames
  // instead of stalling on hard-floor snaps. Normal long paragraphs stay 3 lines ahead (untouched).
  const floorWithHeadroom =
    safeFloor > 0 ? Math.min(safeRaw, safeFloor + SMOOTH_HEIGHT_LINE_PX * 2) : 0;
  const pacedTarget = Math.min(
    safeRaw,
    Math.max(safeH, floorWithHeadroom, prev.pacedTarget + maxStep),
  );

  return {
    pacedTarget,
    lastRawTarget,
    lastRawChangeMs,
    slopeEmaPtPerSec: slopeEma,
  };
}

/**
 * Quantize a continuous height update before committing it to React Native layout.
 * On Web, commits every physical-pixel change immediately. On Native, holds back
 * mid-motion increments `< NATIVE_SCROLL_MIN_STEP_PT` (0.6pt) so sub-0.5pt steps
 * are never silently discarded without remainder by iOS `RCTScrollViewComponentView`
 * (`ABS(deltaY) > 0.5`), releasing the exact target height once settled.
 */
export function quantizeNativeScrollHeight(
  nextHeightPt: number,
  lastCommittedPt: number,
  targetHeightPt: number,
  isSettled: boolean,
  isNative: boolean,
  roundPixel: (pt: number) => number,
): number {
  const snappedNext = roundPixel(nextHeightPt);
  if (!isNative || lastCommittedPt <= 0) return snappedNext;
  const snappedTarget = roundPixel(targetHeightPt);
  if (isSettled || snappedNext >= snappedTarget) return snappedTarget;
  const delta = snappedNext - lastCommittedPt;
  if (delta >= NATIVE_SCROLL_MIN_STEP_PT) return snappedNext;
  if (delta <= -NATIVE_SCROLL_MIN_STEP_PT) return snappedNext;
  return lastCommittedPt;
}

/** Smoothstep opacity (`0 -> 1`) for code/blockquote/list chrome alongside first chars. */
export function inkChromeAlpha(cursorUtf16: number, bodyStart: number, span = 12): number {
  if (!Number.isFinite(cursorUtf16)) return 1;
  const age = cursorUtf16 - bodyStart;
  if (age <= 0) return 0;
  if (span <= 0 || age >= span) return 1;
  const t = age / span;
  return Number((t * t * (3 - 2 * t)).toFixed(3));
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isExtendingCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    cp === 0x20e3
  );
}

/** Snap a desired UTF-16 cut index forward to a grapheme-safe boundary without `Intl.Segmenter`. */
export function snapUtf16GraphemeBoundary(text: string, desiredIndex: number): number {
  const len = text.length;
  if (desiredIndex <= 0) return 0;
  if (desiredIndex >= len) return len;

  let idx = Math.floor(desiredIndex);
  const prevCode = idx > 0 ? text.charCodeAt(idx - 1) : 0;
  const curCode = text.charCodeAt(idx);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && curCode >= 0xdc00 && curCode <= 0xdfff) {
    idx += 1;
  }

  if (idx >= 2 && idx + 2 <= len) {
    const prevCp = text.codePointAt(idx - 2) ?? 0;
    const nextCp = text.codePointAt(idx) ?? 0;
    if (isRegionalIndicator(prevCp) && isRegionalIndicator(nextCp)) {
      let riCount = 0;
      for (let p = idx - 2; p >= 0 && isRegionalIndicator(text.codePointAt(p) ?? 0); p -= 2) {
        riCount += 1;
      }
      if (riCount % 2 === 1) idx += 2;
    }
  }

  while (idx < len) {
    const cp = text.codePointAt(idx) ?? 0;
    if (cp === 0x200d) {
      idx += 1;
      if (idx < len) idx += (text.codePointAt(idx) ?? 0) > 0xffff ? 2 : 1;
      continue;
    }
    if (isExtendingCodePoint(cp)) {
      idx += cp > 0xffff ? 2 : 1;
      continue;
    }
    break;
  }
  return Math.min(len, idx);
}

/**
 * Self-regulating backlog-driven continuous wave pacer with frame-rate invariant
 * dynamics: drains backlog proportionally over a fixed ~220ms horizon with no
 * artificial speed cap, and settles the ink tail smoothly in `INK_GLYPH_FADE_MS`.
 */
export function stepRevealPacer(
  currentUtf16: number,
  currentRateCps: number,
  targetUtf16: number,
  dtMs: number,
  isComplete = false,
  waveWidth = INK_WAVE_WIDTH,
): RevealPacerStep {
  if (!Number.isFinite(targetUtf16) || targetUtf16 <= 0) return { cursorUtf16: 0, rateCps: 0 };
  const settledTarget = targetUtf16 + Math.max(0, waveWidth);
  const safeCursor = !Number.isFinite(currentUtf16) || currentUtf16 < 0 ? 0 : currentUtf16;
  if (safeCursor >= settledTarget) return { cursorUtf16: settledTarget, rateCps: 0 };
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return { cursorUtf16: safeCursor, rateCps: currentRateCps > 0 ? currentRateCps : 0 };
  }

  const clampedDt = Math.min(dtMs, 80);
  const tailRate = Math.max(24, (Math.max(1, waveWidth) * 1000) / INK_GLYPH_FADE_MS);
  const unread = targetUtf16 - safeCursor;
  if (!isComplete && unread <= 0) {
    const nextCursor = Math.min(settledTarget, safeCursor + (tailRate * clampedDt) / 1000);
    return {
      cursorUtf16: nextCursor,
      rateCps: nextCursor >= settledTarget ? 0 : Number(tailRate.toFixed(2)),
    };
  }

  const horizonMs = isComplete ? PACER_COMPLETE_HORIZON_MS : PACER_DEJITTER_HORIZON_MS;
  // Proportional backlog drain with no hard ceiling: slow models stay gentle,
  // fast bursts catch up automatically, and completed replies drain to `settledTarget`.
  const remaining = isComplete ? settledTarget - safeCursor : unread;
  const minCps = isComplete ? Math.max(120, tailRate) : 18;
  const desiredRate = Math.max(minCps, (remaining * 1000) / horizonMs);
  const safeRate =
    Number.isFinite(currentRateCps) && currentRateCps > 0
      ? currentRateCps
      : isComplete
        ? Math.min(desiredRate, Math.max(PACER_OPENING_RATE_CPS, desiredRate * 0.35))
        : Math.min(desiredRate, PACER_OPENING_RATE_CPS);
  // Frame-rate invariant continuous-time EMA + exact ODE acceleration cap so
  // both cruising bursts and resumed-from-zero (`rate=0`) bursts glide smoothly
  // upward (S-curve feel) across 20..60fps, while post-complete keeps its 460ms glide.
  const tauMs = isComplete ? 130 : desiredRate > safeRate ? 190 : 180;
  const blend = 1 - Math.exp(-clampedDt / tauMs);
  let rawNextRate = safeRate + (desiredRate - safeRate) * blend;
  if (!isComplete && rawNextRate > safeRate) {
    const dtSec = clampedDt / 1000;
    const baseRatio = PACER_ACCEL_BASE_CPS_PER_SEC / PACER_ACCEL_EXP_RATE;
    const smoothAccelCap = (safeRate + baseRatio) * Math.exp(PACER_ACCEL_EXP_RATE * dtSec) - baseRatio;
    rawNextRate = Math.min(rawNextRate, smoothAccelCap);
  }
  const nextRate = Number(rawNextRate.toFixed(2));
  // Trapezoidal midpoint velocity integration improves frame-rate invariance of cursor position too.
  const avgRate = (safeRate + nextRate) * 0.5;
  const nextCursor = Math.min(settledTarget, safeCursor + (avgRate * clampedDt) / 1000);
  return { cursorUtf16: nextCursor, rateCps: nextCursor >= settledTarget ? 0 : nextRate };
}

const EMPTY_TAIL_WAVES: readonly TailWave[] = [];

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * True iff `(otherCursor, otherWaveWidth)` produces clamped normalized fade
 * progress `>= tw`'s progress at EVERY point `x in [settledFloor, tw.end]`.
 * Because each curve is piecewise linear with breakpoints at `c - w` (1.0)
 * and `c` (0.0), checking `[lo, hi]` plus every breakpoint clamped into
 * `[lo, hi]` is mathematically necessary and sufficient — preventing premature
 * eviction when `tw` has already saturated to `1.0` inside the interval while
 * a wider main wave is still `< 1.0`.
 */
function isTailWaveOvertaken(
  tw: TailWave,
  settledFloor: number,
  otherCursor: number,
  otherWaveWidth: number,
): boolean {
  const safeOtherW = Math.max(1, otherWaveWidth);
  const safeTwW = Math.max(1, tw.waveWidth);
  const lo = Math.min(tw.end, Math.max(tw.start ?? 0, settledFloor));
  const hi = tw.end;
  const clampX = (x: number) => (x < lo ? lo : x > hi ? hi : x);
  const points = [
    lo,
    hi,
    clampX(tw.cursor - safeTwW),
    clampX(otherCursor - safeOtherW),
    clampX(tw.cursor),
    clampX(otherCursor),
  ];
  for (let i = 0; i < points.length; i += 1) {
    const x = points[i]!;
    const otherT = clamp01((otherCursor - x) / safeOtherW);
    const twT = clamp01((tw.cursor - x) / safeTwW);
    if (otherT < twT - 1e-6) return false;
  }
  return true;
}

/**
 * Record an active pause boundary when new text arrives while the cursor has
 * already drifted past `prevEnd` into the tail-fade zone. Preserves the exact
 * `waveWidth` active at pause time so subsequent dynamic widening never dims
 * earlier glyphs backwards, while new text starts cleanly at `alpha = 0`.
 */
export function recordPauseTailWave(
  tailWaves: readonly TailWave[],
  settledFloor: number,
  prevEnd: number,
  prevCursor: number,
  waveWidth = INK_WAVE_WIDTH,
): { readonly tailWaves: readonly TailWave[]; readonly settledFloor: number } {
  const safeWave = Math.max(1, waveWidth);
  const alreadySolid = Math.floor(prevCursor - safeWave);
  const nextSettled = Math.max(settledFloor, Math.min(prevEnd, alreadySolid));
  const kept: TailWave[] = [];
  for (let i = 0; i < tailWaves.length; i += 1) {
    const tw = tailWaves[i]!;
    if (tw.end <= nextSettled) continue;
    if (tw.end > prevEnd) continue;
    if (isTailWaveOvertaken(tw, nextSettled, prevCursor, safeWave)) continue;
    kept.push(tw);
  }
  if (prevEnd > nextSettled && prevCursor > prevEnd) {
    kept.push({ end: prevEnd, cursor: prevCursor, waveWidth: safeWave });
  }
  return { tailWaves: kept.length === 0 ? EMPTY_TAIL_WAVES : kept, settledFloor: nextSettled };
}

/**
 * Advance all active pause `TailWave`s using each wave's own frozen `waveWidth`,
 * promoting completed waves into `settledFloor` and pruning waves only when
 * `(mainCursor, mainWaveWidth)` has overtaken them across their entire span.
 */
export function stepTailWaves(
  tailWaves: readonly TailWave[],
  settledFloor: number,
  mainCursor: number,
  dtMs: number,
  mainWaveWidth = INK_WAVE_WIDTH,
): { readonly tailWaves: readonly TailWave[]; readonly settledFloor: number } {
  if (tailWaves.length === 0) return { tailWaves, settledFloor };
  const safeMainWave = Math.max(1, mainWaveWidth);
  const clampedDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 80) : 0;

  let nextSettled = settledFloor;
  const nextWaves: TailWave[] = [];
  for (let i = 0; i < tailWaves.length; i += 1) {
    const tw = tailWaves[i]!;
    if (tw.end <= nextSettled) continue;
    const safeTwWave = Math.max(1, tw.waveWidth);
    const tailRate = Math.max(24, (safeTwWave * 1000) / INK_GLYPH_FADE_MS);
    const nextCursor = Math.min(tw.end + safeTwWave, tw.cursor + (tailRate * clampedDt) / 1000);
    const twStart = tw.start ?? 0;
    if (nextCursor >= tw.end + safeTwWave - 0.05 && twStart <= nextSettled) {
      nextSettled = Math.max(nextSettled, tw.end);
      continue;
    }
    const updated: TailWave =
      twStart > 0
        ? { start: twStart, end: tw.end, cursor: nextCursor, waveWidth: safeTwWave }
        : { end: tw.end, cursor: nextCursor, waveWidth: safeTwWave };
    if (isTailWaveOvertaken(updated, nextSettled, mainCursor, safeMainWave)) {
      continue;
    }
    nextWaves.push(updated);
  }
  return { tailWaves: nextWaves.length === 0 ? EMPTY_TAIL_WAVES : nextWaves, settledFloor: nextSettled };
}

/**
 * Compute how many leading display characters in `nextText` correspond to
 * already-present text from `prevText` when a raw append causes inline markup
 * delimiters (`[`, `]`, `](url)`, `*`, `` ` ``) in `prevText` to collapse (e.g.
 * `A[文档]` + `(url)后续` -> display `A文档后续` retains 3 chars `A文档`, or
 * `[文档](url) 正文 Markdown*斜体` + `*后续` retains the full shown prefix while
 * only `后续` starts fresh at `alpha = 0`).
 */
export function retainedDisplayPrefixAfterMarkupStrip(prevText: string, nextText: string): number {
  let i = 0;
  let j = 0;
  const nPrev = prevText.length;
  const nNext = nextText.length;
  while (i < nPrev && j < nNext) {
    if (prevText.charCodeAt(i) === nextText.charCodeAt(j)) {
      i += 1;
      j += 1;
      continue;
    }
    const ch = prevText[i]!;
    if (ch === "[" || ch === "*" || ch === "`") {
      i += 1;
      continue;
    }
    if (ch === "]") {
      i += 1;
      if (i < nPrev && prevText[i] === "(") {
        let p = i + 1;
        let closed = false;
        while (p < nPrev) {
          const c = prevText[p]!;
          if (c === "\n" || c === "(" || /\s/.test(c)) break;
          if (c === ")") {
            p += 1;
            closed = true;
            break;
          }
          p += 1;
        }
        if (closed || p === nPrev) {
          i = p;
        }
      }
      continue;
    }
    break;
  }
  return j;
}

/** Build `0 -> 1` smoothstep ink runs plus a bounded transparent lookahead tail for one block. */
export function buildWaveInkRuns(
  bodyText: string,
  bodyStart: number,
  cursorUtf16: number,
  settledFloorUtf16 = 0,
  waveWidth = INK_WAVE_WIDTH,
  lookaheadChars = INK_LOOKAHEAD_CHARS,
  tailWaves?: readonly TailWave[],
): InkAlphaRun[] {
  const len = bodyText.length;
  if (len === 0) return [];
  const bodyEnd = bodyStart + len;
  if (!Number.isFinite(cursorUtf16) || bodyEnd <= settledFloorUtf16 || cursorUtf16 >= bodyEnd + waveWidth) {
    return [{ text: bodyText, alpha: 1 }];
  }

  const localCursor = cursorUtf16 - bodyStart;
  const localFloor = Math.max(0, Math.min(len, Math.floor(settledFloorUtf16 - bodyStart)));
  let activeTailEnd = 0;
  let hasRelevantTail = false;
  if (tailWaves && tailWaves.length > 0) {
    for (let i = 0; i < tailWaves.length; i += 1) {
      const tw = tailWaves[i]!;
      const twStart = tw.start ?? 0;
      if (tw.end > bodyStart && twStart < bodyEnd) {
        hasRelevantTail = true;
        activeTailEnd = Math.max(activeTailEnd, Math.min(len, tw.end - bodyStart));
      }
    }
  }
  const waveEnd = Math.min(
    len,
    Math.max(
      localFloor,
      activeTailEnd > 0 ? snapUtf16GraphemeBoundary(bodyText, activeTailEnd) : 0,
      snapUtf16GraphemeBoundary(bodyText, Math.ceil(localCursor)),
    ),
  );
  const settledEnd = Math.min(
    waveEnd,
    Math.max(localFloor, snapUtf16GraphemeBoundary(bodyText, Math.floor(localCursor - waveWidth))),
  );

  const runs: InkAlphaRun[] = [];
  let pendingStart = -1;
  let pendingEnd = -1;
  let pendingAlpha = -1;

  const flushRun = (): void => {
    if (pendingStart >= 0 && pendingEnd > pendingStart) {
      runs.push({ text: bodyText.slice(pendingStart, pendingEnd), alpha: pendingAlpha });
    }
    pendingStart = -1;
    pendingEnd = -1;
    pendingAlpha = -1;
  };

  const pushSpan = (start: number, end: number, alpha: number): void => {
    if (end <= start) return;
    if (
      pendingStart >= 0 &&
      pendingEnd === start &&
      ((pendingAlpha === 0 && alpha === 0) ||
        (pendingAlpha >= 0.995 && alpha >= 0.995) ||
        (pendingAlpha > 0 &&
          alpha > 0 &&
          pendingAlpha < 0.995 &&
          alpha < 0.995 &&
          Math.abs(pendingAlpha - alpha) < INK_ALPHA_MERGE_TOLERANCE))
    ) {
      pendingEnd = end;
      return;
    }
    flushRun();
    pendingStart = start;
    pendingEnd = end;
    pendingAlpha = alpha;
  };

  if (settledEnd > 0) pushSpan(0, settledEnd, 1);

  let transparentStart = waveEnd;
  for (let pos = settledEnd; pos < waveEnd; ) {
    const nextPos = snapUtf16GraphemeBoundary(bodyText, pos + 1);
    let t = clamp01((localCursor - pos) / waveWidth);
    if (hasRelevantTail && tailWaves && pos < activeTailEnd) {
      const globalPos = bodyStart + pos;
      for (let ti = 0; ti < tailWaves.length; ti += 1) {
        const tw = tailWaves[ti]!;
        if (globalPos >= (tw.start ?? 0) && globalPos < tw.end) {
          const tTail = clamp01((tw.cursor - globalPos) / Math.max(1, tw.waveWidth));
          if (tTail > t) t = tTail;
        }
      }
    }
    const alpha = Number((t * t * (3 - 2 * t)).toFixed(3));
    if (alpha <= INK_BLOOM_MIN_ALPHA && pos >= activeTailEnd) {
      transparentStart = pos;
      break;
    }
    if (alpha <= INK_BLOOM_MIN_ALPHA) {
      pushSpan(pos, nextPos, 0);
    } else {
      pushSpan(pos, nextPos, alpha);
    }
    pos = nextPos;
  }

  if (transparentStart < len && lookaheadChars > 0) {
    // When `localCursor < 0` (a pre-mounted lookahead-only next ink block), only
    // spend the remaining lookahead budget crossing into this block so paragraph
    // heights expand gradually ahead of the wave instead of jumping at block boundaries.
    const budget =
      localCursor < 0
        ? Math.max(0, Math.ceil(localCursor + lookaheadChars))
        : lookaheadChars;
    if (budget > 0) {
      let lookEnd = Math.min(len, Math.max(waveEnd, transparentStart) + budget);
      const maxSnap = Math.min(len, lookEnd + 6);
      while (lookEnd < maxSnap && !/[\s\n.,!?;:，。！？；：]/.test(bodyText[lookEnd]!)) {
        lookEnd += 1;
      }
      lookEnd = snapUtf16GraphemeBoundary(bodyText, lookEnd);
      if (lookEnd > transparentStart) pushSpan(transparentStart, lookEnd, 0);
    }
  }
  flushRun();
  return runs;
}

/**
 * Code-span-aware whole-block check for complex Markdown constructs.
 * Replaces valid inline code spans with a harmless placeholder before testing
 * the full block so links spanning formatted text (e.g. `[**文档**](url)` or
 * `` [`code`](url) ``) and `__bold__` are always detected and routed to host `<Markdown>`.
 */
function hasComplexMarkdownOutsideCode(rawBody: string, streaming: boolean): boolean {
  let outside = "";
  let i = 0;
  const len = rawBody.length;
  while (i < len) {
    if (rawBody[i] === "`") {
      if (rawBody[i + 1] === "`") return true;
      const close = rawBody.indexOf("`", i + 1);
      if (close === -1) {
        if (streaming) {
          outside += "X";
          break;
        }
        outside += "`";
        i += 1;
        continue;
      }
      if (close === i + 1) return true;
      outside += "X";
      i = close + 1;
      continue;
    }
    const nextTick = rawBody.indexOf("`", i);
    if (nextTick === -1) {
      outside += rawBody.slice(i);
      break;
    }
    outside += rawBody.slice(i, nextTick);
    i = nextTick;
  }
  return (streaming ? STREAMING_COMPLEX_MD_RE : PLAIN_COMPLEX_MD_RE).test(outside);
}

const UNICODE_PUNCT_OR_SYMBOL_RE = /[\p{P}\p{S}]/u;

function isFlankingPunct(ch: string | undefined): boolean {
  return ch !== undefined && UNICODE_PUNCT_OR_SYMBOL_RE.test(ch);
}

/** CommonMark 6.2 left-flanking check for single `*` (rejects `a*(b+c)*d`, `x*(-1)*y`, `a * b`). */
function isLeftFlankingSingleStar(raw: string, idx: number): boolean {
  const after = raw[idx + 1];
  if (after === undefined || /\s/.test(after)) return false;
  if (!isFlankingPunct(after)) return true;
  if (idx === 0) return true;
  const before = raw[idx - 1]!;
  return /\s/.test(before) || isFlankingPunct(before);
}

/** CommonMark 6.2 right-flanking check for single `*`. */
function isRightFlankingSingleStar(raw: string, idx: number): boolean {
  const before = raw[idx - 1];
  if (before === undefined || /\s/.test(before)) return false;
  if (!isFlankingPunct(before)) return true;
  if (idx === raw.length - 1) return true;
  const after = raw[idx + 1]!;
  return /\s/.test(after) || isFlankingPunct(after);
}

type BoldScanResult =
  | { readonly kind: "closed"; readonly close: number }
  | { readonly kind: "unclosed"; readonly end: number }
  | { readonly kind: "complex" };

/** Scan from after `**` to its matching `**`, skipping valid inline `` `code` `` spans inside bold. */
function scanBoldClose(rawBody: string, start: number): BoldScanResult {
  const len = rawBody.length;
  let p = start;
  while (p < len) {
    const ch = rawBody[p]!;
    if (ch === "`") {
      if (rawBody[p + 1] === "`") return { kind: "complex" };
      const closeTick = rawBody.indexOf("`", p + 1);
      if (closeTick === -1) return { kind: "unclosed", end: len };
      if (closeTick === p + 1) return { kind: "complex" };
      p = closeTick + 1;
      continue;
    }
    if (ch === "*") {
      if (rawBody[p + 1] === "*") {
        if (rawBody[p + 2] === "*") return { kind: "complex" };
        return { kind: "closed", close: p };
      }
      if (p === len - 1) return { kind: "unclosed", end: p };
      return { kind: "complex" };
    }
    p += 1;
  }
  return { kind: "unclosed", end: len };
}

/**
 * Parse lightweight inline `**bold**`, `` `code` ``, `` **`bold-code`** ``,
 * `*italic*`, and (while streaming) plain `[label](url)` spans so normal prose,
 * headings, lists, and blockquotes stream smoothly character-by-character
 * instead of popping in as whole-block `<RichMarkdownBlock>` jumps.
 *
 * Returns `null` for complex inline Markdown (images, formatted links like
 * `[**doc**](url)`, math, escapes, multi-backtick code, `__bold__`, or any link
 * once `streaming === false`) so host `<Markdown>` owns those faithfully.
 * When `streaming` is `false` (complete), unmatched `` ` ``, `*`, or `**` are
 * preserved verbatim so completed replies never drop source characters.
 */
export function parseSimpleInlineSpans(
  rawBody: string,
  streaming = true,
): { text: string; spans: readonly StyledInlineSpan[] } | null {
  if (rawBody.length === 0) return null;
  if (hasComplexMarkdownOutsideCode(rawBody, streaming)) return null;
  const triggerRe = streaming ? STREAMING_INLINE_MD_RE : SIMPLE_INLINE_MD_RE;
  if (!triggerRe.test(rawBody)) {
    return { text: rawBody, spans: [] };
  }

  const spans: StyledInlineSpan[] = [];
  let out = "";
  let i = 0;
  const len = rawBody.length;
  const appendSpan = (seg: string, style: InlineSpanStyle) => {
    if (seg.length === 0) return;
    const prev = spans[spans.length - 1];
    if (prev !== undefined && prev.style === style) {
      spans[spans.length - 1] = {
        text: prev.text + seg,
        style,
        start: prev.start,
        end: prev.end + seg.length,
      };
    } else {
      const start = out.length;
      spans.push({ text: seg, style, start, end: start + seg.length });
    }
    out += seg;
  };

  /** Emit bold inner text, turning paired `` `code` `` spans inside into `"bold-code"`. */
  const appendBoldContent = (inner: string, allowUnclosedCode: boolean): boolean => {
    let p = 0;
    const n = inner.length;
    while (p < n) {
      const tick = inner.indexOf("`", p);
      if (tick === -1) {
        appendSpan(inner.slice(p), "bold");
        return true;
      }
      if (tick > p) appendSpan(inner.slice(p, tick), "bold");
      if (inner[tick + 1] === "`") return false;
      const closeTick = inner.indexOf("`", tick + 1);
      if (closeTick === -1) {
        if (!allowUnclosedCode) return false;
        appendSpan(inner.slice(tick + 1), "bold-code");
        return true;
      }
      if (closeTick === tick + 1) return false;
      appendSpan(inner.slice(tick + 1, closeTick), "bold-code");
      p = closeTick + 1;
    }
    return true;
  };

  while (i < len) {
    const ch = rawBody[i]!;
    if (ch === "`") {
      // Multi-backtick inline code stays on host Markdown.
      if (rawBody[i + 1] === "`") return null;
      const close = rawBody.indexOf("`", i + 1);
      if (close === -1) {
        if (!streaming) {
          // Completed message: an unmatched backtick is literal text in CommonMark.
          appendSpan("`", "plain");
          i += 1;
          continue;
        }
        // Streaming mid-span: render inner text as code without jumping the block.
        appendSpan(rawBody.slice(i + 1), "code");
        break;
      }
      if (close === i + 1) return null;
      // Everything inside backticks is literal code text (never complex Markdown).
      appendSpan(rawBody.slice(i + 1, close), "code");
      i = close + 1;
      continue;
    }
    if (streaming && ch === "[") {
      // Plain `[label](url)` links stream smoothly in link color and hand off to
      // host `<Markdown>` once ink finishes so completed links stay interactive.
      let closeBracket = -1;
      for (let p = i + 1; p < len; p += 1) {
        const c = rawBody[p]!;
        if (c === "\n" || c === "[") break;
        if (c === "]") {
          closeBracket = p;
          break;
        }
      }
      if (closeBracket > i && rawBody[closeBracket + 1] === "(") {
        const label = rawBody.slice(i + 1, closeBracket);
        // Formatted links (`[**doc**](url)`, `` [`code`](url) ``) or empty labels stay on host `<Markdown>`.
        if (label.length === 0 || /[*`[\]\n]/.test(label)) {
          return null;
        }
        const urlStart = closeBracket + 2;
        let closeParen = -1;
        for (let p = urlStart; p < len; p += 1) {
          const c = rawBody[p]!;
          if (c === "\n" || c === "(" || /\s/.test(c)) return null;
          if (c === ")") {
            closeParen = p;
            break;
          }
        }
        if (closeParen === -1) {
          // Mid-stream URL still arriving: show clean styled label without exposing raw URL.
          appendSpan(label, "link");
          break;
        }
        if (closeParen === urlStart) return null;
        appendSpan(label, "link");
        i = closeParen + 1;
        continue;
      }
      // Plain `[text]` not followed by `(`: emit literal `[` and continue.
      appendSpan("[", "plain");
      i += 1;
      continue;
    }
    if (ch === "*") {
      if (rawBody[i + 1] !== "*") {
        // Bare trailing `*`: withhold mid-stream, preserve verbatim once complete (`src/*`).
        if (i === len - 1) {
          if (!streaming) {
            appendSpan("*", "plain");
            i += 1;
            continue;
          }
          break;
        }
        // CommonMark flanking & glob safety: reject `a * b`, `src/*.ts`, `a*(b+c)*d`, `x*(-1)*y`.
        if (!isLeftFlankingSingleStar(rawBody, i) || (i > 0 && rawBody[i - 1] === "/")) {
          return null;
        }
        // Scan for matching closing single `*` (no nested `*` or backticks).
        let closeItalic = -1;
        for (let p = i + 1; p < len; p += 1) {
          const c = rawBody[p]!;
          if (c === "`") return null;
          if (c === "*") {
            if (rawBody[p + 1] === "*") return null;
            closeItalic = p;
            break;
          }
        }
        if (closeItalic === -1) {
          if (!streaming) {
            appendSpan("*", "plain");
            i += 1;
            continue;
          }
          // Mid-stream unclosed `*` after an identifier char (e.g. `Markdown*斜体`):
          // keep literal `*` on the Ink path instead of flipping to RichMarkdownBlock
          // and back once the closing `*` arrives.
          const prevCh = i > 0 ? rawBody[i - 1]! : "";
          if (i > 0 && /[A-Za-z0-9_/]/.test(prevCh)) {
            appendSpan("*", "plain");
            i += 1;
            continue;
          }
          appendSpan(rawBody.slice(i + 1), "italic");
          break;
        }
        if (!isRightFlankingSingleStar(rawBody, closeItalic)) {
          return null;
        }
        const innerItalic = rawBody.slice(i + 1, closeItalic);
        if (
          innerItalic.length === 0 ||
          /\s/.test(innerItalic[0]!) ||
          /\s/.test(innerItalic[innerItalic.length - 1]!)
        ) {
          return null;
        }
        appendSpan(innerItalic, "italic");
        i = closeItalic + 1;
        continue;
      }
      if (rawBody[i + 2] === "*") return null;
      // CommonMark flanking rule: `**` followed by whitespace (e.g. Python `x ** 2 + y ** 2`
      // or `** foo **`) is never a bold opener — delegate to host Markdown so operators are preserved.
      if (i + 2 < len && /\s/.test(rawBody[i + 2]!)) {
        return null;
      }
      const boldScan = scanBoldClose(rawBody, i + 2);
      if (boldScan.kind === "complex") return null;
      if (boldScan.kind === "unclosed") {
        if (!streaming) {
          // Completed message: unmatched `**` (`abc**`) stays literal verbatim.
          appendSpan("**", "plain");
          i += 2;
          continue;
        }
        // Streaming mid-bold (including mid-`**`code`): render arrived chars smoothly.
        const innerOpen = rawBody.slice(i + 2, boldScan.end);
        if (!appendBoldContent(innerOpen, true)) return null;
        break;
      }
      const inner = rawBody.slice(i + 2, boldScan.close);
      if (
        inner.length === 0 ||
        /\s/.test(inner[0]!) ||
        /\s/.test(inner[inner.length - 1]!)
      ) {
        return null;
      }
      if (!appendBoldContent(inner, false)) return null;
      i = boldScan.close + 2;
      continue;
    }
    let next = i + 1;
    while (
      next < len &&
      rawBody[next] !== "`" &&
      rawBody[next] !== "*" &&
      (!streaming || rawBody[next] !== "[")
    ) {
      next += 1;
    }
    const plainChunk = rawBody.slice(i, next);
    appendSpan(plainChunk, "plain");
    i = next;
  }

  if (out.length === 0) return null;
  return { text: out, spans };
}

/**
 * Intersect alpha runs with inline `bold`/`code` spans so styled paragraphs
 * keep the exact same 0->1 smoothstep ink wave without falling back to whole-block pops.
 */
export function applyInlineStylesToRuns(
  runs: readonly InkAlphaRun[],
  spans: readonly StyledInlineSpan[] | undefined,
): readonly InkAlphaRun[] {
  if (!spans || spans.length === 0 || runs.length === 0) return runs;
  const out: InkAlphaRun[] = [];
  let spanIdx = 0;
  let offset = 0;

  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r]!;
    let pos = 0;
    const runLen = run.text.length;
    while (pos < runLen) {
      const globalPos = offset + pos;
      while (spanIdx < spans.length && spans[spanIdx]!.end <= globalPos) {
        spanIdx += 1;
      }
      const span = spans[spanIdx];
      if (span === undefined || span.start > globalPos) {
        const nextBoundary = span !== undefined ? Math.min(runLen, span.start - offset) : runLen;
        out.push({ text: run.text.slice(pos, nextBoundary), alpha: run.alpha, style: "plain" });
        pos = nextBoundary;
      } else {
        const takeEnd = Math.min(runLen, span.end - offset);
        out.push({ text: run.text.slice(pos, takeEnd), alpha: run.alpha, style: span.style });
        pos = takeEnd;
      }
    }
    offset += runLen;
  }
  return out;
}

function isFenceClose(line: string, markerChar: string, markerLen: number): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  let count = 0;
  while (i + count < line.length && line[i + count] === markerChar) count += 1;
  if (count < markerLen) return false;
  for (let j = i + count; j < line.length; j += 1) {
    if (line[j] !== " " && line[j] !== "\t") return false;
  }
  return true;
}

/** Parse one block into a lightweight `ParsedInkBlock`, or `null` when host `<Markdown>` is needed. */
export function parseInkBlock(
  rawBlockText: string,
  blockStartOffset: number,
  streaming = true,
): ParsedInkBlock | null {
  if (rawBlockText.length === 0) return null;
  const lines = rawBlockText.split("\n");

  const fenceOpen = FENCE_OPEN_RE.exec(lines[0] ?? "");
  if (fenceOpen !== null) {
    const marker = fenceOpen[1] ?? "```";
    const markerChar = marker[0] === "~" ? "~" : "`";
    const end =
      lines.length > 1 && isFenceClose(lines[lines.length - 1] ?? "", markerChar, marker.length)
        ? lines.length - 1
        : lines.length;
    const bodyStart = blockStartOffset + (lines[0]?.length ?? 0) + 1;
    const body = lines.slice(1, end).join("\n");
    return { kind: "code", text: body, bodyStart, bodyEnd: bodyStart + body.length };
  }

  if (lines.every((l) => BLOCKQUOTE_RE.test(l))) {
    const stripped = lines.map((l) => l.replace(/^ {0,3}>\s?/, ""));
    const body = stripped.join("\n").trim();
    const parsed = parseSimpleInlineSpans(body, streaming);
    if (parsed === null) return null;
    const bodyStart = blockStartOffset + ((lines[0]?.length ?? 0) - (stripped[0]?.length ?? 0));
    return {
      kind: "blockquote",
      text: parsed.text,
      bodyStart,
      bodyEnd: bodyStart + parsed.text.length,
      ...(parsed.spans.length > 0 ? { spans: parsed.spans } : {}),
    };
  }

  if (lines.length > 1 || HR_RE.test(rawBlockText) || MATH_FENCE_RE.test(rawBlockText)) return null;

  const mkInline = (
    kind: "heading" | "bullet" | "ordered",
    body: string,
    extra: Partial<ParsedInkBlock>,
  ): ParsedInkBlock | null => {
    const parsed = parseSimpleInlineSpans(body, streaming);
    if (parsed === null) return null;
    const bodyStart = blockStartOffset + Math.max(0, rawBlockText.indexOf(body));
    return {
      kind,
      text: parsed.text,
      bodyStart,
      bodyEnd: bodyStart + parsed.text.length,
      ...(parsed.spans.length > 0 ? { spans: parsed.spans } : {}),
      ...extra,
    };
  };

  const heading = ATX_HEADING_BODY_RE.exec(rawBlockText);
  if (heading !== null) {
    const level = Math.max(1, Math.min(6, (heading[1] ?? "#").length)) as 1 | 2 | 3 | 4 | 5 | 6;
    return mkInline("heading", (heading[2] ?? "").replace(/\s+#+\s*$/, ""), { level });
  }
  const bullet = BULLET_BODY_RE.exec(rawBlockText);
  if (bullet !== null) return mkInline("bullet", bullet[1] ?? "", { marker: "•" });
  const ordered = ORDERED_BODY_RE.exec(rawBlockText);
  if (ordered !== null) return mkInline("ordered", ordered[2] ?? "", { marker: ordered[1] ?? "1." });

  if (PENDING_SYNTAX_PREFIX_RE.test(rawBlockText) || TABLE_ROW_RE.test(rawBlockText)) return null;
  const parsedPara = parseSimpleInlineSpans(rawBlockText, streaming);
  if (parsedPara === null) return null;
  return {
    kind: "paragraph",
    text: parsedPara.text,
    bodyStart: blockStartOffset,
    bodyEnd: blockStartOffset + parsedPara.text.length,
    ...(parsedPara.spans.length > 0 ? { spans: parsedPara.spans } : {}),
  };
}

/** Withhold partial closing fences or bare trailing `#`/`~`/`` ` `` prefixes mid-stream. */
export function sanitizeStreamingMarkdownPrefix(prefix: string): string {
  if (prefix.length === 0) return "";
  const normalized = prefix.includes("\r") ? prefix.replace(/\r\n?/g, "\n") : prefix;
  const lines = normalized.split("\n");

  let openChar: "`" | "~" | null = null;
  let openLen = 0;
  for (const line of lines) {
    if (openChar === null) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open !== null) {
        const marker = open[1] ?? "```";
        openChar = marker[0] === "~" ? "~" : "`";
        openLen = marker.length;
      }
    } else if (isFenceClose(line, openChar, openLen)) {
      openChar = null;
      openLen = 0;
    }
  }

  const lastLine = lines[lines.length - 1] ?? "";
  if (openChar !== null) {
    const trimmed = lastLine.trimStart();
    if (trimmed.length > 0 && trimmed.length < openLen && [...trimmed].every((c) => c === openChar)) {
      lines.pop();
      return lines.join("\n");
    }
    return normalized;
  }
  if (/^ {0,3}(?:#{1,6}|`{1,2}|~{1,2})$/.test(lastLine)) {
    lines.pop();
    return lines.join("\n");
  }
  return normalized;
}

/** Detect top-level `ui` / `app` fences so `paseo-plugin-genui` owns them untouched. */
export function hasGenUiFence(text: string): boolean {
  if (!text.includes("```") && !text.includes("~~~")) return false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const open = FENCE_OPEN_RE.exec(lines[i] ?? "");
    if (open === null) continue;
    const marker = open[1] ?? "```";
    const lang = (open[2] ?? "").toLowerCase();
    if (lang === "ui" || lang === "app") return true;
    const markerChar = marker[0] === "~" ? "~" : "`";
    let close = i + 1;
    while (close < lines.length && !isFenceClose(lines[close] ?? "", markerChar, marker.length)) {
      close += 1;
    }
    i = close;
  }
  return false;
}

export function isStandaloneMarkdownImage(text: string): boolean {
  return STANDALONE_IMAGE_RE.test(text);
}

/** Gate deciding whether `dsh-assistant-stream` handles an `assistant_message` item. */
export function shouldStreamAssistantMessage(
  text: string,
  phase: "streaming" | "complete",
  wasLiveStreamed = false,
): boolean {
  if (phase !== "streaming" && !wasLiveStreamed) return false;
  if (text.trim().length === 0 || hasGenUiFence(text) || isStandaloneMarkdownImage(text)) {
    return false;
  }
  return true;
}

const LIVE_STREAM_TRACKER_MAX = 64;
const LIVE_STREAM_PREFIX_LEN = 32;

/** Tracks live-streamed messages so `streaming -> complete` keeps the same mounted row (zero flash). */
export function createLiveStreamTracker() {
  const liveIds = new Set<string>();
  const livePrefixes = new Set<string>();
  const liveShortTexts = new Set<string>();
  const addBounded = (set: Set<string>, value: string) => {
    if (set.size >= LIVE_STREAM_TRACKER_MAX) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(value);
  };

  return {
    remember(messageId: string | undefined, text: string): void {
      if (typeof messageId === "string" && messageId.length > 0) addBounded(liveIds, messageId);
      const trimmed = text.trimStart();
      if (trimmed.length >= 12) {
        addBounded(livePrefixes, trimmed.slice(0, LIVE_STREAM_PREFIX_LEN));
      } else if (trimmed.length > 0) {
        addBounded(liveShortTexts, trimmed);
      }
    },
    has(messageId: string | undefined, text: string): boolean {
      const hasId = typeof messageId === "string" && messageId.length > 0;
      if (hasId && liveIds.has(messageId)) {
        return true;
      }
      const trimmed = text.trimStart();
      if (trimmed.length === 0) return false;
      // Short live texts (<12 chars) ONLY match exact short replies (never prefix-match
      // unrelated long historical messages that happen to share a first character like "我").
      if (trimmed.length < 12) {
        return liveShortTexts.has(trimmed);
      }
      if (livePrefixes.has(trimmed.slice(0, LIVE_STREAM_PREFIX_LEN))) return true;
      for (const candidate of livePrefixes) {
        if (trimmed.startsWith(candidate)) return true;
      }
      return false;
    },
    clear(): void {
      liveIds.clear();
      livePrefixes.clear();
      liveShortTexts.clear();
    },
  };
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const cur = lines[index] ?? "";
  return (
    (cur.includes("|") && TABLE_SEP_RE.test(lines[index + 1] ?? "")) ||
    (TABLE_ROW_RE.test(cur) && index > 0 && TABLE_SEP_RE.test(lines[index - 1] ?? ""))
  );
}

function displayLengthOfBlock(text: string, ink: ParsedInkBlock | null): number {
  if (ink !== null) return ink.text.length;
  return Math.max(1, text.length);
}

function splitMarkdownBlocksFrom(
  normalizedText: string,
  baseOffset: number,
  baseDisplayOffset: number,
  hasPreviousBlocks: boolean,
  initialPendingBlank: boolean,
  streaming: boolean,
): StreamingMarkdownBlock[] {
  const lines = normalizedText.split("\n");
  const lineStarts: number[] = [];
  for (let k = 0, pos = baseOffset; k < lines.length; k += 1) {
    lineStarts.push(pos);
    pos += (lines[k]?.length ?? 0) + 1;
  }

  const blocks: StreamingMarkdownBlock[] = [];
  let pendingBlank = initialPendingBlank;
  let displayCursor = baseDisplayOffset;
  const pushBlock = (startLine: number, endLine: number, text: string, structural: boolean) => {
    if (text.trim().length === 0) return;
    const startOffset = lineStarts[startLine] ?? baseOffset;
    const last = Math.max(startLine, endLine - 1);
    const endOffset = (lineStarts[last] ?? baseOffset) + (lines[last]?.length ?? 0);
    const gapBefore: "none" | "paragraph" =
      !hasPreviousBlocks && blocks.length === 0
        ? "none"
        : pendingBlank || structural
          ? "paragraph"
          : "none";
    const ink = parseInkBlock(text, startOffset, streaming);
    const displayStart = displayCursor;
    const displayEnd = displayStart + displayLengthOfBlock(text, ink);
    displayCursor = displayEnd;
    blocks.push({ startOffset, endOffset, displayStart, displayEnd, text, gapBefore, ink });
    pendingBlank = false;
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      pendingBlank = true;
      i += 1;
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen !== null) {
      const marker = fenceOpen[1] ?? "```";
      const markerChar = marker[0] === "~" ? "~" : "`";
      let end = i + 1;
      let closed = false;
      while (end < lines.length) {
        if (isFenceClose(lines[end] ?? "", markerChar, marker.length)) {
          closed = true;
          end += 1;
          break;
        }
        end += 1;
      }
      const chunk = lines.slice(i, end);
      if (!closed) chunk.push(marker);
      pushBlock(i, end, chunk.join("\n"), true);
      i = end;
      continue;
    }

    if (MATH_FENCE_RE.test(line)) {
      let end = i + 1;
      let closed = false;
      while (end < lines.length) {
        if (MATH_FENCE_RE.test(lines[end] ?? "")) {
          closed = true;
          end += 1;
          break;
        }
        end += 1;
      }
      const chunk = lines.slice(i, end);
      if (!closed) chunk.push("$$");
      pushBlock(i, end, chunk.join("\n"), true);
      i = end;
      continue;
    }

    if (isTableStart(lines, i)) {
      let end = i + 2;
      while (end < lines.length && (lines[end] ?? "").trim().length > 0 && (lines[end] ?? "").includes("|")) {
        end += 1;
      }
      pushBlock(i, end, lines.slice(i, end).join("\n"), true);
      i = end;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      let end = i + 1;
      while (end < lines.length && BLOCKQUOTE_RE.test(lines[end] ?? "")) end += 1;
      pushBlock(i, end, lines.slice(i, end).join("\n"), true);
      i = end;
      continue;
    }

    if (HEADING_RE.test(line) || HR_RE.test(line)) {
      pushBlock(i, i + 1, line, true);
      i += 1;
      continue;
    }

    if (LIST_ITEM_START_RE.test(line)) {
      let end = i + 1;
      while (end < lines.length) {
        const next = lines[end] ?? "";
        if (
          next.trim().length === 0 ||
          LIST_ITEM_START_RE.test(next) ||
          FENCE_OPEN_RE.test(next) ||
          HEADING_RE.test(next) ||
          BLOCKQUOTE_RE.test(next) ||
          MATH_FENCE_RE.test(next) ||
          !/^(?: {2,}|\t)/.test(next)
        ) {
          break;
        }
        end += 1;
      }
      pushBlock(i, end, lines.slice(i, end).join("\n"), false);
      i = end;
      continue;
    }

    pushBlock(i, i + 1, line, false);
    i += 1;
  }
  return blocks;
}

/** Split a Markdown message into offset-keyed blocks with pre-parsed `ink` and unified display coordinates. */
export function splitStreamingMarkdownBlocks(
  rawText: string,
  streaming = true,
): StreamingMarkdownBlock[] {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  return splitMarkdownBlocksFrom(normalized, 0, 0, false, false, streaming);
}

function hasBlankLineBetween(text: string, prevEndOffset: number, nextStartOffset: number): boolean {
  const firstBreak = text.indexOf("\n", prevEndOffset);
  if (firstBreak === -1 || firstBreak + 1 >= nextStartOffset) return false;
  return true;
}

/**
 * Total length of the message in unified display coordinates (stripped display
 * text for ink blocks + stable advance length for rich blocks).
 */
export function totalBlockDisplayLength(blocks: readonly StreamingMarkdownBlock[]): number {
  return blocks.length > 0 ? blocks[blocks.length - 1]!.displayEnd : 0;
}

/**
 * Longest common prefix length in unified display coordinates between two block
 * lists (O(changed blocks) via reference identity skip on settled prefixes).
 */
export function commonDisplayPrefixLen(
  prevBlocks: readonly StreamingMarkdownBlock[],
  nextBlocks: readonly StreamingMarkdownBlock[],
): number {
  const count = Math.min(prevBlocks.length, nextBlocks.length);
  let common = 0;
  for (let i = 0; i < count; i += 1) {
    const a = prevBlocks[i]!;
    const b = nextBlocks[i]!;
    if (a === b) {
      common = a.displayEnd;
      continue;
    }
    if (a.displayStart !== b.displayStart || (a.ink === null) !== (b.ink === null)) {
      return common;
    }
    const aStr = a.ink !== null ? a.ink.text : a.text;
    const bStr = b.ink !== null ? b.ink.text : b.text;
    const minLen = Math.min(aStr.length, bStr.length);
    let k = 0;
    while (k < minLen && aStr.charCodeAt(k) === bStr.charCodeAt(k)) k += 1;
    common = a.displayStart + k;
    if (k < aStr.length || k < bStr.length) return common;
    common = a.displayEnd;
  }
  return common;
}

/**
 * Incrementally update streaming Markdown blocks when `nextText` appends to
 * `prevText`, reusing settled prefix block references (O(tail) instead of O(n))
 * while producing results strictly identical to `splitStreamingMarkdownBlocks`.
 *
 * Switching `streaming` -> `complete` always re-parses so complete-state
 * verbatim fidelity applies even when `nextText === prevText`.
 */
export function updateStreamingMarkdownBlocks(
  prevText: string,
  prevBlocks: readonly StreamingMarkdownBlock[],
  nextText: string,
  streaming = true,
  prevStreaming = streaming,
): readonly StreamingMarkdownBlock[] {
  if (nextText === prevText && streaming === prevStreaming) return prevBlocks;
  if (nextText.length === 0) return [];
  if (
    streaming !== prevStreaming ||
    prevBlocks.length < 2 ||
    prevText.length === 0 ||
    prevText.includes("\r") ||
    nextText.includes("\r") ||
    !nextText.startsWith(prevText)
  ) {
    return splitStreamingMarkdownBlocks(nextText, streaming);
  }

  // Re-parse from the last existing block so unfinished fences, tables, lists,
  // or blockquotes absorb appended lines. Step back past preceding blocks that
  // can absorb contiguous next lines (table headers with `|`, list items that
  // may absorb indented continuations such as `  $$x$$`, or blockquotes).
  let keepCount = prevBlocks.length - 1;
  while (keepCount > 0) {
    const tailAnchor = prevBlocks[keepCount]!;
    const prevBlock = prevBlocks[keepCount - 1]!;
    if (tailAnchor.startOffset <= prevBlock.endOffset || nextText[tailAnchor.startOffset - 1] !== "\n") {
      return splitStreamingMarkdownBlocks(nextText, streaming);
    }
    const blankBetween = hasBlankLineBetween(prevText, prevBlock.endOffset, tailAnchor.startOffset);
    if (
      !blankBetween &&
      (prevBlock.text.includes("|") ||
        LIST_ITEM_START_RE.test(prevBlock.text) ||
        BLOCKQUOTE_RE.test(prevBlock.text))
    ) {
      keepCount -= 1;
      continue;
    }
    const tailBlocks = splitMarkdownBlocksFrom(
      nextText.slice(tailAnchor.startOffset),
      tailAnchor.startOffset,
      prevBlock.displayEnd,
      true,
      blankBetween,
      streaming,
    );
    if (tailBlocks.length === 0) return prevBlocks.slice(0, keepCount);
    const merged = prevBlocks.slice(0, keepCount);
    for (let i = 0; i < tailBlocks.length; i += 1) merged.push(tailBlocks[i]!);
    return merged;
  }

  return splitStreamingMarkdownBlocks(nextText, streaming);
}

/**
 * O(log N) prefix block count reached by `cursorDisplay` with zero array allocation.
 * When `lookaheadChars > 0`, also includes at most one immediately following `ink`
 * block whose `displayStart` falls inside `cursorDisplay + lookaheadChars` so its
 * transparent pre-layout lets the 60Hz height spring glide smoothly across paragraph
 * boundaries (never pre-mounts `RichMarkdownBlock`s that play mount fade-ins).
 */
export function countVisibleWaveBlocks(
  fullBlocks: readonly StreamingMarkdownBlock[],
  cursorDisplay: number,
  targetDisplay: number,
  lookaheadChars = 0,
  paragraphLookaheadChars = 0,
): number {
  if (fullBlocks.length === 0 || targetDisplay <= 0) return 0;
  if (!Number.isFinite(cursorDisplay) || cursorDisplay >= targetDisplay) return fullBlocks.length;
  const reached = Math.ceil(cursorDisplay);
  if (reached <= 0 && lookaheadChars <= 0) return 0;

  let lo = 0;
  let hi = fullBlocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const block = fullBlocks[mid]!;
    if (block.displayStart < reached) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && lo < fullBlocks.length) {
    const activeBlock = fullBlocks[lo - 1]!;
    let count = lo;
    // Adjacent plain paragraphs on Native share the wide paragraph lookahead pool so
    // `measuredHeight` never hits a premature ceiling at the end of a paragraph (or
    // across short bridge paragraphs), while stopping immediately at any Rich or
    // non-paragraph block.
    if (
      paragraphLookaheadChars > 0 &&
      activeBlock.ink !== null &&
      activeBlock.ink.kind === "paragraph"
    ) {
      const paraReach = Math.ceil(cursorDisplay + paragraphLookaheadChars);
      while (count < fullBlocks.length) {
        const nb = fullBlocks[count]!;
        if (nb.ink === null || nb.ink.kind !== "paragraph") break;
        if (nb.displayStart >= paraReach) break;
        count += 1;
      }
    }
    // Continue checking `fullBlocks[count]` against the compact cross-block budget
    // (<= 44 chars) even after spanning short bridge paragraphs, so a dense code block
    // right behind a 5-char bridge still mounts on time and releases sub-line pacing
    // early (Rich blocks are never pre-mounted).
    const crossBlockLookahead = Math.min(lookaheadChars, CROSS_BLOCK_LOOKAHEAD_MAX_CHARS);
    if (crossBlockLookahead > 0 && count < fullBlocks.length) {
      const nextBlock = fullBlocks[count]!;
      if (nextBlock.ink !== null && nextBlock.displayStart < Math.ceil(cursorDisplay + crossBlockLookahead)) {
        count += 1;
      }
    }
    return count;
  }
  return lo;
}

/** O(log N) prefix selector returning all blocks reached by `cursorDisplay` with zero re-parsing. */
export function selectVisibleWaveBlocks(
  fullBlocks: readonly StreamingMarkdownBlock[],
  cursorDisplay: number,
  targetDisplay: number,
): readonly StreamingMarkdownBlock[] {
  const count = countVisibleWaveBlocks(fullBlocks, cursorDisplay, targetDisplay);
  if (count <= 0) return [];
  return count >= fullBlocks.length ? fullBlocks : fullBlocks.slice(0, count);
}
