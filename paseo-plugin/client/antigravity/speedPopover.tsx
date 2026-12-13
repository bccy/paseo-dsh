import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView as RNScrollView,
  Text,
  View,
  type PressableStateCallbackType,
} from "react-native";
import type { AgentSpeedBrief, AgentTelemetry } from "../../shared/antigravity/contracts";
import { isAppActiveNow, subscribeAppActive } from "../app-active";
import { popoverRootBox, rowActiveFill, rowBox } from "../jobs-popover-layout";
import { PopoverHairline } from "../popover-ui";
import { integer, percent, tokens, usd } from "./format";
import { errorMessage, useAntigravityTranslation } from "./messages";
import {
  SpeedDualChart,
  classifyCacheStatus,
  formatDurationCompact,
  formatLatencySeconds,
  speedVsAverage,
} from "./speedChart";
import { font, radius, space, tabular, tint, toneColor, type Colors } from "./theme";
import { Badge } from "./ui";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

const MAX_TELEMETRY_CACHE = 40;
const telemetryCache = new Map<string, AgentTelemetry>();

export function readCachedTelemetry(agentId: string): AgentTelemetry | null {
  return telemetryCache.get(agentId) ?? null;
}

export function writeCachedTelemetry(agentId: string, data: AgentTelemetry): void {
  if (telemetryCache.has(agentId)) telemetryCache.delete(agentId);
  telemetryCache.set(agentId, data);
  if (telemetryCache.size > MAX_TELEMETRY_CACHE) {
    const oldest = telemetryCache.keys().next().value;
    if (oldest !== undefined) telemetryCache.delete(oldest);
  }
}

export interface SpeedPopoverOptions {
  readonly agentId: string;
  readonly readBrief?: () => AgentSpeedBrief | null;
  readonly fetchTelemetry: () => Promise<AgentTelemetry | null>;
  readonly onOpenBill?: (conversationId: string) => void;
}

export interface SpeedExternalState {
  readonly telemetry: AgentTelemetry | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly now: number;
}

function SpeedSkeleton({ colors }: { colors: Colors }) {
  const block = tint(colors.foreground, 0.06);
  const soft = tint(colors.foreground, 0.035);
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ width: 96, height: 24, borderRadius: 6, backgroundColor: block }} />
        <View style={{ width: 64, height: 20, borderRadius: 999, backgroundColor: soft }} />
      </View>
      <View
        style={{
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: radius.md,
          padding: 10,
          backgroundColor: tint(colors.foreground, 0.02),
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
          <View style={{ width: 88, height: 12, borderRadius: 4, backgroundColor: block }} />
          <View style={{ width: 68, height: 12, borderRadius: 4, backgroundColor: soft }} />
        </View>
        <View style={{ height: 92, borderRadius: 6, backgroundColor: soft }} />
        <View style={{ flexDirection: "row", gap: 12 }}>
          <View style={{ width: 54, height: 10, borderRadius: 4, backgroundColor: soft }} />
          <View style={{ width: 54, height: 10, borderRadius: 4, backgroundColor: soft }} />
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 6 }}>
        {[0, 1, 2].map((idx) => (
          <View
            key={idx}
            style={{
              flex: 1,
              height: 48,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: tint(colors.foreground, 0.02),
              padding: 8,
              justifyContent: "space-between",
            }}
          >
            <View style={{ width: 40, height: 10, borderRadius: 3, backgroundColor: soft }} />
            <View style={{ width: 52, height: 14, borderRadius: 4, backgroundColor: block }} />
          </View>
        ))}
      </View>
      <View style={{ gap: 6 }}>
        <View style={{ height: 13, borderRadius: 4, backgroundColor: soft }} />
        <View style={{ height: 13, borderRadius: 4, backgroundColor: soft }} />
      </View>
    </View>
  );
}

function StatTile({
  colors,
  label,
  value,
  unit,
}: {
  colors: Colors;
  label: string;
  value: string;
  unit?: string;
}) {
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: radius.md,
        paddingHorizontal: 8,
        paddingVertical: 7,
        backgroundColor: tint(colors.foreground, 0.02),
        gap: 2,
      }}
    >
      <Text numberOfLines={1} style={{ fontSize: 10.5, lineHeight: 14, color: colors.foregroundMuted }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 3 }}>
        <Text
          numberOfLines={1}
          style={{ fontSize: 15, lineHeight: 19, fontWeight: "600", ...tabular, color: colors.foreground }}
        >
          {value}
        </Text>
        {unit ? (
          <Text numberOfLines={1} style={{ fontSize: 10.5, lineHeight: 14, color: colors.foregroundMuted }}>
            {unit}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function MetricLine({
  colors,
  label,
  value,
  sub,
}: {
  colors: Colors;
  label: string;
  value: string;
  sub?: string | null;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flex: 1, minWidth: 0 }}>
        {label}
      </Text>
      {sub ? (
        <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 14, ...tabular, color: colors.foregroundMuted, opacity: 0.72 }}>
          {sub}
        </Text>
      ) : null}
      <Text numberOfLines={1} style={{ ...font.caption, ...tabular, fontWeight: "500", color: colors.foreground }}>
        {value}
      </Text>
    </View>
  );
}

export function SpeedPanel({
  theme,
  layout,
  close,
  agentId,
  readBrief,
  fetchTelemetry,
  onOpenBill,
  embedded = false,
  fixedHeight,
  externalState,
}: Pick<PluginButtonContentProps, "theme" | "layout" | "close"> &
  SpeedPopoverOptions & {
    readonly embedded?: boolean;
    readonly fixedHeight?: number;
    readonly externalState?: SpeedExternalState;
  }) {
  const { colors } = theme;
  const compact = layout.compact;
  const { t, locale } = useAntigravityTranslation();
  const isZh = locale.toLowerCase().startsWith("zh");
  const [internalTelemetry, setInternalTelemetry] = useState<AgentTelemetry | null>(() =>
    readCachedTelemetry(agentId),
  );
  const [internalLoading, setInternalLoading] = useState(() => !readCachedTelemetry(agentId));
  const [internalError, setInternalError] = useState<string | null>(() => null);
  const [internalNow, setInternalNow] = useState(Date.now);

  useEffect(() => {
    if (externalState) return;
    let alive = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const load = async (initial = false) => {
      if (!alive) return;
      if (initial && !readCachedTelemetry(agentId)) setInternalLoading(true);
      try {
        const data = await fetchTelemetry();
        if (!alive) return;
        if (data) writeCachedTelemetry(agentId, data);
        setInternalTelemetry(data);
        setInternalError(null);
        setInternalNow(Date.now());
      } catch (err) {
        if (!alive) return;
        setInternalError(errorMessage(err));
      } finally {
        if (alive && initial) setInternalLoading(false);
      }
    };

    const startTimer = () => {
      if (timer !== null) return;
      timer = setInterval(() => {
        setInternalNow(Date.now());
        void load(false);
      }, 5_000);
    };
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    void load(true);
    if (isAppActiveNow()) startTimer();
    const unsub = subscribeAppActive((active) => {
      if (!alive) return;
      if (active) {
        void load(false);
        startTimer();
      } else {
        stopTimer();
      }
    });

    return () => {
      alive = false;
      stopTimer();
      unsub();
    };
  }, [agentId, externalState, fetchTelemetry]);

  const telemetry = externalState ? externalState.telemetry : internalTelemetry;
  const loading = externalState ? externalState.loading : internalLoading;
  const error = externalState ? externalState.error : internalError;
  const now = externalState ? externalState.now : internalNow;

  const brief = readBrief?.() ?? null;
  const latestSample = telemetry?.recent[telemetry.recent.length - 1] ?? null;
  const heroTps = latestSample ? latestSample.tps : (brief?.tps ?? null);
  const lastCacheHit = latestSample ? latestSample.cacheHit : (brief?.cacheHit ?? null);
  const lastEndAt = latestSample
    ? latestSample.at + (latestSample.firstTokenSeconds + latestSample.generationSeconds) * 1000
    : (brief?.endAt ?? null);
  const delta = speedVsAverage(heroTps, telemetry?.averages.tps ?? null);
  const cacheStatus = lastEndAt !== null ? classifyCacheStatus(lastEndAt, now) : null;
  const conversationId = telemetry?.conversationId ?? brief?.conversationId ?? null;
  const hasAnyData = Boolean(
    heroTps !== null ||
      (telemetry && (telemetry.session.requests > 0 || telemetry.recent.length > 0)),
  );

  const hasFixedHeight = Boolean(embedded && fixedHeight && fixedHeight > 0);
  const root = hasFixedHeight
    ? { height: fixedHeight, overflow: "hidden" as const }
    : embedded
      ? undefined
      : { ...popoverRootBox(), paddingBottom: 6 };

  const chartSummary =
    lastCacheHit !== null
      ? t("speed.latestCache", { pct: percent(lastCacheHit, locale) })
      : telemetry?.averages.cacheHit != null
        ? t("speed.avgCache", { pct: percent(telemetry.averages.cacheHit, locale) })
        : null;

  const bodyContent = (
    <>
      {loading && !telemetry ? (
        <SpeedSkeleton colors={colors} />
      ) : error && !telemetry && heroTps === null ? (
        <Text style={{ ...font.caption, color: colors.statusDanger, paddingVertical: 8 }}>{error}</Text>
      ) : !hasAnyData ? (
        <View style={{ alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 28, paddingHorizontal: 8 }}>
          <Icon name="Gauge" size={18} color={colors.foregroundMuted} />
          <Text style={{ ...font.caption, color: colors.foregroundMuted, textAlign: "center" }}>
            {isZh
              ? "完成首次回复后将显示本会话的生成速度与缓存统计。"
              : "Speed & cache stats appear after the first reply."}
          </Text>
        </View>
      ) : (
        <>
          {/* Hero: latest speed + delta + prompt cache warmth */}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexShrink: 1 }}>
              <Text
                numberOfLines={1}
                style={{ fontSize: 22, lineHeight: 26, fontWeight: "700", ...tabular, color: colors.foreground }}
              >
                {heroTps !== null ? Math.round(heroTps).toString() : "—"}
              </Text>
              <Text style={{ ...font.caption, color: colors.foregroundMuted }}>tok/s</Text>
              {delta && delta.direction !== "even" ? (
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    lineHeight: 14,
                    ...tabular,
                    fontWeight: "600",
                    color: toneColor(colors, delta.tone),
                  }}
                >
                  {`${delta.direction === "above" ? "+" : "-"}${delta.pct}%`}
                </Text>
              ) : null}
            </View>
            {cacheStatus ? (
              <Badge
                colors={colors}
                label={t(`speed.cache.${cacheStatus.tier}`)}
                tone={cacheStatus.tone}
                dot
              />
            ) : null}
          </View>

          {telemetry ? (
            <>
              {/* Dual line chart: last 20 calls speed + cache hit rate */}
              {telemetry.recent.length > 0 ? (
                <SpeedDualChart
                  colors={colors}
                  samples={telemetry.recent}
                  title={t("speed.chartTitle", { count: telemetry.recent.length })}
                  summary={chartSummary}
                  speedLegend={t("speed.legendSpeed")}
                  cacheLegend={t("speed.legendCache")}
                />
              ) : null}

              {/* 3 key stat tiles */}
              <View style={{ flexDirection: "row", gap: 6 }}>
                <StatTile
                  colors={colors}
                  label={t("speed.avg")}
                  value={telemetry.averages.tps !== null ? Math.round(telemetry.averages.tps).toString() : "—"}
                  unit={telemetry.averages.tps !== null ? "tok/s" : undefined}
                />
                <StatTile
                  colors={colors}
                  label={t("speed.peak")}
                  value={telemetry.averages.peakTps !== null ? Math.round(telemetry.averages.peakTps).toString() : "—"}
                  unit={telemetry.averages.peakTps !== null ? "tok/s" : undefined}
                />
                <StatTile
                  colors={colors}
                  label={t("speed.ttft")}
                  value={
                    telemetry.averages.firstTokenSeconds !== null
                      ? formatLatencySeconds(telemetry.averages.firstTokenSeconds, locale)
                      : "—"
                  }
                />
              </View>

              {/* Session totals */}
              <View style={{ gap: 5 }}>
                <MetricLine
                  colors={colors}
                  label={t("speed.sessionCalls")}
                  value={integer(telemetry.session.requests, locale)}
                  sub={
                    telemetry.averages.cacheHit !== null
                      ? t("speed.avgCache", { pct: percent(telemetry.averages.cacheHit, locale) })
                      : null
                  }
                />
                <MetricLine
                  colors={colors}
                  label={t("speed.sessionTokens")}
                  value={tokens(telemetry.session.input + telemetry.session.cached + telemetry.session.output)}
                  sub={`${tokens(telemetry.session.input)} + ${tokens(telemetry.session.cached)} / ${tokens(telemetry.session.output)}`}
                />
                {telemetry.session.pricedRequests > 0 ? (
                  <MetricLine
                    colors={colors}
                    label={t("speed.sessionCost")}
                    value={usd(telemetry.session.cost, locale)}
                  />
                ) : null}
              </View>

              {/* Always-expanded detailed stats */}
              <View style={{ gap: 5 }}>
                <Text style={{ fontSize: 11, lineHeight: 14, fontWeight: "500", color: colors.foregroundMuted }}>
                  {t("speed.moreStats")}
                </Text>
                <View
                  style={{
                    gap: 6,
                    padding: 10,
                    borderRadius: radius.md,
                    backgroundColor: tint(colors.foreground, 0.03),
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <MetricLine
                    colors={colors}
                    label={t("speed.modelTime")}
                    value={formatDurationCompact(telemetry.time.modelSeconds, locale)}
                  />
                  {telemetry.time.toolSeconds !== null ? (
                    <MetricLine
                      colors={colors}
                      label={t("speed.toolTime")}
                      value={formatDurationCompact(telemetry.time.toolSeconds, locale)}
                      sub={t("speed.toolSteps", { count: telemetry.time.toolSteps })}
                    />
                  ) : null}
                  {telemetry.compactions.count > 0 ? (
                    <MetricLine
                      colors={colors}
                      label={t("speed.compactions")}
                      value={integer(telemetry.compactions.count, locale)}
                    />
                  ) : null}
                  {telemetry.subagents && telemetry.subagents.conversations > 0 ? (
                    <MetricLine
                      colors={colors}
                      label={t("speed.subagents")}
                      value={tokens(telemetry.subagents.tokens)}
                      sub={t("speed.subagentsMeta", {
                        count: telemetry.subagents.conversations,
                        requests: telemetry.subagents.requests,
                      })}
                    />
                  ) : null}
                  {telemetry.byModel.length > 0 ? (
                    <View style={{ gap: 4, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }}>
                      {telemetry.byModel.slice(0, 6).map((m) => (
                        <MetricLine
                          key={`${m.model ?? ""}:${m.label}`}
                          colors={colors}
                          label={m.label}
                          value={t("speed.callsShort", { count: m.requests })}
                          sub={tokens(m.tokens)}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>
              </View>
            </>
          ) : null}
        </>
      )}
    </>
  );

  return (
    <View style={root}>
      {hasFixedHeight && typeof RNScrollView !== "undefined" ? (
        <RNScrollView
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 10, gap: 10 }}
          directionalLockEnabled
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
        >
          {bodyContent}
        </RNScrollView>
      ) : (
        <View style={{ paddingHorizontal: 12, paddingTop: embedded ? 4 : 6, paddingBottom: 8, gap: 10 }}>
          {bodyContent}
        </View>
      )}

      {conversationId && onOpenBill ? (
        <>
          <PopoverHairline theme={theme} marginVertical={2} />
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              close();
              onOpenBill(conversationId);
            }}
            style={({ hovered = false, pressed }: HoverState) => {
              const fill = rowActiveFill(hovered, pressed);
              return [rowBox({ compact }), fill === undefined ? undefined : { backgroundColor: colors[fill] }];
            }}
          >
            <Icon name="ReceiptText" size={14} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ ...font.small, color: colors.foreground, flex: 1 }}>
              {t("speed.openBill")}
            </Text>
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

export function makeSpeedPopover(options: SpeedPopoverOptions): ComponentType<PluginButtonContentProps> {
  return function SpeedPopover({ theme, layout, close }: PluginButtonContentProps) {
    return <SpeedPanel theme={theme} layout={layout} close={close} {...options} />;
  };
}
