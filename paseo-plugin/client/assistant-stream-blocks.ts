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

export type InlineSpanStyle = "plain" | "bold" | "code";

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
 * host `<Markdown>`: links/images (`[...](...)`, `![`), LaTeX (`$`), GFM
 * strikethrough (`~~`), backslash escapes (`\`), real HTML/autolinks (`<tag`,
 * `<https://`), and boundary-delimited `_italic_` / `__bold__`.
 * Plain tildes (`0 ~ 300ms`), intra-word underscores (`foo_bar`), bare `<`,
 * and ANY punctuation inside `` `code` `` stay on the smooth ink-wave path.
 */
const PLAIN_COMPLEX_MD_RE = /!\[|\[[^\]]*\]\(|~~|\$|\\|<(?:https?:\/\/|[A-Za-z/])|(?:^|[\s(\[（【])_[^_\s]/;
const SIMPLE_INLINE_MD_RE = /[`*]/;
const ATX_HEADING_BODY_RE = /^ {0,3}(#{1,6})\s+(.+)$/;
const BULLET_BODY_RE = /^ {0,3}[-*+]\s+(.+)$/;
const ORDERED_BODY_RE = /^ {0,3}(\d+[.)])\s+(.+)$/;
const PENDING_SYNTAX_PREFIX_RE = /^ {0,3}(?:#+|[-*+]\s*$|\d+[.)]?\s*$|>\s*$)/;

/** Base 30fps frame threshold for calm/slow streaming (28ms -> steady 33.3ms). */
export const INK_FRAME_INTERVAL_MS = 28;
/** High-motion 60fps frame threshold engaged only during fast scrolling/streaming bursts. */
export const INK_FAST_FRAME_INTERVAL_MS = 14;
/** Default/reference wave width (~3 CJK lines); live streaming scales dynamically by rate. */
export const INK_WAVE_WIDTH = 72;
/** Dynamic wave width bounds (~1.2 lines at slow pace up to ~5.5 lines at burst speed). */
export const INK_WAVE_MIN_WIDTH = 28;
export const INK_WAVE_MAX_WIDTH = 144;
/** Default transparent pre-layout lookahead; scales dynamically with wave width. */
export const INK_LOOKAHEAD_CHARS = 28;
export const INK_LOOKAHEAD_MIN_CHARS = 16;
export const INK_LOOKAHEAD_MAX_CHARS = 40;
export const PACER_DEJITTER_HORIZON_MS = 340;
export const PACER_COMPLETE_HORIZON_MS = 380;
export const PACER_OPENING_RATE_CPS = 42;
export const PACER_CRUISE_MAX_CPS = 640;
export const PACER_COMPLETE_MAX_CPS = 1200;
export const INK_TAIL_SETTLE_MS = 360;
export const INK_BLOOM_DURATION_MS = 540;
export const INK_BLOOM_MIN_ALPHA = 0.005;
/** Critically-damped natural angular frequency (rad/s) for streaming height chase (~0.36s settle, zero overshoot). */
export const SMOOTH_HEIGHT_OMEGA = 12.5;
const SMOOTH_HEIGHT_EPSILON_PT = 0.5;
const SMOOTH_HEIGHT_VEL_EPSILON = 4;
/** Dynamic bottom soft-veil bounds (~2 lines at slow pace up to ~5.5 lines at burst speed). */
export const VEIL_MIN_HEIGHT = 44;
export const VEIL_MAX_HEIGHT = 128;
export const VEIL_SLICE_COUNT = 18;
export const VEIL_IDLE_FADE_DELAY_MS = 380;
export const VEIL_FADE_IN_MS = 140;
export const VEIL_FADE_OUT_MS = 280;
/** Keep gradient span count bounded (~21 steps) even at 144-char burst waves so CoreText cost stays flat. */
const INK_ALPHA_MERGE_TOLERANCE = 0.048;

/** Pre-compute smooth power-curve slice opacities (0 -> 0.98) for the native bottom veil. */
export function buildVeilSliceAlphas(sliceCount = VEIL_SLICE_COUNT): readonly number[] {
  const count = Math.max(2, Math.floor(sliceCount));
  const alphas: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = (i + 1) / count;
    // Steep ease-in curve: virtually invisible near the top, seamlessly solid at the clip edge.
    const alpha = Math.pow(t, 2.2) * 0.98;
    alphas.push(Number(alpha.toFixed(3)));
  }
  return alphas;
}

/**
 * Dynamically scale bottom veil height (~2 to ~5.5 lines) with live height glide
 * velocity so slow output reveals crisply while fast bursts glide out of a deep,
 * velvety fade without ever obscuring tiny 1-line replies.
 */
export function stepDynamicVeilHeight(
  currentVeilHeight: number,
  heightVelocityPtPerSec: number,
  displayHeight: number,
  dtMs: number,
): number {
  const maxAllowed =
    Number.isFinite(displayHeight) && displayHeight > 0
      ? Math.max(16, Math.min(VEIL_MAX_HEIGHT, displayHeight * 0.62))
      : VEIL_MAX_HEIGHT;
  const minAllowed = Math.min(VEIL_MIN_HEIGHT, maxAllowed);
  const vel = Number.isFinite(heightVelocityPtPerSec) && heightVelocityPtPerSec > 0 ? heightVelocityPtPerSec : 0;
  const target = Math.max(minAllowed, Math.min(maxAllowed, VEIL_MIN_HEIGHT + vel * 0.45));
  const safeCurrent = Number.isFinite(currentVeilHeight) && currentVeilHeight > 0 ? currentVeilHeight : target;
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return Number(Math.max(minAllowed, Math.min(maxAllowed, safeCurrent)).toFixed(2));
  }
  const clampedDt = Math.min(dtMs, 80);
  const blend = 1 - Math.exp(-clampedDt / 160);
  const next = safeCurrent + (target - safeCurrent) * blend;
  return Number(Math.max(minAllowed, Math.min(maxAllowed, next)).toFixed(2));
}

/**
 * Smoothly adapt the ink-wave width (~1.2 to ~5.5 lines) to current reveal speed
 * so every glyph gets a consistent ~0.38s soft fade whether the model streams
 * slowly or bursts at 400+ cps.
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
  const target = Math.max(
    INK_WAVE_MIN_WIDTH,
    Math.min(INK_WAVE_MAX_WIDTH, safeRate * 0.38 + 16),
  );
  if (!Number.isFinite(dtMs) || dtMs <= 0) return safeCurrent;
  const clampedDt = Math.min(dtMs, 80);
  // Smooth ~180ms exponential approach prevents abrupt visual width jumps.
  const blend = 1 - Math.exp(-clampedDt / 180);
  const next = safeCurrent + (target - safeCurrent) * blend;
  return Number(Math.max(INK_WAVE_MIN_WIDTH, Math.min(INK_WAVE_MAX_WIDTH, next)).toFixed(2));
}

/** Scale transparent lookahead proportionally to dynamic wave width (~0.7 to ~1.7 lines). */
export function dynamicLookaheadForWave(waveWidth: number): number {
  const safeWave = Number.isFinite(waveWidth) ? waveWidth : INK_WAVE_WIDTH;
  return Math.round(
    Math.max(INK_LOOKAHEAD_MIN_CHARS, Math.min(INK_LOOKAHEAD_MAX_CHARS, safeWave * 0.35)),
  );
}

/**
 * Adaptive frame interval: run silky 60fps during fast height glides or fast
 * text bursts, and automatically drop back to battery-friendly 30fps when calm.
 */
export function adaptiveFrameIntervalMs(rateCps: number, heightVelocityPtPerSec: number): number {
  if (heightVelocityPtPerSec >= 35 || rateCps >= 140) {
    return INK_FAST_FRAME_INTERVAL_MS;
  }
  return INK_FRAME_INTERVAL_MS;
}

/**
 * Exact discrete critically-damped spring step for streaming container height.
 * Turns discrete +21pt/+37pt line/block wraps into continuous ~2-4pt/frame
 * upward motion on the existing 30fps wave clock with zero overshoot and zero extra timers.
 */
export function stepSmoothHeight(
  currentHeight: number,
  currentVelocity: number,
  targetHeight: number,
  dtMs: number,
  omega = SMOOTH_HEIGHT_OMEGA,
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

  const dtSec = Math.min(dtMs, 80) / 1000;
  const vel = Number.isFinite(currentVelocity) && currentVelocity > 0 ? currentVelocity : 0;
  const x = currentHeight - targetHeight; // strictly negative while growing
  const exp = Math.exp(-omega * dtSec);
  const coeff = vel + omega * x;
  const nextX = (x + coeff * dtSec) * exp;
  const nextVel = (vel - omega * coeff * dtSec) * exp;
  const nextHeight = Math.min(targetHeight, Math.max(currentHeight, targetHeight + nextX));

  if (targetHeight - nextHeight <= SMOOTH_HEIGHT_EPSILON_PT && Math.abs(nextVel) <= SMOOTH_HEIGHT_VEL_EPSILON) {
    return { height: targetHeight, velocity: 0, settled: true };
  }
  return { height: nextHeight, velocity: Math.max(0, nextVel), settled: false };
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

/** Dual-phase 30fps continuous wave pacer with calm streaming cruise and smooth tail settle. */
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
  const tailRate = Math.max(24, (Math.max(1, waveWidth) * 1000) / INK_TAIL_SETTLE_MS);
  const unread = targetUtf16 - safeCursor;
  if (unread <= 0) {
    const nextCursor = Math.min(settledTarget, safeCursor + (tailRate * clampedDt) / 1000);
    return {
      cursorUtf16: nextCursor,
      rateCps: nextCursor >= settledTarget ? 0 : Number(tailRate.toFixed(2)),
    };
  }

  const maxCps = isComplete ? PACER_COMPLETE_MAX_CPS : PACER_CRUISE_MAX_CPS;
  const horizonMs = isComplete ? PACER_COMPLETE_HORIZON_MS : PACER_DEJITTER_HORIZON_MS;
  // Once the reply is complete, pace directly toward `settledTarget` with a
  // floor matching `tailRate` so the final ~30 chars never crawl at 22cps.
  const remaining = isComplete ? settledTarget - safeCursor : unread;
  const minCps = isComplete ? Math.max(180, tailRate) : 22;
  const desiredRate = Math.max(minCps, Math.min(maxCps, (remaining * 1000) / horizonMs));
  const safeRate =
    Number.isFinite(currentRateCps) && currentRateCps > 0
      ? currentRateCps
      : Math.min(desiredRate, PACER_OPENING_RATE_CPS);
  const alpha = isComplete ? 0.28 : desiredRate > safeRate ? 0.24 : 0.16;
  const nextRate = Number((safeRate + (desiredRate - safeRate) * alpha).toFixed(2));
  const nextCursor = Math.min(settledTarget, safeCursor + (nextRate * clampedDt) / 1000);
  return { cursorUtf16: nextCursor, rateCps: nextCursor >= settledTarget ? 0 : nextRate };
}

/** Build `0 -> 1` smoothstep ink runs plus a bounded transparent lookahead tail for one block. */
export function buildWaveInkRuns(
  bodyText: string,
  bodyStart: number,
  cursorUtf16: number,
  settledFloorUtf16 = 0,
  waveWidth = INK_WAVE_WIDTH,
  lookaheadChars = INK_LOOKAHEAD_CHARS,
): InkAlphaRun[] {
  const len = bodyText.length;
  if (len === 0) return [];
  const bodyEnd = bodyStart + len;
  if (!Number.isFinite(cursorUtf16) || bodyEnd <= settledFloorUtf16 || cursorUtf16 >= bodyEnd + waveWidth) {
    return [{ text: bodyText, alpha: 1 }];
  }

  const localCursor = cursorUtf16 - bodyStart;
  const localFloor = Math.max(0, Math.min(len, Math.floor(settledFloorUtf16 - bodyStart)));
  const waveEnd = Math.min(
    len,
    Math.max(localFloor, snapUtf16GraphemeBoundary(bodyText, Math.ceil(localCursor))),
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
    const t = Math.max(0, Math.min(1, (localCursor - pos) / waveWidth));
    const alpha = Number((t * t * (3 - 2 * t)).toFixed(3));
    if (alpha <= INK_BLOOM_MIN_ALPHA) {
      transparentStart = pos;
      break;
    }
    pushSpan(pos, nextPos, alpha);
    pos = nextPos;
  }

  if (transparentStart < len && lookaheadChars > 0) {
    let lookEnd = Math.min(len, Math.max(waveEnd, transparentStart) + lookaheadChars);
    const maxSnap = Math.min(len, lookEnd + 6);
    while (lookEnd < maxSnap && !/[\s\n.,!?;:，。！？；：]/.test(bodyText[lookEnd]!)) {
      lookEnd += 1;
    }
    lookEnd = snapUtf16GraphemeBoundary(bodyText, lookEnd);
    if (lookEnd > transparentStart) pushSpan(transparentStart, lookEnd, 0);
  }
  flushRun();
  return runs;
}

/**
 * Parse lightweight inline `**bold**` and `` `code` `` spans so normal prose,
 * headings, lists, and blockquotes stream smoothly character-by-character
 * instead of popping in as whole-block `<RichMarkdownBlock>` jumps.
 *
 * Returns `null` for complex inline Markdown (links, images, italics, math,
 * escapes, pipes) so the host `<Markdown>` owns those faithfully.
 */
export function parseSimpleInlineSpans(
  rawBody: string,
): { text: string; spans: readonly StyledInlineSpan[] } | null {
  if (rawBody.length === 0) return null;
  if (!SIMPLE_INLINE_MD_RE.test(rawBody)) {
    return PLAIN_COMPLEX_MD_RE.test(rawBody) ? null : { text: rawBody, spans: [] };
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

  while (i < len) {
    const ch = rawBody[i]!;
    if (ch === "`") {
      // Multi-backtick inline code stays on host Markdown.
      if (rawBody[i + 1] === "`") return null;
      const close = rawBody.indexOf("`", i + 1);
      if (close === -1) {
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
    if (ch === "*") {
      if (rawBody[i + 1] !== "*") {
        // Single `*` italic/emphasis or bare trailing `*`: let host Markdown handle closed italic,
        // or withhold a bare trailing `*` at the very end of a streaming line.
        if (i === len - 1) break;
        return null;
      }
      if (rawBody[i + 2] === "*") return null;
      const close = rawBody.indexOf("**", i + 2);
      if (close === -1) {
        // Streaming mid-bold: render already-arrived bold chars smoothly.
        let end = len;
        if (rawBody[end - 1] === "*") end -= 1;
        const innerOpen = rawBody.slice(i + 2, end);
        if (PLAIN_COMPLEX_MD_RE.test(innerOpen)) return null;
        appendSpan(innerOpen, "bold");
        break;
      }
      const inner = rawBody.slice(i + 2, close);
      if (inner.length === 0 || inner.includes("`") || inner.includes("*") || PLAIN_COMPLEX_MD_RE.test(inner)) {
        return null;
      }
      appendSpan(inner, "bold");
      i = close + 2;
      continue;
    }
    let next = i + 1;
    while (next < len && rawBody[next] !== "`" && rawBody[next] !== "*") next += 1;
    const plainChunk = rawBody.slice(i, next);
    if (PLAIN_COMPLEX_MD_RE.test(plainChunk)) return null;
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
export function parseInkBlock(rawBlockText: string, blockStartOffset: number): ParsedInkBlock | null {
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
    const parsed = parseSimpleInlineSpans(body);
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
    const parsed = parseSimpleInlineSpans(body);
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
  const parsedPara = parseSimpleInlineSpans(rawBlockText);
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
  const normalized = prefix.replace(/\r\n?/g, "\n");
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
      const prefix = text.trimStart().slice(0, LIVE_STREAM_PREFIX_LEN);
      if (prefix.length >= 12) addBounded(livePrefixes, prefix);
    },
    has(messageId: string | undefined, text: string): boolean {
      if (typeof messageId === "string" && messageId.length > 0 && liveIds.has(messageId)) {
        return true;
      }
      const trimmed = text.trimStart();
      if (trimmed.length < 12) return false;
      if (livePrefixes.has(trimmed.slice(0, LIVE_STREAM_PREFIX_LEN))) return true;
      for (const candidate of livePrefixes) {
        if (trimmed.startsWith(candidate)) return true;
      }
      return false;
    },
    clear(): void {
      liveIds.clear();
      livePrefixes.clear();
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

function splitMarkdownBlocksFrom(
  normalizedText: string,
  baseOffset: number,
  hasPreviousBlocks: boolean,
  initialPendingBlank: boolean,
): StreamingMarkdownBlock[] {
  const lines = normalizedText.split("\n");
  const lineStarts: number[] = [];
  for (let k = 0, pos = baseOffset; k < lines.length; k += 1) {
    lineStarts.push(pos);
    pos += (lines[k]?.length ?? 0) + 1;
  }

  const blocks: StreamingMarkdownBlock[] = [];
  let pendingBlank = initialPendingBlank;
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
    blocks.push({ startOffset, endOffset, text, gapBefore, ink: parseInkBlock(text, startOffset) });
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

/** Split a Markdown message into offset-keyed blocks with pre-parsed `ink` metadata. */
export function splitStreamingMarkdownBlocks(rawText: string): StreamingMarkdownBlock[] {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  return splitMarkdownBlocksFrom(normalized, 0, false, false);
}

function hasBlankLineBetween(text: string, prevEndOffset: number, nextStartOffset: number): boolean {
  const firstBreak = text.indexOf("\n", prevEndOffset);
  if (firstBreak === -1 || firstBreak + 1 >= nextStartOffset) return false;
  return true;
}

/**
 * Incrementally update streaming Markdown blocks when `nextText` appends to
 * `prevText`, reusing settled prefix block references (O(tail) instead of O(n))
 * while producing results strictly identical to `splitStreamingMarkdownBlocks`.
 */
export function updateStreamingMarkdownBlocks(
  prevText: string,
  prevBlocks: readonly StreamingMarkdownBlock[],
  nextText: string,
): readonly StreamingMarkdownBlock[] {
  if (nextText === prevText) return prevBlocks;
  if (nextText.length === 0) return [];
  if (
    prevBlocks.length < 2 ||
    prevText.length === 0 ||
    prevText.includes("\r") ||
    nextText.includes("\r") ||
    !nextText.startsWith(prevText)
  ) {
    return splitStreamingMarkdownBlocks(nextText);
  }

  // Re-parse from the last existing block so unfinished fences, tables, lists,
  // or blockquotes absorb appended lines. Step back one more block if the
  // preceding block contains `|` without an intervening blank line (the new
  // suffix could complete a Markdown table separator row directly beneath it).
  let keepCount = prevBlocks.length - 1;
  while (keepCount > 0) {
    const tailAnchor = prevBlocks[keepCount]!;
    const prevBlock = prevBlocks[keepCount - 1]!;
    if (tailAnchor.startOffset <= prevBlock.endOffset || nextText[tailAnchor.startOffset - 1] !== "\n") {
      return splitStreamingMarkdownBlocks(nextText);
    }
    const blankBetween = hasBlankLineBetween(prevText, prevBlock.endOffset, tailAnchor.startOffset);
    if (!blankBetween && prevBlock.text.includes("|")) {
      keepCount -= 1;
      continue;
    }
    const tailBlocks = splitMarkdownBlocksFrom(
      nextText.slice(tailAnchor.startOffset),
      tailAnchor.startOffset,
      true,
      blankBetween,
    );
    if (tailBlocks.length === 0) return prevBlocks.slice(0, keepCount);
    const merged = prevBlocks.slice(0, keepCount);
    for (let i = 0; i < tailBlocks.length; i += 1) merged.push(tailBlocks[i]!);
    return merged;
  }

  return splitStreamingMarkdownBlocks(nextText);
}

/** O(log N) prefix selector returning all blocks reached by `cursorUtf16` with zero re-parsing. */
export function selectVisibleWaveBlocks(
  fullBlocks: readonly StreamingMarkdownBlock[],
  cursorUtf16: number,
  targetUtf16: number,
): readonly StreamingMarkdownBlock[] {
  if (fullBlocks.length === 0 || targetUtf16 <= 0) return [];
  if (!Number.isFinite(cursorUtf16) || cursorUtf16 >= targetUtf16) return fullBlocks;
  const reached = Math.ceil(cursorUtf16);
  if (reached <= 0) return [];

  let lo = 0;
  let hi = fullBlocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const block = fullBlocks[mid]!;
    const trigger = block.ink !== null ? block.ink.bodyStart : block.startOffset;
    if (trigger < reached) lo = mid + 1;
    else hi = mid;
  }
  return lo >= fullBlocks.length ? fullBlocks : lo === 0 ? [] : fullBlocks.slice(0, lo);
}
