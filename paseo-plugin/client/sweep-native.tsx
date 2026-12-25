/**
 * DSH's row shimmer on React Native using a single continuous 256-level
 * raised-cosine translucent PNG veil (ZERO text cloning, ZERO slice seams).
 *
 * Instead of cloning the text subtree 6–24 times behind clipped slices, active
 * rows render the real text ONCE in `highlightColor` (`foreground`) and slide
 * ONE `surface0`-tinted seamless 3-period PNG veil across it via CoreAnimation
 * (`useNativeDriver: true`). Over the `surface0` background the veil is 100%
 * invisible; over glyphs its 256-level cosine alpha smoothly reveals bright
 * peaks (`alpha = 0`) and dims troughs (`dimOpacity`) back to `foregroundMuted`.
 *
 * @module dsh-paseo/client/sweep-native
 */
import { type ReactNode, useMemo, useState } from "react";
import { Animated, Image, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useAppActive } from "./app-active";
import { useNativeClock } from "./shared-native-clock";
import {
  SWEEP_DELAY_MS,
  SWEEP_MASK_PNG_URI,
  SWEEP_PEAK_OPACITY_DARK,
  SWEEP_PERIOD_MS,
  SWEEP_VEIL_DIM_DARK,
  resolveSweepVeilGeometry,
} from "./sweep-geometry";

interface SweepNativeProps {
  /**
   * Builds the row's text runs. `null` keeps the row's own muted colours;
   * a colour string paints the bright foreground runs revealed by the veil.
   * `isPrimary` is always `true` here (single copy, never cloned).
   */
  children: (color: string | null, isPrimary?: boolean) => ReactNode;
  active: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  highlightColor: string;
  /** Row surface color (`theme.colors.surface0`) used to tint the seamless veil. */
  surfaceColor?: string;
  /** Veil opacity at dark troughs (`0..1`) matching `foregroundMuted` contrast. */
  dimOpacity?: number;
  /** Retained for backwards compatibility with callers passing peakOpacity. */
  peakOpacity?: number;
}

interface Box {
  width: number;
  height: number;
}

/** The one phase clock every active sweep shares (see `shared-native-clock`). */
const SWEEP_CLOCK_KEY = "sweep";
const SWEEP_CLOCK_PROFILE = { periodMs: SWEEP_PERIOD_MS, startDelayMs: SWEEP_DELAY_MS } as const;
const VEIL_SOURCE = { uri: SWEEP_MASK_PNG_URI } as const;
const FULL_SIZE_IMAGE_STYLE = { width: "100%" as const, height: "100%" as const };

export function SweepNative({
  children,
  active,
  contentStyle,
  highlightColor,
  surfaceColor,
  dimOpacity = SWEEP_VEIL_DIM_DARK,
  peakOpacity: _peakOpacity = SWEEP_PEAK_OPACITY_DARK,
}: SweepNativeProps) {
  const [box, setBox] = useState<Box | null>(null);
  const appActive = useAppActive(active);
  const effectiveActive = active && appActive;

  const width = box?.width ?? 0;
  const { periodPx, veilWidth, veilLeft } = resolveSweepVeilGeometry(width);
  const canRenderVeil =
    typeof Image !== "undefined" &&
    typeof surfaceColor === "string" &&
    surfaceColor.length > 0;

  // The clock only runs while the veil is actually on screen: an unmeasured
  // row, a backgrounded app or the last inactive row releases it immediately.
  const phase = useNativeClock(
    effectiveActive && canRenderVeil && periodPx > 0,
    SWEEP_CLOCK_KEY,
    SWEEP_CLOCK_PROFILE,
  );
  const sweepX = useMemo(
    () =>
      phase === null
        ? null
        : phase.interpolate({ inputRange: [0, 1], outputRange: [0, periodPx] }),
    [phase, periodPx],
  );

  const showVeil = effectiveActive && canRenderVeil && box !== null && width > 0 && sweepX !== null;
  const veilStyle = useMemo(
    () =>
      showVeil && sweepX !== null
        ? {
            position: "absolute" as const,
            top: 0,
            bottom: 0,
            left: veilLeft,
            width: veilWidth,
            opacity: dimOpacity,
            transform: [{ translateX: sweepX }],
          }
        : null,
    [showVeil, sweepX, veilLeft, veilWidth, dimOpacity],
  );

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
      <View style={contentStyle}>{children(showVeil ? highlightColor : null, true)}</View>
      {veilStyle !== null ? (
        <View style={[StyleSheet.absoluteFill, { overflow: "hidden" }]} pointerEvents="none" aria-hidden>
          <Animated.View style={veilStyle}>
            <Image
              source={VEIL_SOURCE}
              tintColor={surfaceColor}
              resizeMode="stretch"
              fadeDuration={0}
              style={FULL_SIZE_IMAGE_STYLE}
            />
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
}
