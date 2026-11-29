import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CompactToolCard } from "../../shared/antigravity/contracts";
import { useAntigravityTranslation } from "./messages";
import { font, mono, radius, space, tint } from "./theme";

const COMPACT_ICON: Record<CompactToolCard["tool"], string> = {
  schedule: "Timer",
  run_workflow: "Workflow",
  send_message: "Send",
};

/** One-line localized expandable summary row for Antigravity's `schedule`, `run_workflow`, and `send_message`. */
export function CompactToolRow({ item, theme }: PluginTimelineItemProps<CompactToolCard>) {
  const { colors } = theme;
  const { t } = useAntigravityTranslation();
  const [open, setOpen] = useState(false);
  const data = item.data;
  const hasBody = Boolean(data.detail || data.output);
  const failed = data.status === "failed";
  const running = data.status === "running";
  const iconColor = failed ? colors.statusDanger : running ? colors.accent : colors.foregroundMuted;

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
    <View style={{ gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open, disabled: !hasBody }}
        disabled={!hasBody}
        onPress={() => setOpen((value) => !value)}
        style={(pressState) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingVertical: space.xs,
          paddingHorizontal: 7,
          marginHorizontal: -6,
          borderRadius: radius.md,
          backgroundColor: hasBody && (pressState as { hovered?: boolean }).hovered ? tint(colors.foreground, 0.05) : "transparent",
        })}
      >
        <Icon name={failed ? "CircleAlert" : COMPACT_ICON[data.tool]} size={13} color={iconColor} />
        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "500", color: failed ? colors.statusDanger : colors.foreground }}>
          {localizedTitle}
        </Text>
        {data.subtitle ? (
          <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>
            {data.subtitle}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        {running ? (
          <Text style={{ ...font.caption, color: colors.accent }}>{t("subagents.state.running")}</Text>
        ) : failed ? (
          <Text style={{ ...font.caption, color: colors.statusDanger }}>{t("subagents.state.failed")}</Text>
        ) : null}
        {hasBody ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} /> : null}
      </Pressable>
      {open && hasBody ? (
        <View
          style={{
            marginLeft: 18,
            padding: space.sm + 2,
            borderRadius: radius.md,
            backgroundColor: tint(colors.foreground, 0.04),
            gap: space.xs + 2,
          }}
        >
          {data.detail ? (
            <Text selectable style={{ ...font.caption, color: colors.foreground }}>
              {data.detail}
            </Text>
          ) : null}
          {data.output ? (
            <Text selectable style={{ fontSize: 12, lineHeight: 17, fontFamily: mono, color: colors.foregroundMuted }}>
              {data.output}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
