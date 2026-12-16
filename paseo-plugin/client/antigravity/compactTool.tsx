import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CompactToolCard } from "../../shared/antigravity/contracts";
import { AnimatedBodyParagraph, SCROLL_BOX_TEST_ID } from "../row-entrance";
import { memoHostComponent, resolveTimelineRowSpacing, useTimelineStyle } from "../timeline-style-store";
import {
  BODY_INDENT,
  ROW_FONT_SIZE,
  ROW_GAP,
  expandedScrollStyle,
  framelessBlockStyle,
  outputTextStyle,
  separatorStyle,
  type TokenColors,
} from "../tokens";
import { useAntigravityTranslation } from "./messages";
import { font } from "./theme";

const COMPACT_ICON: Record<CompactToolCard["tool"], string> = {
  schedule: "Timer",
  run_workflow: "Workflow",
  send_message: "Send",
};

/** One-line localized expandable summary row for Antigravity's `schedule`, `run_workflow`, and `send_message`. */
function CompactToolRow({ item, theme }: PluginTimelineItemProps<CompactToolCard>) {
  const { colors } = theme;
  const { t } = useAntigravityTranslation();
  const { style: timelineStyle, sync: styleSync } = useTimelineStyle();
  const spacing = resolveTimelineRowSpacing(timelineStyle);
  const [open, setOpen] = useState(false);
  const data = item.data;
  const hasBody = Boolean(data.detail || data.output);
  const failed = data.status === "failed";
  const running = data.status === "running";
  const iconColor = failed ? colors.statusDanger : running ? colors.accent : colors.foregroundMuted;
  const tokenColors = colors as unknown as TokenColors;

  let localizedTitle: string;
  if (data.tool === "schedule") {
    if (data.variant === "cron" && data.expr) {
      localizedTitle = t("compactTool.scheduleCronWithExpr", { expr: data.expr });
    } else if (data.variant === "timer" && data.expr) {
      localizedTitle = t("compactTool.scheduleTimerWithExpr", { expr: data.expr });
    } else {
      localizedTitle = data.title || t("compactTool.scheduleDefault");
    }
  } else if (data.tool === "run_workflow") {
    if (data.label) {
      localizedTitle = data.label;
    } else if (data.expr) {
      localizedTitle = t("compactTool.workflowNamed", { name: data.expr });
    } else {
      localizedTitle = data.title || t("compactTool.runWorkflow");
    }
  } else {
    if (data.target) {
      localizedTitle = t("compactTool.messageTo", { target: data.target });
    } else {
      localizedTitle = data.title || t("compactTool.sendMessage");
    }
  }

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
        accessibilityRole="button"
        accessibilityState={{ expanded: open, disabled: !hasBody }}
        disabled={!hasBody}
        onPress={() => setOpen((value) => !value)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.gap,
          minHeight: spacing.minHeight,
        }}
      >
        <Icon name={failed ? "CircleAlert" : COMPACT_ICON[data.tool]} size={15} color={iconColor} />
        <View style={{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{
              fontSize: ROW_FONT_SIZE,
              lineHeight: spacing.lineHeight,
              color: failed ? colors.statusDanger : colors.foregroundMuted,
              flexShrink: 0,
            }}
          >
            {localizedTitle}
          </Text>
          {data.subtitle ? (
            <>
              <View style={separatorStyle(tokenColors)} />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: ROW_FONT_SIZE,
                  lineHeight: spacing.lineHeight,
                  color: colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {data.subtitle}
              </Text>
            </>
          ) : null}
        </View>
        {running ? (
          <Text style={{ ...font.caption, color: colors.accent, flexShrink: 0 }}>
            {t("subagents.state.running")}
          </Text>
        ) : failed ? (
          <Text style={{ ...font.caption, color: colors.statusDanger, flexShrink: 0 }}>
            {t("subagents.state.failed")}
          </Text>
        ) : null}
        {hasBody ? (
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
        ) : null}
      </Pressable>
      {open && hasBody ? (
        <View style={{ marginLeft: BODY_INDENT }}>
          <AnimatedBodyParagraph animate durationMs={260}>
            <View style={framelessBlockStyle(tokenColors)}>
              <ScrollView
                style={expandedScrollStyle(spacing.expandedMaxHeight)}
                contentContainerStyle={{ paddingVertical: 4, gap: 6 }}
                nestedScrollEnabled
                testID={SCROLL_BOX_TEST_ID}
              >
                {data.detail ? (
                  <Text
                    selectable
                    style={{
                      fontSize: ROW_FONT_SIZE,
                      lineHeight: 20,
                      color: colors.foregroundMuted,
                    }}
                  >
                    {data.detail}
                  </Text>
                ) : null}
                {data.output ? (
                  <Text selectable style={outputTextStyle(tokenColors)}>
                    {data.output}
                  </Text>
                ) : null}
              </ScrollView>
            </View>
          </AnimatedBodyParagraph>
        </View>
      ) : null}
    </View>
  );
}

const MemoCompactToolRow = memoHostComponent(CompactToolRow);
export { MemoCompactToolRow as CompactToolRow };
