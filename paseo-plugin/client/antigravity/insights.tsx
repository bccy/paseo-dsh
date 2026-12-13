/**
 * Antigravity console insights: Model Health table and per-request Conversation
 * Bill modal with anomaly flags.
 *
 * Designed to integrate natively inside `console-usage.tsx`, reusing the
 * unified console theme, typography, dual-currency formatting, and Paseo UI
 * primitives. Pure React Native, Hermes-safe, narrow-screen friendly.
 *
 * @module dsh-paseo/client/antigravity/insights
 */
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import type {
  ConversationRequestRow,
  ConversationUsageDetail,
  ModelHealthRow,
  ModelHealthState,
  RequestFlag,
} from "../../shared/antigravity/contracts";
import {
  clockTime,
  integer,
  money,
  percent,
  tokens,
  type Currency,
} from "../console-format";
import { font, radius, space, tabular, tint, toneColor, type Colors, type Tone } from "../console-theme";
import { Badge, Button, Callout, Card, Muted } from "../console-ui";
import { errorMessage, useAntigravityTranslation } from "./messages";
import { formatLatencySeconds } from "./speedChart";

type PressState = { pressed: boolean; hovered?: boolean };

function healthTone(state: ModelHealthState): Tone {
  switch (state) {
    case "healthy":
      return "success";
    case "retries":
      return "warning";
    case "errors":
      return "danger";
    case "low-sample":
    default:
      return "neutral";
  }
}

function rowTps(row: ConversationRequestRow): number | null {
  if (row.kind !== "call") return null;
  if (row.firstTokenSeconds === null || row.generationSeconds === null) return null;
  const elapsed = row.firstTokenSeconds + row.generationSeconds;
  if (!(elapsed > 0) || !(row.output > 0)) return null;
  return row.output / elapsed;
}

function rowCacheHit(row: ConversationRequestRow): number | null {
  const prompt = row.input + row.cached;
  if (!(prompt > 0)) return null;
  return row.cached / prompt;
}

function convertUsd(usdValue: number, currency: Currency, usdToCnyRate: number): number {
  return currency === "CNY" ? usdValue * usdToCnyRate : usdValue;
}

function flagTone(flag: RequestFlag): Tone {
  switch (flag) {
    case "compaction":
      return "accent";
    case "error":
      return "danger";
    case "cache-drop":
    case "model-changed":
      return "warning";
    case "retried":
    default:
      return "neutral";
  }
}

export function ModelHealthCard({
  colors,
  models,
  locale,
  compact,
  loading = false,
}: {
  colors: Colors;
  models: readonly ModelHealthRow[];
  locale: string;
  compact: boolean;
  loading?: boolean;
}) {
  const { t } = useAntigravityTranslation();

  if (models.length === 0) return null;

  return (
    <Card colors={colors} style={{ padding: space.lg, gap: space.sm }}>
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ ...font.heading, color: colors.foreground }}>
            {t("insights.modelHealthTitle")}
          </Text>
          {loading ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : null}
        </View>
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
          {t("insights.modelHealthHint")}
        </Text>
      </View>

      {compact ? (
        <View>
          {models.map((row, index) => {
            const stateTone = healthTone(row.state);
            const successWarn = row.successRate !== null && row.successRate < 0.95;
            const retryWarn = row.retries > 0;
            const metrics: string[] = [
              `${t("insights.colRequests")} ${integer(row.requests, locale)}`,
              `${t("insights.colSuccess")} ${row.successRate !== null ? percent(row.successRate, locale) : "—"}`,
            ];
            if (row.retries > 0) {
              metrics.push(`${t("insights.colRetries")} ${integer(row.retries, locale)}`);
            }
            if (row.avgFirstTokenSeconds !== null) {
              metrics.push(`${t("insights.colTtft")} ${formatLatencySeconds(row.avgFirstTokenSeconds, locale)}`);
            }
            if (row.tps !== null) {
              metrics.push(`${Math.round(row.tps)} tok/s`);
            }
            if (row.cacheHit !== null) {
              metrics.push(`${t("insights.colCache")} ${percent(row.cacheHit, locale)}`);
            }
            return (
              <View
                key={row.pricingKey || row.label}
                style={{
                  paddingVertical: space.sm,
                  gap: 4,
                  borderTopWidth: index === 0 ? 0 : 1,
                  borderTopColor: tint(colors.border, 0.5),
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Text
                    numberOfLines={1}
                    style={{ ...font.small, fontWeight: "500", color: colors.foreground, flex: 1, minWidth: 0 }}
                  >
                    {row.label}
                  </Text>
                  <Badge
                    colors={colors}
                    label={t(`insights.state.${row.state}`)}
                    tone={stateTone}
                    dot={row.state !== "low-sample"}
                  />
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                  <Text
                    style={{
                      ...font.caption,
                      ...tabular,
                      color: successWarn
                        ? colors.statusDanger
                        : retryWarn
                          ? colors.statusWarning
                          : colors.foregroundMuted,
                    }}
                  >
                    {metrics.join(" · ")}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      ) : (
        <View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingVertical: space.xs,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, flex: 1, minWidth: 130 }}>
              {t("insights.colModel")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 54, textAlign: "right" }}>
              {t("insights.colRequests")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 62, textAlign: "right" }}>
              {t("insights.colSuccess")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 48, textAlign: "right" }}>
              {t("insights.colRetries")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 64, textAlign: "right" }}>
              {t("insights.colTtft")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 76, textAlign: "right" }}>
              {t("insights.colSpeed")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 58, textAlign: "right" }}>
              {t("insights.colCache")}
            </Text>
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted, width: 88, textAlign: "right" }}>
              {t("insights.colStatus")}
            </Text>
          </View>

          {models.map((row, index) => {
            const stateTone = healthTone(row.state);
            const successColor =
              row.successRate === null
                ? colors.foregroundMuted
                : row.successRate < 0.95
                  ? colors.statusDanger
                  : colors.foreground;
            const retryColor = row.retries > 0 ? colors.statusWarning : colors.foregroundMuted;
            return (
              <View
                key={row.pricingKey || row.label}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingVertical: space.xs + 3,
                  borderTopWidth: index === 0 ? 0 : 1,
                  borderTopColor: tint(colors.border, 0.5),
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ ...font.small, fontWeight: "500", color: colors.foreground, flex: 1, minWidth: 130 }}
                >
                  {row.label}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, width: 54, textAlign: "right" }}>
                  {integer(row.requests, locale)}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: successColor, width: 62, textAlign: "right" }}>
                  {row.successRate !== null ? percent(row.successRate, locale) : "—"}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: retryColor, width: 48, textAlign: "right" }}>
                  {integer(row.retries, locale)}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: colors.foreground, width: 64, textAlign: "right" }}>
                  {row.avgFirstTokenSeconds !== null ? formatLatencySeconds(row.avgFirstTokenSeconds, locale) : "—"}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: colors.foreground, width: 76, textAlign: "right" }}>
                  {row.tps !== null ? `${Math.round(row.tps)} tok/s` : "—"}
                </Text>
                <Text style={{ ...font.caption, ...tabular, color: colors.foreground, width: 58, textAlign: "right" }}>
                  {row.cacheHit !== null ? percent(row.cacheHit, locale) : "—"}
                </Text>
                <View style={{ width: 88, alignItems: "flex-end" }}>
                  <Badge
                    colors={colors}
                    label={t(`insights.state.${row.state}`)}
                    tone={stateTone}
                    dot={row.state !== "low-sample"}
                  />
                </View>
              </View>
            );
          })}
        </View>
      )}
    </Card>
  );
}

export function ConversationBillModal({
  colors,
  conversationId,
  currency,
  usdToCnyRate,
  locale,
  compact,
  fetchDetail,
  onClose,
}: {
  colors: Colors;
  conversationId: string | null;
  currency: Currency;
  usdToCnyRate: number;
  locale: string;
  compact: boolean;
  fetchDetail: (conversationId: string) => Promise<ConversationUsageDetail>;
  onClose: () => void;
}) {
  const { t } = useAntigravityTranslation();
  const [detail, setDetail] = useState<ConversationUsageDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  useEffect(() => {
    if (!conversationId) {
      setDetail(null);
      setError(null);
      setLoading(false);
      setFlaggedOnly(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    setFlaggedOnly(false);
    fetchDetail(conversationId).then(
      (result) => {
        if (!alive) return;
        setDetail(result);
        setLoading(false);
      },
      (reason: unknown) => {
        if (!alive) return;
        setError(errorMessage(reason));
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [conversationId, fetchDetail]);

  const summary = useMemo(() => {
    if (!detail) return null;
    const prompt = detail.totals.input + detail.totals.cached;
    const cacheHit = prompt > 0 ? detail.totals.cached / prompt : null;
    const elapsed = detail.totals.firstTokenSeconds + detail.totals.generationSeconds;
    const nonCompactionOutput = Math.max(0, detail.totals.output - detail.totals.compactionOutput);
    const tps = elapsed > 0 && nonCompactionOutput > 0 ? nonCompactionOutput / elapsed : null;
    const flaggedCount = detail.requests.filter((row) => row.flags.length > 0).length;
    return {
      cacheHit,
      tps,
      flaggedCount,
      cost: convertUsd(detail.totals.cost, currency, usdToCnyRate),
    };
  }, [detail, currency, usdToCnyRate]);

  if (!conversationId) return null;

  const isZh = locale.startsWith("zh");
  const visibleRequests = detail
    ? flaggedOnly
      ? detail.requests
          .map((row, idx) => ({ row, num: idx + 1 }))
          .filter((entry) => entry.row.flags.length > 0)
      : detail.requests.map((row, idx) => ({ row, num: idx + 1 }))
    : [];

  const title = detail?.title?.trim() || t("insights.billTitle");

  return (
    <Modal open title={title} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content>
        {detail?.workspaceName ? (
          <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, marginTop: -space.xs }}>
            {detail.workspaceName}
          </Text>
        ) : null}

        {loading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.lg }}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Muted colors={colors}>{t("loading")}</Muted>
          </View>
        ) : error ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} />
        ) : !detail || detail.requests.length === 0 ? (
          <View style={{ paddingVertical: space.md }}>
            <Muted colors={colors}>{t("insights.billEmpty")}</Muted>
          </View>
        ) : (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {t("insights.billSummary", {
                requests: integer(detail.totals.requests, locale),
                compactions: integer(detail.totals.compactions, locale),
                errors: integer(detail.totals.errors, locale),
                retries: integer(detail.totals.retries, locale),
              })}
            </Text>

            {summary ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                <Badge
                  colors={colors}
                  tone="neutral"
                  label={`${t("insights.colCache")} ${summary.cacheHit !== null ? percent(summary.cacheHit, locale) : "—"}`}
                />
                <Badge
                  colors={colors}
                  tone="neutral"
                  label={`${t("insights.colSpeed")} ${summary.tps !== null ? `${Math.round(summary.tps)} tok/s` : "—"}`}
                />
                <Badge
                  colors={colors}
                  tone="accent"
                  label={detail.totals.requests > detail.unpricedRequests ? money(summary.cost, currency, locale) : "—"}
                />
                {summary.flaggedCount > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setFlaggedOnly((prev) => !prev)}
                    style={(state) => ({
                      height: 22,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.pill,
                      borderWidth: 1,
                      borderColor: flaggedOnly ? colors.statusWarning : colors.border,
                      backgroundColor: flaggedOnly
                        ? tint(colors.statusWarning, 0.14)
                        : (state as PressState).hovered || (state as PressState).pressed
                          ? tint(colors.foreground, 0.06)
                          : "transparent",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                    })}
                  >
                    <Icon
                      name="Filter"
                      size={11}
                      color={flaggedOnly ? colors.statusWarning : colors.foregroundMuted}
                    />
                    <Text
                      style={{
                        ...font.caption,
                        fontWeight: "500",
                        color: flaggedOnly ? colors.statusWarning : colors.foregroundMuted,
                      }}
                    >
                      {isZh
                        ? flaggedOnly
                          ? `异常 (${summary.flaggedCount})`
                          : `仅看异常 (${summary.flaggedCount})`
                        : flaggedOnly
                          ? `Flagged (${summary.flaggedCount})`
                          : `Flagged only (${summary.flaggedCount})`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            <ScrollView
              style={{ maxHeight: compact ? 360 : 460 }}
              contentContainerStyle={{ gap: space.xs }}
              nestedScrollEnabled
            >
              {visibleRequests.map(({ row, num }) => {
                const tps = rowTps(row);
                const cacheHit = rowCacheHit(row);
                const rowCost =
                  row.priced && row.cost !== null
                    ? money(convertUsd(row.cost, currency, usdToCnyRate), currency, locale)
                    : "—";
                const highlightTone: Tone | null = row.error
                  ? "danger"
                  : row.flags.includes("cache-drop") || row.flags.includes("model-changed")
                    ? "warning"
                    : row.kind === "compaction"
                      ? "accent"
                      : null;
                const borderTint = highlightTone ? tint(toneColor(colors, highlightTone), 0.32) : colors.border;
                const bgTint = highlightTone ? tint(toneColor(colors, highlightTone), 0.05) : colors.surface0;

                return (
                  <View
                    key={`${row.timestamp}-${num}`}
                    style={{
                      paddingHorizontal: space.sm,
                      paddingVertical: space.xs + 3,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: borderTint,
                      backgroundColor: bgTint,
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, minWidth: 22 }}>
                        #{num}
                      </Text>
                      <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                        {clockTime(row.timestamp, locale, true)}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{ ...font.small, fontWeight: "500", color: colors.foreground, flex: 1, minWidth: 0 }}
                      >
                        {row.model}
                      </Text>
                      {row.accountLabel ? (
                        <Text
                          numberOfLines={1}
                          style={{ ...font.caption, color: colors.foregroundMuted, maxWidth: compact ? 72 : 110 }}
                        >
                          {row.accountLabel}
                        </Text>
                      ) : null}
                      <Text style={{ ...font.caption, ...tabular, fontWeight: "600", color: colors.foreground }}>
                        {rowCost}
                      </Text>
                    </View>

                    {row.flags.length > 0 ? (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                        {row.flags.map((flag) => {
                          const label =
                            flag === "retried"
                              ? t("insights.billFlag.retried", { count: Math.max(1, row.retries) })
                              : flag === "cache-drop"
                                ? row.gapSeconds !== null
                                  ? t("insights.billFlag.cacheDropGap", { seconds: Math.round(row.gapSeconds) })
                                  : t("insights.billFlag.cacheDrop")
                                : flag === "model-changed"
                                  ? t("insights.billFlag.modelChanged")
                                  : t(`insights.billFlag.${flag}`);
                          return (
                            <Badge
                              key={flag}
                              colors={colors}
                              tone={flagTone(flag)}
                              label={label}
                              style={{ height: 19, paddingHorizontal: 6 }}
                            />
                          );
                        })}
                      </View>
                    ) : null}

                    <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                      {[
                        `${isZh ? "输入" : "in"} ${tokens(row.input)}`,
                        `${isZh ? "缓存" : "cached"} ${tokens(row.cached)}${cacheHit !== null ? ` (${percent(cacheHit, locale)})` : ""}`,
                        `${isZh ? "输出" : "out"} ${tokens(row.output)}`,
                        tps !== null ? `${Math.round(tps)} tok/s` : null,
                        row.firstTokenSeconds !== null ? `TTFT ${formatLatencySeconds(row.firstTokenSeconds, locale)}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        )}

        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Button colors={colors} variant="ghost" label={t("dialog.close")} onPress={onClose} />
        </View>
      </Modal.Content>
    </Modal>
  );
}
