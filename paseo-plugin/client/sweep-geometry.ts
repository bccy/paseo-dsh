/**
 * The geometry of DSH's row shimmer, as plain numbers.
 *
 * DSH's effect is one masked window sliding across a stationary copy of the
 * text: `.sweep` translates while `.highlight` counter-translates, so the
 * glyphs never move and only the mask does. Its mask is a 105° gradient —
 * transparent, opaque from 40% to 60%, transparent again.
 *
 * React Native has no mask and no gradient, so the mask is rebuilt as `count`
 * equal slices with a constant alpha each: the gradient's profile sampled at
 * the middle of every slice. Everything here is pure so the staircase, the
 * timing and the counter-translation can be asserted without a device.
 *
 * @module dsh-paseo/client/sweep-geometry
 */

/** Full-row transit duration (`3.6s` for one beam to cross the full row width; `1.8s` per seamless beam step). */
export const SWEEP_CYCLE_MS = 3600;
/** Brief initial delay (`0.12s`), keeping active rows in step without hiding short runs. */
export const SWEEP_DELAY_MS = 120;
/** Number of evenly spaced beams visible across the row at any instant (continuous flow, zero long dark gaps). */
export const SWEEP_BEAMS = 2;
/** Seamless continuous conveyor: travels 100% of the cycle with zero pause seam. */
export const SWEEP_TRAVEL_FRACTION = 1;
/** Balanced peak shimmer highlight opacity on dark surfaces. */
export const SWEEP_PEAK_OPACITY_DARK = 0.82;
/** Balanced peak shimmer highlight opacity on light surfaces. */
export const SWEEP_PEAK_OPACITY_LIGHT = 0.68;
/** Gentle base-text dim while active for clean yet understated contrast. */
export const SWEEP_ACTIVE_BASE_OPACITY = 0.78;
/**
 * Single-texture translucent veil opacity applied at dark troughs on native:
 * tints bright `foreground` text softly down to match `foregroundMuted` while
 * staying 100% invisible over the matching `surface0` background.
 */
export const SWEEP_VEIL_DIM_DARK = 0.48;
export const SWEEP_VEIL_DIM_LIGHT = 0.45;
/** Number of identical seamless periods baked into `SWEEP_MASK_PNG_URI` (`SWEEP_BEAMS + 1 = 3`). */
export const SWEEP_MASK_PERIODS = SWEEP_BEAMS + 1;
/**
 * Minimum physical beam period (pt/px) so short labels (e.g. 4-character tool
 * titles) keep the same gentle beam width and glide speed as full-width rows
 * instead of compressing multiple beams into narrow zebra stripes.
 */
export const SWEEP_MIN_PERIOD_PX = 160;

export interface SweepVeilGeometry {
  readonly periodPx: number;
  readonly veilWidth: number;
  readonly veilLeft: number;
}

/**
 * Computes the physical veil track geometry for a row of `rowWidth` points.
 * - Full-width rows (`rowWidth >= SWEEP_BEAMS * SWEEP_MIN_PERIOD_PX`, >=320pt)
 *   keep exact `SWEEP_BEAMS` visible beams (`periodPx = rowWidth / 2`).
 * - Short rows clamp `periodPx` to `SWEEP_MIN_PERIOD_PX` so beams never squash
 *   together; `veilWidth = 3 * periodPx` guarantees full `[0, rowWidth]`
 *   coverage across the entire `[0, periodPx]` translation cycle.
 */
export function resolveSweepVeilGeometry(rowWidth: number): SweepVeilGeometry {
  if (!Number.isFinite(rowWidth) || rowWidth <= 0) {
    return { periodPx: 0, veilWidth: 0, veilLeft: 0 };
  }
  const periodPx = Math.max(SWEEP_MIN_PERIOD_PX, rowWidth / SWEEP_BEAMS);
  return {
    periodPx,
    veilWidth: SWEEP_MASK_PERIODS * periodPx,
    veilLeft: -periodPx,
  };
}
/**
 * Pre-rendered `384x1` RGBA PNG containing 3 identical seamless 256-level
 * raised-cosine alpha periods (`128px` each, RGB=#FFFFFF for `tintColor={surface0}`).
 * At each beam peak (`u = 0.5`), alpha = 0 (full foreground highlight); at each
 * trough (`u = 0, 1`), alpha = 255 (dimmed gently by `SWEEP_VEIL_DIM_*`).
 * Shifting by exactly 1 period (`rowWidth / SWEEP_BEAMS`) wraps pixel-for-pixel
 * seamlessly on CoreAnimation with 0 text clones and 0 slice banding.
 */
export const SWEEP_MASK_PNG_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAYAAAAABCAYAAADXXHl2AAAA9klEQVR42u3RIUyCURiFYZA5Njc2A8FCsJAsJhPJRLOZbDQbzUazkWw0E8lEMpEsFAvBYnAjuLE5Nsdkoo9/OG4Gg13u9pW7e893znlLfj+fmQ+s8Y4V3rDEKxZ4wRzPmOEJj3jAFPeY4A5j3GKEGwxxjQGu0MclesWuC3Rxjg7OcFronaCNY7RwhEMcoIl9NLBXaNaxixp2Cu0qtlHBFsrFrtKPKee+knfV/KtFpx7dRvY0s/cwPlrx1Y7P0/juJEc3uXrJ2U/uQXoYppdRehqnt0l6nKbXx/Q8S+/zcFiEyzKcVuG2Dsdvpn85G/4b/hv+/4D/F0InUL2ZWsXcAAAAAElFTkSuQmCC";

/** Slices per beam period (7 per beam = 5 feathered visible steps; dark troughs skipped). */
export const SWEEP_SLICES_PER_BEAM = 7;
/** Total slice count across the visible row width (`1 * 7 = 7`). */
export const SWEEP_BANDS = SWEEP_BEAMS * SWEEP_SLICES_PER_BEAM;

/**
 * Single repeating beam period profile on `u` in `[0, 1)` using a raised-cosine
 * bell curve `(0.5 - 0.5 * cos(2πu))^1.6`:
 * - Zero slope at both dark troughs (`u = 0, 1`) and bright peak (`u = 0.5`)
 * - Produces a continuous, feather-soft gradient with zero hard borders.
 */
export function beamPeriodProfile(u: number): number {
  const local = ((u % 1) + 1) % 1;
  const wave = 0.5 - 0.5 * Math.cos(2 * Math.PI * local);
  return Math.pow(Math.max(0, Math.min(1, wave)), 1.6);
}

/**
 * Seamless periodic mask profile sampled across the row `t` in `0..1`.
 * Every beam has identical width and identical spacing — even across loop wrap.
 */
export function sweepProfile(t: number): number {
  if (t < 0 || t > 1) return 0;
  return beamPeriodProfile(t * SWEEP_BEAMS);
}

/** The alpha of slice `index` of `count`, sampled at the slice's middle. */
export function bandAlpha(index: number, count: number = SWEEP_BANDS): number {
  return sweepProfile((index + 0.5) / count);
}

/** The left edge of slice `index`, as a fraction of the window. */
export function bandLeft(index: number, count: number = SWEEP_BANDS): number {
  return index / count;
}

/** The width of one slice, as a fraction of the window. */
export function bandWidth(count: number = SWEEP_BANDS): number {
  return 1 / count;
}

/**
 * Duration (ms) for one seamless period shift (`1 / SWEEP_BEAMS` of the row width).
 * Shifting by one exact period loops pixel-for-pixel seamlessly with zero pause.
 */
export const SWEEP_PERIOD_MS = SWEEP_CYCLE_MS / SWEEP_BEAMS;

/**
 * Seamless linear offset within one beam period (`[0, 1 / SWEEP_BEAMS)`) at `elapsedMs`.
 */
export function sweepOffset(elapsedMs: number, cycleMs: number = SWEEP_CYCLE_MS): number {
  const periodMs = cycleMs / SWEEP_BEAMS;
  const phase = (((elapsedMs % periodMs) + periodMs) % periodMs) / periodMs;
  return phase / SWEEP_BEAMS;
}

/**
 * Concentric nested highlight layers per beam (zero adjacent slice seams on iOS Retina).
 * Combined with `(SWEEP_BEAMS + 1) = 2` conveyor periods, this renders `2 × 3 = 6`
 * lightweight soft-glow slices instead of `4 × 6 = 24` full text clones (75% fewer
 * UIKit clipping subtrees) while preserving a smooth feathered highlight.
 */
export const SWEEP_CONCENTRIC_LAYERS = 3;

export interface ConcentricBeamLayer {
  /** Left inset within a single `[0, 1]` beam period. */
  readonly leftInPeriod: number;
  /** Width fraction within a single `[0, 1]` beam period. */
  readonly widthInPeriod: number;
  /** Individual layer opacity solved via Porter-Duff so nested layers compose smoothly. */
  readonly alpha: number;
  /** Target cumulative composited opacity inside this layer. */
  readonly cumulativeAlpha: number;
}

/**
 * Build nested concentric highlight layers for one beam period `[0, 1]`.
 *
 * Unlike side-by-side tiled slices (which create 1px sub-pixel seams and sharp
 * vertical steps on iOS `@3x` screens), concentric nested layers NEVER meet
 * edge-to-edge and build brightness smoothly in balanced steps up to `peakOpacity`.
 */
export function concentricBeamLayers(
  peakOpacity: number,
  layerCount: number = SWEEP_CONCENTRIC_LAYERS,
): ConcentricBeamLayer[] {
  const clampedPeak = Math.max(0, Math.min(0.99, peakOpacity));
  if (clampedPeak <= 0 || layerCount <= 0) return [];
  const layers: ConcentricBeamLayer[] = [];
  let prevCumulative = 0;
  // Widths shrink smoothly from 76% (outer mist, leaving a clean dark trough) to 18% (velvet core).
  const outerW = 0.76;
  const innerW = 0.18;
  for (let i = 0; i < layerCount; i += 1) {
    const frac = layerCount === 1 ? 1 : i / (layerCount - 1);
    const widthInPeriod = outerW - (outerW - innerW) * frac;
    const leftInPeriod = (1 - widthInPeriod) / 2;
    // Sample our smooth raised-cosine bell along each ring's shoulder
    // (or exact peak at the innermost core) so cumulative opacity rises evenly.
    const u = i === layerCount - 1 ? 0.5 : 0.5 - (widthInPeriod / 2) * 0.65;
    const profile = i === layerCount - 1 ? 1 : beamPeriodProfile(u);
    const targetCumulative = Math.max(prevCumulative, Math.min(clampedPeak, profile * clampedPeak));
    const denom = Math.max(1e-6, 1 - prevCumulative);
    const layerAlpha = Math.max(0, Math.min(1, (targetCumulative - prevCumulative) / denom));
    layers.push({
      leftInPeriod,
      widthInPeriod,
      alpha: Number(layerAlpha.toFixed(4)),
      cumulativeAlpha: Number(targetCumulative.toFixed(4)),
    });
    prevCumulative = targetCumulative;
  }
  return layers;
}

/** `steps(96, end)`: smooth stepping finer than the feathered staircase. */
export const SWEEP_STEPS = 96;

/** Quantize a 0..1 progress the way `steps(96, end)` does. */
export function quantize(progress: number, steps: number = SWEEP_STEPS): number {
  const clamped = Math.max(0, Math.min(1, progress));
  return Math.round(clamped * steps) / steps;
}
