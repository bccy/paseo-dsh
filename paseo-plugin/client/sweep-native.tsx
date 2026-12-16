/**
 * DSH's row shimmer on React Native.
 *
 * DSH does this in CSS with a masked copy of the text: `.sweep` translates one
 * way while `.highlight` counter-translates, so the glyphs never move and only
 * the mask does. React Native has neither `mask-image` nor a gradient, so the
 * mask is rebuilt from `SWEEP_BANDS` equal slices with a constant alpha each,
 * sampled from DSH's own profile (`sweep-geometry`).
 *
 * The counter-translation is what keeps the copy legible: every band is a
 * clipping window that slides, and the copy inside it slides back by exactly the
 * same amount, so the text stays put while the window passes over it. One
 * native-driver phase drives both, and that phase is shared across every active
 * row (including thinking holds), so N running rows still run one native loop
 * instead of N. Nothing re-renders while the sweep runs.
 *
 * @module dsh-paseo/client/sweep-native
 */
import { type ReactNode, useMemo, useState } from "react";
import { Animated, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useAppActive } from "./app-active";
import { useNativeClock } from "./shared-native-clock";
import {
  SWEEP_ACTIVE_BASE_OPACITY,
  SWEEP_BEAMS,
  SWEEP_DELAY_MS,
  SWEEP_PEAK_OPACITY_DARK,
  SWEEP_PERIOD_MS,
  concentricBeamLayers,
} from "./sweep-geometry";

interface SweepNativeProps {
  /**
   * Builds the row's text runs. `null` keeps the row's own colours for the real
   * copy; a colour string paints the decorative copy that the mask reveals.
   */
  children: (color: string | null) => ReactNode;
  active: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  highlightColor: string;
  /** Peak highlight opacity in `[0, 1]` so the native sweep stays subtle. */
  peakOpacity?: number;
}

interface Box {
  width: number;
  height: number;
}

interface ConveyorLayer {
  readonly key: string;
  readonly leftFraction: number;
  readonly widthFraction: number;
  readonly alpha: number;
}

/** The one phase clock every active sweep shares (see `shared-native-clock`). */
const SWEEP_CLOCK_KEY = "sweep";
const SWEEP_CLOCK_PROFILE = { periodMs: SWEEP_PERIOD_MS, startDelayMs: SWEEP_DELAY_MS } as const;

function buildConveyorLayers(peakOpacity: number): ConveyorLayer[] {
  const ringLayers = concentricBeamLayers(peakOpacity);
  const out: ConveyorLayer[] = [];
  const periodFraction = 1 / SWEEP_BEAMS;
  // `(SWEEP_BEAMS + 1)` repeating periods (indices -1..SWEEP_BEAMS-1, i.e. 2
  // periods × 3 concentric rings = 6 slices across [-1, 1]) so shifting right
  // by exactly one period wraps pixel-for-pixel seamlessly with 75% fewer UIKit subtrees.
  for (let beam = -1; beam < SWEEP_BEAMS; beam += 1) {
    for (let ringIdx = 0; ringIdx < ringLayers.length; ringIdx += 1) {
      const ring = ringLayers[ringIdx]!;
      if (ring.alpha <= 0.005) continue;
      out.push({
        key: `${beam}:${ringIdx}`,
        leftFraction: beam * periodFraction + ring.leftInPeriod * periodFraction,
        widthFraction: ring.widthInPeriod * periodFraction,
        alpha: ring.alpha,
      });
    }
  }
  return out;
}

export function SweepNative({
  children,
  active,
  contentStyle,
  highlightColor,
  peakOpacity = SWEEP_PEAK_OPACITY_DARK,
}: SweepNativeProps) {
  const [box, setBox] = useState<Box | null>(null);
  const appActive = useAppActive(active);
  const effectiveActive = active && appActive;
  const conveyorLayers = useMemo(() => buildConveyorLayers(peakOpacity), [peakOpacity]);

  const width = box?.width ?? 0;
  const height = box?.height ?? 0;
  const periodPx = width / SWEEP_BEAMS;
  // The clock only runs while the overlay is actually on screen: an unmeasured
  // row (no overlay yet), a backgrounded app or the last inactive row releases
  // it, and the phase is kept so a row that joins later lands in step.
  const phase = useNativeClock(effectiveActive && periodPx > 0, SWEEP_CLOCK_KEY, SWEEP_CLOCK_PROFILE);
  const { sweepX, counterX } = useMemo(
    () =>
      phase === null
        ? { sweepX: null, counterX: null }
        : {
            sweepX: phase.interpolate({ inputRange: [0, 1], outputRange: [0, periodPx] }),
            counterX: phase.interpolate({ inputRange: [0, 1], outputRange: [0, -periodPx] }),
          },
    [phase, periodPx],
  );

  const showOverlay = effectiveActive && box !== null && width > 0 && sweepX !== null;
  // Cache all conveyor slice style descriptors per `(width, height, peakOpacity, phase)`
  // so parent re-renders never allocate fresh style/transform objects for the 6-slice sweep.
  const styledLayers = useMemo(() => {
    if (!showOverlay || sweepX === null || counterX === null) return null;
    const sweepTransform = [{ translateX: sweepX }];
    const counterTransform = [{ translateX: counterX }];
    return conveyorLayers.map((layer) => {
      const layerLeft = layer.leftFraction * width;
      return {
        key: layer.key,
        outerStyle: {
          position: "absolute" as const,
          top: 0,
          bottom: 0,
          left: layerLeft,
          width: layer.widthFraction * width,
          overflow: "hidden" as const,
          transform: sweepTransform,
        },
        innerStyle: {
          position: "absolute" as const,
          top: 0,
          left: -layerLeft,
          width,
          height,
          opacity: layer.alpha,
          transform: counterTransform,
        },
      };
    });
  }, [showOverlay, conveyorLayers, width, height, sweepX, counterX]);
  const highlightBoxStyle = useMemo(() => [contentStyle, { width, height }], [contentStyle, width, height]);
  // Build the highlight subtree once per render and share it across all
  // conveyor slices instead of invoking `children(highlightColor)` per slice.
  const highlightContent = showOverlay ? children(highlightColor) : null;

  return (
    <View
      style={contentStyle}
      onLayout={(event) => {
        const { width: w, height: h } = event.nativeEvent.layout;
        setBox((previous) =>
          previous !== null && previous.width === w && previous.height === h
            ? previous
            : { width: w, height: h },
        );
      }}
    >
      <View style={[contentStyle, active ? { opacity: SWEEP_ACTIVE_BASE_OPACITY } : null]}>
        {children(null)}
      </View>
      {styledLayers !== null ? (
        // `overflow: "hidden"` clips the entering beam in [-periodPx, 0] and exiting beam past width.
        <View style={[StyleSheet.absoluteFill, { overflow: "hidden" }]} pointerEvents="none" aria-hidden>
          {styledLayers.map((layer) => (
            <Animated.View key={layer.key} style={layer.outerStyle}>
              <Animated.View style={layer.innerStyle}>
                <View style={highlightBoxStyle}>{highlightContent}</View>
              </Animated.View>
            </Animated.View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
