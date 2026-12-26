import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FallbackEvent } from "../../shared/antigravity/contracts";
import { AnimatedBodyParagraph } from "../row-entrance";
import { useErrorTranslation } from "../error-translate";
import { memoHostComponent, resolveTimelineRowSpacing, useTimelineStyle } from "../timeline-style-store";
import {
  BODY_INDENT,
  ROW_FONT_SIZE,
  ROW_GAP,
  framelessRailStyle,
  type TokenColors,
} from "../tokens";
import { percent, relative } from "./format";
import { displayLabel } from "./labels";
import { useAntigravityTranslation } from "./messages";
import { font, space, tabular } from "./theme";

/** One line in the agent's timeline: a retry, an account switch, or the end of the fallback chain. */
function FallbackNote({ item, theme }: PluginTimelineItemProps<FallbackEvent>) {
  const { colors } = theme;
  const { t, locale } = useAntigravityTranslation();
  const { style: timelineStyle, sync: styleSync } = useTimelineStyle();
  const spacing = resolveTimelineRowSpacing(timelineStyle);
  const [expanded, setExpanded] = useState(false);
  const event = item.data;
  const from = displayLabel(event.from, t);
  const reason = t(`fallback.reason.${event.reason}`);
  const text =
    event.event === "switch"
      ? t("fallback.switch", { from, to: displayLabel(event.to ?? "", t), reason })
      : event.event === "retry"
        ? t("fallback.retry", { from, attempt: event.attempt, retries: event.retries })
        : event.sessionFailure
          ? t("fallback.sessionStopped")
          : event.probeTimedOut
            ? t("fallback.probeTimedOut")
            : t("fallback.exhausted");
  const icon = event.event === "switch" ? "ArrowLeftRight" : event.event === "retry" ? "RotateCcw" : "CircleAlert";
  const exhausted = event.event === "exhausted";
  const tone = exhausted ? colors.statusWarning : colors.foregroundMuted;
  const tokenColors = colors as unknown as TokenColors;
  const detail = event.message.trim();
  const detailTranslation = useErrorTranslation(detail, locale, { enabled: detail !== "" });
  const detailDisplay =
    detailTranslation.remote ??
    detailTranslation.local?.message ??
    (detailTranslation.pending ? t("loading") : detail);
  const showDetail = detail.length > 0 && (event.event !== "switch" || event.reason !== "quota");
  const decision = event.decision;
  const hasDecision = Boolean(decision && decision.candidates.length > 0);
  const railStyle = framelessRailStyle(tokenColors, exhausted ? colors.statusWarning : undefined);

  return (
    <View
      style={{
        gap: ROW_GAP,
        marginVertical: spacing.marginVertical,
        paddingVertical: spacing.paddingVertical,
      }}
    >
      {styleSync}
      <Pressable
        accessibilityRole={hasDecision ? "button" : undefined}
        accessibilityState={hasDecision ? { expanded } : undefined}
        disabled={!hasDecision}
        onPress={hasDecision ? () => setExpanded((prev) => !prev) : undefined}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.gap,
          minHeight: spacing.minHeight,
        }}
      >
        <Icon name={icon} size={15} color={tone} />
        <Text
          numberOfLines={1}
          style={{
            fontSize: ROW_FONT_SIZE,
            lineHeight: spacing.lineHeight,
            color: exhausted ? colors.statusWarning : colors.foregroundMuted,
            flex: 1,
            minWidth: 0,
          }}
        >
          {text}
        </Text>
        {hasDecision ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {expanded ? t("routing.hideDecision") : t("routing.showDecision")}
            </Text>
            <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
          </View>
        ) : null}
      </Pressable>
      {showDetail ? (
        <View style={{ marginLeft: BODY_INDENT }}>
          <View style={{ ...railStyle, paddingVertical: 2 }}>
            <Text numberOfLines={2} selectable style={{ ...font.caption, color: colors.foregroundMuted }}>
              {detailDisplay}
            </Text>
          </View>
        </View>
      ) : null}
      {hasDecision && expanded && decision ? (
        <View style={{ marginLeft: BODY_INDENT }}>
          <AnimatedBodyParagraph animate durationMs={260}>
            <View style={{ ...railStyle, paddingVertical: 4 }}>
              <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
                {t("routing.meta", {
                  pool: t(`cooldownPool.${decision.pool}`),
                  strategy: t(`routing.strategy.${decision.strategy}`),
                })}
              </Text>
              {decision.candidates.map((candidate) => (
                <View key={candidate.accountId} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Text
                    numberOfLines={1}
                    style={{
                      ...font.caption,
                      flex: 1,
                      fontWeight: candidate.accountId === decision.chosenId ? "600" : "400",
                      color: candidate.accountId === decision.chosenId ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {displayLabel(candidate.label, t)}
                  </Text>
                  <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                    {candidate.score !== null ? percent(candidate.score, locale) : "—"}
                  </Text>
                  <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                    {t(`routing.reason.${candidate.reason}`)}
                    {candidate.checkedAt ? ` · ${relative(candidate.checkedAt, Date.now(), locale)}` : ""}
                  </Text>
                </View>
              ))}
            </View>
          </AnimatedBodyParagraph>
        </View>
      ) : null}
    </View>
  );
}

const MemoFallbackNote = memoHostComponent(FallbackNote);
export { MemoFallbackNote as FallbackNote };
