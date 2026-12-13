import { useState } from "react";
import { Text, View } from "react-native";
import type { CallSample } from "../../shared/antigravity/contracts";
import { safeLocale } from "./format";
import { font, radius, space, tabular, tint, type Colors } from "./theme";

export type CacheTier = "warm" | "cooling" | "stale";
export type CacheTone = "success" | "warning" | "neutral";

export interface CacheStatus {
  readonly tier: CacheTier;
  readonly tone: CacheTone;
  readonly ageSeconds: number;
}

export const CACHE_WARM_LIMIT_SECONDS = 180;
export const CACHE_COOLING_LIMIT_SECONDS = 300;

/**
 * Classifies estimated prompt cache freshness from `now - lastCallEndAt`:
 * - `< 180s`: warm (success)
 * - `< 300s`: cooling (warning)
 * - `>= 300s`: stale (neutral)
 */
export function classifyCacheStatus(endAt: number, now = Date.now()): CacheStatus {
  const ageSeconds = Math.max(0, (now - endAt) / 1000);
  if (ageSeconds < CACHE_WARM_LIMIT_SECONDS) {
    return { tier: "warm", tone: "success", ageSeconds };
  }
  if (ageSeconds < CACHE_COOLING_LIMIT_SECONDS) {
    return { tier: "cooling", tone: "warning", ageSeconds };
  }
  return { tier: "stale", tone: "neutral", ageSeconds };
}

export interface SpeedDelta {
  readonly direction: "above" | "below" | "even";
  readonly pct: number;
  readonly tone: "success" | "warning" | "neutral";
}

export function speedVsAverage(currentTps: number | null, avgTps: number | null): SpeedDelta | null {
  if (currentTps === null || avgTps === null || avgTps <= 0) return null;
  const diffRatio = (currentTps - avgTps) / avgTps;
  const pct = Math.round(Math.abs(diffRatio) * 100);
  if (pct === 0) return { direction: "even", pct: 0, tone: "neutral" };
  return diffRatio > 0
    ? { direction: "above", pct, tone: "success" }
    : { direction: "below", pct, tone: "warning" };
}

export function formatDurationCompact(totalSeconds: number, locale: string): string {
  const rounded = Math.max(0, Math.round(totalSeconds));
  const zh = safeLocale(locale).toLowerCase().startsWith("zh");
  if (rounded < 60) return zh ? `${rounded}秒` : `${rounded}s`;
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  if (minutes < 60) {
    if (seconds === 0) return zh ? `${minutes}分` : `${minutes}m`;
    return zh ? `${minutes}分${seconds}秒` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (remMinutes === 0) return zh ? `${hours}小时` : `${hours}h`;
  return zh ? `${hours}小时${remMinutes}分` : `${hours}h ${remMinutes}m`;
}

export function formatLatencySeconds(seconds: number, locale: string): string {
  const zh = safeLocale(locale).toLowerCase().startsWith("zh");
  const text = Math.max(0, seconds).toFixed(1);
  return zh ? `${text}秒` : `${text}s`;
}

export interface ChartPoint {
  readonly x: number;
  readonly y: number;
  readonly value: number;
}

export interface ChartSegment {
  readonly left: number;
  readonly top: number;
  readonly length: number;
  readonly angleDeg: number;
}

export interface DualChartLayout {
  readonly gridYs: readonly number[];
  readonly speedPoints: readonly ChartPoint[];
  readonly speedSegments: readonly ChartSegment[];
  readonly cachePoints: readonly ChartPoint[];
  readonly cacheSegments: readonly ChartSegment[];
}

function computeSegment(x1: number, y1: number, x2: number, y2: number, thickness = 2): ChartSegment {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  return {
    left: mx - length / 2,
    top: my - thickness / 2,
    length,
    angleDeg,
  };
}

function buildSegments(points: readonly ChartPoint[], thickness: number): ChartSegment[] {
  if (points.length <= 1) return [];
  const segments: ChartSegment[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    segments.push(computeSegment(a.x, a.y, b.x, b.y, thickness));
  }
  return segments;
}

export function computeSpeedBounds(values: readonly number[]): { min: number; max: number } {
  if (values.length === 0) return { min: 0, max: 100 };
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;
  const pad = span > 0 ? span * 0.15 : Math.max(10, rawMax * 0.2);
  return { min: Math.max(0, rawMin - pad), max: rawMax + pad };
}

export function buildDualChartLayout(
  samples: readonly CallSample[],
  width: number,
  height: number,
  options?: { xPad?: number; yPad?: number; speedThickness?: number; cacheThickness?: number },
): DualChartLayout {
  const xPad = options?.xPad ?? 6;
  const yPad = options?.yPad ?? 8;
  const speedThickness = options?.speedThickness ?? 2;
  const cacheThickness = options?.cacheThickness ?? 2;

  const yTop = yPad;
  const yBot = Math.max(yTop + 1, height - yPad);
  const usableHeight = yBot - yTop;
  const gridYs = [0.25, 0.5, 0.75].map((fraction) => yTop + usableHeight * fraction);

  if (width <= 0 || samples.length === 0) {
    return { gridYs, speedPoints: [], speedSegments: [], cachePoints: [], cacheSegments: [] };
  }

  const xLeft = Math.min(xPad, width / 2);
  const xRight = Math.max(xLeft, width - xPad);
  const n = samples.length;
  const xForIndex = (index: number) =>
    n === 1 ? width / 2 : xLeft + (index / (n - 1)) * (xRight - xLeft);

  const validTps = samples.map((s) => s.tps).filter((v): v is number => v !== null);
  const bounds = computeSpeedBounds(validTps);
  const speedSpan = Math.max(1e-6, bounds.max - bounds.min);

  const speedPoints: ChartPoint[] = [];
  const cachePoints: ChartPoint[] = [];

  for (let i = 0; i < n; i += 1) {
    const sample = samples[i]!;
    const x = xForIndex(i);
    if (sample.tps !== null) {
      const normalized = (sample.tps - bounds.min) / speedSpan;
      const y = yBot - Math.max(0, Math.min(1, normalized)) * usableHeight;
      speedPoints.push({ x, y, value: sample.tps });
    }
    if (sample.cacheHit !== null) {
      const clamped = Math.max(0, Math.min(1, sample.cacheHit));
      const y = yBot - clamped * usableHeight;
      cachePoints.push({ x, y, value: clamped });
    }
  }

  return {
    gridYs,
    speedPoints,
    speedSegments: buildSegments(speedPoints, speedThickness),
    cachePoints,
    cacheSegments: buildSegments(cachePoints, cacheThickness),
  };
}

const PLOT_HEIGHT = 82;

export function SpeedDualChart({
  colors,
  samples,
  title,
  summary,
  speedLegend,
  cacheLegend,
}: {
  colors: Colors;
  samples: readonly CallSample[];
  title: string;
  summary: string | null;
  speedLegend: string;
  cacheLegend: string;
}) {
  const [plotWidth, setPlotWidth] = useState(0);
  const layout = buildDualChartLayout(samples, plotWidth, PLOT_HEIGHT);
  const lastSpeed = layout.speedPoints[layout.speedPoints.length - 1] ?? null;
  const lastCache = layout.cachePoints[layout.cachePoints.length - 1] ?? null;

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: radius.lg,
        paddingHorizontal: 10,
        paddingTop: 9,
        paddingBottom: 8,
        backgroundColor: tint(colors.foreground, 0.025),
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted, flexShrink: 0 }}>{title}</Text>
        {summary ? (
          <Text
            numberOfLines={1}
            style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, flexShrink: 1, textAlign: "right" }}
          >
            {summary}
          </Text>
        ) : null}
      </View>

      <View
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.width);
          if (next > 0 && next !== plotWidth) setPlotWidth(next);
        }}
        style={{ height: PLOT_HEIGHT, position: "relative", overflow: "hidden" }}
      >
        {layout.gridYs.map((y, index) => (
          <View
            key={index}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: y,
              height: 1,
              backgroundColor: tint(colors.foreground, 0.08),
            }}
          />
        ))}

        {layout.cacheSegments.map((seg, index) => (
          <View
            key={`c-${index}`}
            style={{
              position: "absolute",
              left: seg.left,
              top: seg.top,
              width: seg.length,
              height: 2,
              borderRadius: 1,
              backgroundColor: colors.foregroundMuted,
              opacity: 0.75,
              transform: [{ rotate: `${seg.angleDeg}deg` }],
            }}
          />
        ))}

        {layout.speedSegments.map((seg, index) => (
          <View
            key={`s-${index}`}
            style={{
              position: "absolute",
              left: seg.left,
              top: seg.top,
              width: seg.length,
              height: 2,
              borderRadius: 1,
              backgroundColor: colors.accent,
              transform: [{ rotate: `${seg.angleDeg}deg` }],
            }}
          />
        ))}

        {lastCache ? (
          <View
            style={{
              position: "absolute",
              left: lastCache.x - 3,
              top: lastCache.y - 3,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: colors.surface0,
              borderWidth: 1.5,
              borderColor: colors.foregroundMuted,
            }}
          />
        ) : null}

        {lastSpeed ? (
          <>
            <View
              style={{
                position: "absolute",
                left: lastSpeed.x - 6,
                top: lastSpeed.y - 6,
                width: 12,
                height: 12,
                borderRadius: 6,
                backgroundColor: tint(colors.accent, 0.2),
              }}
            />
            <View
              style={{
                position: "absolute",
                left: lastSpeed.x - 3.5,
                top: lastSpeed.y - 3.5,
                width: 7,
                height: 7,
                borderRadius: 3.5,
                backgroundColor: colors.accent,
              }}
            />
          </>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 12, height: 3, borderRadius: 1.5, backgroundColor: colors.accent }} />
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{speedLegend}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 12, height: 3, borderRadius: 1.5, backgroundColor: colors.foregroundMuted }} />
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{cacheLegend}</Text>
        </View>
      </View>
    </View>
  );
}
