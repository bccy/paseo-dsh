import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { InlineMarkdown } from "../markdown";
import React, { useContext, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Text } from "../typography";
import { calendarLayout, calendarStats, dayLabel, readDays } from "../../../shared/genui/logic/calendarMath";
import { percentages, funnelStages, formatShare } from "../../../shared/genui/logic/chartMath";
import { numberLabel } from "../../../shared/genui/logic/plot";
import { Cartesian, Radar, Pie } from "./plots";
import { buildTree, defaultExpanded, timelineEntries, visibleRows } from "../../../shared/genui/logic/content-model";
import {
  addMonths,
  dayKey,
  initialMonth,
  localToday,
  monthAgenda,
  monthKey,
  monthWeeks,
  parseEvents,
  parseMonth,
} from "../../../shared/genui/logic/explain-logic";
import {
  asRecord,
  finiteNumber,
  formatNumber,
  isNode,
  isObject,
  list,
  optionalText,
  text,
  tone,
  type Props,
  type Tone,
} from "../../../shared/genui/logic/values";
import { ErrorLine, RenderNode } from "../node-renderer";
import { InTableContext, NodeKeyContext, propsKey, toneColor, usePersistedState, useUiRuntime } from "../runtime";
import { GENUI_INNER_RADIUS, GENUI_TABLE_DEFAULT_VIEW, canTableToggleToCards } from "../theme";
import { hasOwnNumber } from "../../../shared/genui/logic/reply";
import { COL_MIN, columnWeights, resolveTableLayout } from "../../../shared/genui/logic/table-widths";
import { useItemFeedback } from "./feedback";

export function Table({ props }: { props: Props }) {
  const { theme, compact, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const nodeKey = useContext(NodeKeyContext);
  const columns = list(props.columns).map((col) => {
    const rec = asRecord(col);
    return rec ? text(rec.label ?? rec.key) : text(col);
  });
  const rows = list(props.rows);
  const feedback = useItemFeedback(`table:${propsKey(props.rows)}`, { comments: props.comments === true, editable: false });
  const canToggleCards = canTableToggleToCards(compact, columns.length, rows.length);
  const tableScope = nodeKey !== "" ? nodeKey : propsKey(props.columns);
  const [savedView, setSavedView] = usePersistedState<"cards" | "table" | null>(
    `table-view:${tableScope}`,
    null,
    (v) => (v === "cards" || v === "table" ? v : null),
  );
  const viewMode: "cards" | "table" = canToggleCards ? (savedView ?? GENUI_TABLE_DEFAULT_VIEW) : "table";
  const weights = columnWeights(columns, rows);
  const [boxWidth, setBoxWidth] = useState(0);
  const [scrollX, setScrollX] = useState(0);
  const tableLayout = resolveTableLayout(columns, rows, boxWidth, { compact });
  const { tableWidth, overflow } = tableLayout;
  const widths = tableLayout.widths.length > 0 ? tableLayout.widths : null;
  const cellStyle = (i: number) =>
    widths
      ? { width: widths[i], paddingHorizontal: 10, paddingVertical: 8 }
      : {
          flexGrow: weights[i],
          flexShrink: 1,
          flexBasis: 0,
          minWidth: tableLayout.minWidths[i] ?? COL_MIN,
          paddingHorizontal: 10,
          paddingVertical: 8,
        };

  const renderCellContent = (cell: unknown, rIdx: number, cIdx: number, emphasis = false) =>
    isNode(cell) ? (
      <RenderNode node={cell} instanceKey={`${cell.key}:${rIdx}:${cIdx}`} />
    ) : Array.isArray(cell) ? (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        {cell.map((part, partIdx) =>
          isNode(part) ? (
            <RenderNode key={partIdx} node={part} instanceKey={`${part.key}:${rIdx}:${cIdx}:${partIdx}`} />
          ) : (
            <Text
              key={partIdx}
              selectable
              style={{
                color: theme.colors.foreground,
                fontSize: emphasis ? 13.5 : 12.5,
                lineHeight: emphasis ? 19 : 18,
                fontWeight: emphasis ? "600" : "400",
              }}
            >
              <InlineMarkdown text={text(part)} theme={theme} />
            </Text>
          ),
        )}
      </View>
    ) : (
      <Text
        selectable
        style={{
          color: theme.colors.foreground,
          fontSize: emphasis ? 13.5 : 12.5,
          lineHeight: emphasis ? 19 : 18,
          fontWeight: emphasis ? "600" : "400",
        }}
      >
        <InlineMarkdown text={text(cell)} theme={theme} />
      </Text>
    );

  const normalizedRows = rows.map((row) => {
    const rec = asRecord(row);
    return Array.isArray(row)
      ? row
      : rec
        ? columns.map((c) => rec[c] ?? null)
        : [row];
  });

  const viewToggle = canToggleCards ? (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", marginBottom: 6 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          borderRadius: 6,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          padding: 2,
          gap: 2,
        }}
      >
        {(
          [
            { key: "table", label: isZh ? "表格" : "Table" },
            { key: "cards", label: isZh ? "卡片" : "Cards" },
          ] as const
        ).map((opt) => {
          const active = viewMode === opt.key;
          return (
            <Pressable
              key={opt.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => {
                setSavedView(opt.key);
                if (opt.key === "table") setScrollX(0);
              }}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 4,
                backgroundColor: active ? theme.colors.surface1 : "transparent",
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  fontWeight: active ? "600" : "500",
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  ) : null;

  return (
    <InTableContext.Provider value={true}>
      <View style={{ width: "100%", minWidth: 0 }}>
        {viewToggle}
        {viewMode === "cards" ? (
          <View style={{ gap: 6 }}>
            {normalizedRows.map((cells, rIdx) => {
              const firstCell = cells[0];
              const first = isNode(firstCell) ? "" : text(firstCell);
              const controls = feedback.controls(rIdx, `row ${rIdx + 1}${first ? ` (${first})` : ""}`, {});
              const hasTitle =
                columns.length > 0 &&
                (isNode(firstCell) || Array.isArray(firstCell) || text(firstCell).trim() !== "");
              const restIndices = columns.map((_, idx) => idx).slice(1);
              return (
                <View
                  key={rIdx}
                  style={{
                    borderRadius: GENUI_INNER_RADIUS,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    gap: 6,
                  }}
                >
                  {hasTitle ? (
                    <View
                      style={
                        restIndices.length > 0
                          ? {
                              paddingBottom: 6,
                              borderBottomWidth: StyleSheet.hairlineWidth,
                              borderBottomColor: theme.colors.border,
                            }
                          : undefined
                      }
                    >
                      {renderCellContent(firstCell, rIdx, 0, true)}
                    </View>
                  ) : null}
                  {restIndices.length > 0 ? (
                    <View style={{ gap: 5 }}>
                      {restIndices.map((cIdx) => (
                        <View key={cIdx} style={{ gap: 2, minWidth: 0 }}>
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 11,
                              lineHeight: 15,
                              fontWeight: "500",
                            }}
                          >
                            {columns[cIdx]}
                          </Text>
                          <View style={{ minWidth: 0 }}>
                            {renderCellContent(cells[cIdx], rIdx, cIdx, false)}
                          </View>
                        </View>
                      ))}
                    </View>
                  ) : null}
                  {controls ? (
                    <View
                      style={{
                        paddingTop: 4,
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      {controls}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : (
          <View style={{ width: "100%", minWidth: 0 }}>
            <ScrollView
              key={overflow ? "table-overflow" : "table-fit"}
              horizontal
              nestedScrollEnabled
              style={{ width: "100%", minWidth: 0 }}
              showsHorizontalScrollIndicator={overflow || !compact}
              persistentScrollbar={Platform.OS === "android" && overflow}
              onLayout={(e) => setBoxWidth(e.nativeEvent.layout.width)}
              onScroll={(e) => setScrollX(e.nativeEvent.contentOffset.x)}
              scrollEventThrottle={32}
            >
              <View
                style={{
                  width: tableWidth || undefined,
                  borderRadius: GENUI_INNER_RADIUS,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                  overflow: "hidden",
                  minWidth: "100%",
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    backgroundColor: theme.colors.surface2,
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  {columns.map((col, idx) => (
                    <View
                      key={`${col}:${idx}`}
                      style={cellStyle(idx)}
                    >
                      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                        {col}
                      </Text>
                    </View>
                  ))}
                </View>
                {normalizedRows.map((cells, rIdx) => {
                  const first = isNode(cells[0]) ? "" : text(cells[0]);
                  const controls = feedback.controls(rIdx, `row ${rIdx + 1}${first ? ` (${first})` : ""}`, {});
                  return (
                    <View
                      key={rIdx}
                      style={{
                        borderTopWidth: rIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                        {columns.map((_, cIdx) => (
                          <View
                            key={cIdx}
                            style={cellStyle(cIdx)}
                          >
                            {renderCellContent(cells[cIdx], rIdx, cIdx, false)}
                          </View>
                        ))}
                      </View>
                      {controls ? <View style={{ paddingHorizontal: 10, paddingBottom: 8 }}>{controls}</View> : null}
                    </View>
                  );
                })}
              </View>
            </ScrollView>
            {/* Right-edge fade while more columns are hidden to the right. */}
            {overflow && scrollX < tableWidth - boxWidth - 4 ? (
              <View pointerEvents="none" style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: 24, flexDirection: "row" }}>
                {[0.15, 0.35, 0.55, 0.75, 0.9].map((a) => (
                  <View key={a} style={{ flex: 1, backgroundColor: theme.colors.surface0, opacity: a }} />
                ))}
              </View>
            ) : null}
          </View>
        )}
      </View>
    </InTableContext.Provider>
  );
}

interface ParsedSeries {
  name: string;
  values: (number | null)[];
  tone: Tone;
}

function parseChartSeries(raw: unknown): ParsedSeries[] {
  if (Array.isArray(raw)) {
    return [
      {
        name: "Value",
        values: raw.map((v) => finiteNumber(v)),
        tone: "info",
      },
    ];
  }
  if (isObject(raw)) {
    const tones: Tone[] = ["info", "good", "warn", "bad", "neutral"];
    return Object.entries(raw).map(([name, entry], idx) => {
      if (Array.isArray(entry)) {
        return {
          name,
          values: entry.map((v) => finiteNumber(v)),
          tone: tones[idx % tones.length]!,
        };
      }
      if (isObject(entry) && Array.isArray(entry.values)) {
        return {
          name,
          values: entry.values.map((v) => finiteNumber(v)),
          tone: entry.tone == null ? tones[idx % tones.length]! : tone(entry.tone as never),
        };
      }
      return { name, values: [], tone: tones[idx % tones.length]! };
    });
  }
  return [];
}

export function Chart({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const chartType = text(props.type) || "bar";
  const labels = useMemo(() => list(props.labels).map((l) => text(l)), [props.labels]);
  const series = useMemo(() => parseChartSeries(props.series), [props.series]);
  const unit = optionalText(props.unit) ?? "";
  const fmtVal = (v: number) => `${numberLabel(v)} ${unit}`.trim();

  if (series.length === 0) return <ErrorLine message={isZh ? "Chart 数据序列为空" : "Chart series is empty"} />;

  const config = { series, labels, unit };
  if (
    chartType === "line" ||
    chartType === "area" ||
    chartType === "scatter" ||
    (chartType === "bar" && (props.stacked === true || series.some((s) => s.values.some((v) => v != null && v < 0))))
  ) {
    return <Cartesian key={`${chartType}:${labels.length}`} {...config} kind={chartType} stacked={props.stacked === true} />;
  }
  if (chartType === "pie") return <Pie {...config} />;
  if (chartType === "radar") return <Radar {...config} />;
  if (chartType === "funnel") {
    const stages = funnelStages(labels, series[0]!.values);
    if (stages.length === 0) {
      return (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "无正值数据" : "No positive values"}
        </Text>
      );
    }
    return (
      <View style={{ gap: 8 }}>
        {stages.map((s, i) => (
          <View key={i} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12.5, flexShrink: 1 }}>{s.label}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {fmtVal(s.value)}
                {s.ofFirst == null ? "" : ` · ${formatShare(s.ofFirst)}`}
              </Text>
            </View>
            <View
              style={{
                height: 16,
                borderRadius: 3,
                alignSelf: "center",
                width: `${s.width * 100}%`,
                backgroundColor: toneColor(theme, series[0]!.tone),
              }}
            />
          </View>
        ))}
      </View>
    );
  }

  if (chartType === "heatmap") {
    const allNums = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
    const maxVal = Math.max(1, ...allNums);
    return (
      <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", gap: 4, paddingLeft: 80 }}>
            {labels.map((l, idx) => (
              <View key={idx} style={{ width: 54, alignItems: "center" }}>
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {l}
                </Text>
              </View>
            ))}
          </View>
          {series.map((row, rIdx) => (
            <View key={rIdx} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text
                numberOfLines={1}
                style={{ width: 76, color: theme.colors.foregroundMuted, fontSize: 11.5 }}
              >
                {row.name}
              </Text>
              {labels.map((_, cIdx) => {
                const v = row.values[cIdx] ?? 0;
                const intensity = Math.max(0.12, Math.min(1, v / maxVal));
                return (
                  <View
                    key={cIdx}
                    style={{
                      width: 54,
                      height: 28,
                      borderRadius: 4,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: theme.colors.border,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: v > 0 ? intensity : 0.4,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{formatNumber(v)}</Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      </ScrollView>
    );
  }

  const allValues = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const maxAbs = Math.max(1, ...allValues.map((v) => Math.abs(v)));

  return (
    <View style={{ gap: 10 }}>
      {series.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          {series.map((s, idx) => (
            <View key={idx} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: toneColor(theme, s.tone),
                }}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{s.name}</Text>
            </View>
          ))}
        </View>
      ) : null}
      <View style={{ gap: 8 }}>
        {labels.map((label, lIdx) => (
          <View key={`${label}:${lIdx}`} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>{label}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {series
                  .map((s) => {
                    const v = s.values[lIdx];
                    return v === null || v === undefined ? "—" : fmtVal(v);
                  })
                  .join(" / ")}
              </Text>
            </View>
            <View style={{ gap: 3 }}>
              {series.map((s, sIdx) => {
                const v = s.values[lIdx] ?? 0;
                const pct = Math.min(100, Math.max(2, Math.round((Math.abs(v) / maxAbs) * 100)));
                return (
                  <View
                    key={sIdx}
                    style={{
                      height: series.length > 1 ? 7 : 9,
                      borderRadius: 4,
                      backgroundColor: theme.colors.surface2,
                      overflow: "hidden",
                    }}
                  >
                    <View
                      style={{
                        width: `${pct}%`,
                        height: "100%",
                        backgroundColor: toneColor(theme, s.tone),
                        borderRadius: 4,
                      }}
                    />
                  </View>
                );
              })}
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

export function Sparkline({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const values = list(props.values)
    .map((v) => finiteNumber(v))
    .filter((v): v is number => v !== null);
  const t = tone(props.tone);
  const color = toneColor(theme, t === "neutral" ? "info" : t);
  if (values.length === 0) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(1, max - min);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 2, height: 24 }}>
        {values.map((v, idx) => {
          const h = Math.max(3, Math.round(((v - min) / span) * 22));
          return (
            <View
              key={idx}
              style={{
                width: 4,
                height: h,
                borderRadius: 2,
                backgroundColor: color,
              }}
            />
          );
        })}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
        {formatNumber(values[values.length - 1]!)}
      </Text>
    </View>
  );
}

export function Progress({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const value = finiteNumber(props.value) ?? 0;
  const max = finiteNumber(props.max) ?? 100;
  const label = optionalText(props.label);
  const t = tone(props.tone);
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : 0;
  const color = toneColor(theme, t === "neutral" ? "info" : t);

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {label ? <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>{label}</Text> : <View />}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{pct}%</Text>
      </View>
      <View
        style={{
          height: 8,
          borderRadius: 4,
          backgroundColor: theme.colors.surface2,
          overflow: "hidden",
        }}
      >
        <View style={{ width: `${pct}%`, height: "100%", backgroundColor: color, borderRadius: 4 }} />
      </View>
    </View>
  );
}

export function Gauge({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const value = finiteNumber(props.value) ?? 0;
  const min = finiteNumber(props.min) ?? 0;
  const max = finiteNumber(props.max) ?? 100;
  const label = optionalText(props.label);
  const t = tone(props.tone);
  const span = Math.max(1, max - min);
  const pct = Math.min(100, Math.max(0, Math.round(((value - min) / span) * 100)));
  const color = toneColor(theme, t === "neutral" ? "info" : t);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label ?? "Gauge"}</Text>
        <Text style={{ color, fontSize: 18, fontWeight: "700" }}>
          {formatNumber(value)} <Text style={{ fontSize: 11, fontWeight: "400" }}>/ {formatNumber(max)}</Text>
        </Text>
      </View>
      <View style={{ height: 10, borderRadius: 5, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
        <View style={{ width: `${pct}%`, height: "100%", backgroundColor: color, borderRadius: 5 }} />
      </View>
    </View>
  );
}

export function SegmentedBar({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const unit = optionalText(props.unit) ?? "";
  const parts = list(props.parts).flatMap((p) => {
    const rec = asRecord(p);
    if (!rec) return [];
    const val = finiteNumber(rec.value);
    if (val === null || val <= 0) return [];
    return [{ label: text(rec.label), value: val, tone: tone(rec.tone) }];
  });
  const shares = percentages(parts.map((p) => p.value));
  const tones: Tone[] = ["info", "good", "warn", "bad", "neutral"];

  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          height: 12,
          borderRadius: 6,
          overflow: "hidden",
          backgroundColor: theme.colors.surface2,
          gap: 2,
        }}
      >
        {parts.map((part, idx) => {
          const t = part.tone === "neutral" ? tones[idx % tones.length]! : part.tone;
          return (
            <View
              key={idx}
              style={{
                flex: Math.max(1, shares[idx] ?? 1),
                backgroundColor: toneColor(theme, t),
              }}
            />
          );
        })}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        {parts.map((part, idx) => {
          const t = part.tone === "neutral" ? tones[idx % tones.length]! : part.tone;
          return (
            <View key={idx} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toneColor(theme, t) }} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                {part.label}:{" "}
                <Text style={{ color: theme.colors.foregroundMuted }}>
                  {formatNumber(part.value)}
                  {unit ? ` ${unit}` : ""} ({shares[idx] ?? 0}%)
                </Text>
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}

export function Steps({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const items = list(props.items);
  const feedback = useItemFeedback(`steps:${propsKey(props.items)}`, {
    comments: props.comments === true,
    editable: props.editable === true,
  });

  return (
    <View style={{ gap: 8 }}>
      {items.map((item, idx) => {
        const obj = asRecord(item) ?? { title: text(item) };
        const original = { title: text(obj.title ?? obj.label), detail: optionalText(obj.detail) ?? "" };
        const { title, detail } = feedback.fields(idx, original);
        const status = text(obj.status);
        const color =
          status === "done"
            ? theme.colors.statusSuccess
            : status === "blocked"
              ? theme.colors.statusDanger
              : status === "current"
                ? theme.colors.accent
                : theme.colors.foregroundMuted;
        return (
          <View key={idx} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            <View
              style={{
                width: 22,
                height: 22,
                borderRadius: 11,
                borderWidth: 1.5,
                borderColor: color,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
                marginTop: 1,
              }}
            >
              <Text style={{ color, fontSize: 11, fontWeight: "700" }}>{idx + 1}</Text>
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {title}
              </Text>
              {detail ? (
                <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  <InlineMarkdown text={detail} theme={theme} />
                </Text>
              ) : null}
              {feedback.controls(idx, hasOwnNumber(original.title) ? `step "${original.title}"` : `step ${idx + 1} (${original.title})`, original)}
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function Timeline({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const entries = timelineEntries(list(props.items));

  return (
    <View style={{ gap: 10 }}>
      {entries.map((entry, idx) => (
        <View key={idx} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: toneColor(theme, entry.tone),
              marginTop: 6,
            }}
          />
          <View style={{ flex: 1, gap: 2 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                {entry.title}
              </Text>
              {entry.time ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{entry.time}</Text>
              ) : null}
            </View>
            {entry.detail ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                <InlineMarkdown text={entry.detail} theme={theme} />
              </Text>
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}

function formatZhCalendarDay(day: number): string {
  const d = new Date(day * 86_400_000);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}

export function Calendar({ props }: { props: Props }) {
  const { theme, compact, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const { events } = parseEvents(props.events);
  const requested = parseMonth(props.month);
  const today = useMemo(() => localToday(new Date()), []);
  const startMonth = useMemo(() => initialMonth(events, requested, today), [events, requested, today]);
  const [month, setMonth] = useState(startMonth);

  const weeks = useMemo(() => monthWeeks(month, 1), [month]);
  const agenda = useMemo(() => monthAgenda(events, month), [events, month]);
  const weekdays = isZh ? ["一", "二", "三", "四", "五", "六", "日"] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const byDay = useMemo(() => {
    const map = new Map<string, typeof events>();
    for (const ev of events) {
      map.set(ev.key, [...(map.get(ev.key) ?? []), ev]);
    }
    return map;
  }, [events]);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
          {isZh ? `${month.year}年${month.month}月` : monthKey(month)}
        </Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Pressable
            hitSlop={10}
            onPress={() => setMonth((m) => addMonths(m, -1))}
            style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: theme.colors.surface1 }}
          >
            <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            hitSlop={10}
            onPress={() => setMonth((m) => addMonths(m, 1))}
            style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: theme.colors.surface1 }}
          >
            <Icon name="ChevronRight" size={14} color={theme.colors.foreground} />
          </Pressable>
        </View>
      </View>
      {compact ? (
        agenda.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
            {isZh ? "本月暂无日程" : "No events this month"}
          </Text>
        ) : (
          agenda.map((entry) => (
            <View key={entry.key} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, width: 28, textAlign: "right" }}>
                {entry.day}
              </Text>
              <View style={{ flex: 1, gap: 2 }}>
                {entry.events.map((ev, eIdx) => (
                  <Text key={eIdx} style={{ color: toneColor(theme, ev.tone), fontSize: 13, fontWeight: "500" }}>
                    {ev.title}
                  </Text>
                ))}
              </View>
            </View>
          ))
        )
      ) : (
        <View style={{ flexDirection: "row", gap: 4 }}>
          {weekdays.map((wd) => (
            <Text
              key={wd}
              style={{ flex: 1, textAlign: "center", color: theme.colors.foregroundMuted, fontSize: 10.5, fontWeight: "600" }}
            >
              {wd}
            </Text>
          ))}
        </View>
      )}
      {(compact ? [] : weeks).map((week, wIdx) => (
        <View key={wIdx} style={{ flexDirection: "row", gap: 4 }}>
          {week.map((day, dIdx) => {
            const key = day === null ? "" : dayKey({ ...month, day });
            const dayEvents = key ? byDay.get(key) ?? [] : [];
            return (
              <View
                key={dIdx}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 6,
                  padding: 4,
                  backgroundColor: day === null ? "transparent" : theme.colors.surface1,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                  gap: 2,
                }}
              >
                {day !== null ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>{day}</Text>
                ) : null}
                {dayEvents.slice(0, 2).map((ev, eIdx) => (
                  <Text
                    key={eIdx}
                    numberOfLines={1}
                    style={{ color: toneColor(theme, ev.tone), fontSize: 10, fontWeight: "500" }}
                  >
                    {ev.title}
                  </Text>
                ))}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

export function CalendarHeatmap({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const { values } = useMemo(() => readDays(props.days), [props.days]);
  const label = optionalText(props.label);
  const stats = useMemo(() => calendarStats(values), [values]);
  const days = [...values.keys()].sort((a, b) => a - b);
  if (days.length === 0) {
    return <ErrorLine message={isZh ? "CalendarHeatmap 缺少有效日期数据" : "CalendarHeatmap has no valid dates"} />;
  }
  const first = days[0]!;
  const last = Math.max(first + 28, days[days.length - 1]!);
  const layout = calendarLayout(first, last);
  const peakVal = stats.peak?.value ?? 1;

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}>
          {label ?? (isZh ? "活跃度" : "Activity")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
          {isZh
            ? `共 ${formatNumber(stats.total)} 次 · ${stats.active} 个活跃日${stats.peak ? ` · 峰值 ${formatNumber(stats.peak.value)}（${formatZhCalendarDay(stats.peak.day)}）` : ""}`
            : `${formatNumber(stats.total)} total · ${stats.active} active days${stats.peak ? ` · peak ${formatNumber(stats.peak.value)} (${dayLabel(stats.peak.day)})` : ""}`}
        </Text>
      </View>
      <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
        <View style={{ flexDirection: "row", gap: 3 }}>
          {Array.from({ length: Math.min(53, layout.weeks) }, (_, w) => (
            <View key={w} style={{ gap: 3 }}>
              {Array.from({ length: 7 }, (__, d) => {
                const day = layout.start + w * 7 + d;
                const val = values.get(day) ?? 0;
                const active = val > 0;
                return (
                  <View
                    key={d}
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: 2,
                      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                      opacity: active ? Math.max(0.25, Math.min(1, val / peakVal)) : 0.4,
                    }}
                  />
                );
              })}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

export function Tree({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const roots = useMemo(() => buildTree(list(props.items)), [props.items]);
  const initialOpen = useMemo(() => [...defaultExpanded(roots)], [roots]);
  const [openIds, setOpenIds] = usePersistedState<string[]>(
    `tree:${propsKey(props.items)}`,
    initialOpen,
    (v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null),
  );
  const openSet = useMemo(() => new Set(openIds), [openIds]);
  const rows = useMemo(() => visibleRows(roots, (id) => openSet.has(id)), [roots, openSet]);

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingVertical: 6,
      }}
    >
      {rows.map(({ item, depth }) => {
        const isOpen = openSet.has(item.id);
        return (
          <Pressable
            key={item.id}
            onPress={() => {
              if (!item.folder) return;
              setOpenIds((prev) =>
                prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id],
              );
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 10 + depth * 16,
              paddingRight: 10,
              paddingVertical: 5,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
              <Icon
                name={item.folder ? (isOpen ? "FolderOpen" : "Folder") : "FileText"}
                size={13}
                color={item.folder ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>
                {item.label}
              </Text>
            </View>
            {item.note !== null ? (
              isNode(item.note) ? (
                <RenderNode node={item.note} />
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                  {text(item.note)}
                </Text>
              )
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const PROSE_LANGUAGES = new Set(["markdown", "md", "text", "txt"]);

export function Code({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const toast = useToast();
  const code = text(props.code);
  const language = optionalText(props.language);
  const wrap = language !== null && PROSE_LANGUAGES.has(language.toLowerCase());
  const codeText = (
    <Text
      selectable
      style={{
        color: theme.colors.foreground,
        fontFamily: "monospace",
        fontSize: 12,
        lineHeight: 18,
      }}
    >
      {code}
    </Text>
  );

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
          {language ?? "code"}
        </Text>
        <Pressable
          onPress={() => {
            void copyText(code).then(
              () => toast.show(isZh ? "已复制" : "Copied", { variant: "success" }),
              () => toast.error(isZh ? "复制失败" : "Could not copy"),
            );
          }}
        >
          <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      {wrap ? (
        <View style={{ padding: 10 }}>{codeText}</View>
      ) : (
        <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
          <View style={{ padding: 10 }}>{codeText}</View>
        </ScrollView>
      )}
    </View>
  );
}

export function Snippet({ props }: { props: Props }) {
  const { theme, openFile, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const filePath = text(props.path);
  const from = finiteNumber(props.from) ?? 1;
  const code = text(props.code);
  const error = typeof props.error === "string" && props.error !== "" ? props.error : null;
  const pending = error === null && (props.code === null || props.code === undefined);
  const lines = code.split("\n");

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <Pressable
        onPress={() => {
          if (openFile) void openFile(filePath, Math.round(from));
        }}
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontFamily: "monospace" }}>
          {filePath}:{Math.round(from)}
        </Text>
      </Pressable>
      <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
        <View style={{ padding: 10, gap: 1 }}>
          {error !== null || pending ? (
            <Text
              style={{
                color: error !== null ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                fontFamily: "monospace",
                fontSize: 12,
              }}
            >
              {error ?? (isZh ? "正在加载…" : "Loading…")}
            </Text>
          ) : null}
          {(error !== null || pending ? [] : lines).map((line, idx) => (
            <View key={idx} style={{ flexDirection: "row", gap: 10 }}>
              <Text
                style={{
                  width: 34,
                  textAlign: "right",
                  color: theme.colors.foregroundMuted,
                  fontFamily: "monospace",
                  fontSize: 11.5,
                }}
              >
                {Math.round(from) + idx}
              </Text>
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontFamily: "monospace",
                  fontSize: 12,
                }}
              >
                {line}
              </Text>
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

export function Diff({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const patch = text(props.patch);
  const lines = patch.split("\n");

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
        <View style={{ paddingVertical: 8, minWidth: "100%" }}>
          {lines.map((line, idx) => {
            const added = line.startsWith("+") && !line.startsWith("+++");
            const removed = line.startsWith("-") && !line.startsWith("---");
            const hunk = line.startsWith("@@");
            const color = added
              ? theme.colors.statusSuccess
              : removed
                ? theme.colors.statusDanger
                : hunk
                  ? theme.colors.accent
                  : theme.colors.foreground;
            return (
              <View
                key={idx}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 1,
                }}
              >
                <Text
                  selectable
                  style={{
                    color,
                    fontFamily: "monospace",
                    fontSize: 12,
                    lineHeight: 17,
                  }}
                >
                  {line}
                </Text>
              </View>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
