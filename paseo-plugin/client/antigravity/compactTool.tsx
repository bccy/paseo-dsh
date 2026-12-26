import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CompactToolCard } from "../../shared/antigravity/contracts";
import { errorHeadline, useErrorTranslation } from "../error-translate";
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
import { useLocaleText } from "../use-locale";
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
  const { t, locale } = useAntigravityTranslation();
  const localeText = useLocaleText();
  const { style: timelineStyle, sync: styleSync } = useTimelineStyle();
  const spacing = resolveTimelineRowSpacing(timelineStyle);
  const [open, setOpen] = useState(false);
  const data = item.data;
  const failed = data.status === "failed";
  const errorText = failed ? (data.error ?? "").trim() : "";
  const errorInOutput = errorText !== "" && (data.output ?? "").includes(errorText);
  const hasBody = Boolean(data.detail || data.output || errorText);
  const running = data.status === "running";
  const errorTranslation = useErrorTranslation(errorText, locale, {
    enabled: failed && errorText !== "",
  });
  const translatedError =
    errorTranslation.remote ?? errorTranslation.local?.message;
  const remoteErrorHeadline =
    errorTranslation.remote !== undefined ? errorHeadline(errorTranslation.remote) : "";
  const errorShort =
    errorTranslation.local?.complete === false && remoteErrorHeadline !== ""
      ? remoteErrorHeadline
      : (errorTranslation.local?.short ?? remoteErrorHeadline);
  const errorLine = errorText.split(/\r?\n/u)[0]?.trim() ?? "";
  const errorPreview =
    failed && errorText !== ""
      ? errorShort !== ""
        ? errorShort
        : errorTranslation.pending
          ? localeText.errorNotice.translating
          : errorLine
      : "";
  const headSubtitle = errorPreview !== "" ? errorPreview : data.subtitle;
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
          {headSubtitle ? (
            <>
              <View style={separatorStyle(tokenColors)} />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: ROW_FONT_SIZE,
                  lineHeight: spacing.lineHeight,
                  color: errorPreview !== "" ? colors.statusDanger : colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {headSubtitle}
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
                {errorText !== "" ? (
                  <View style={{ gap: 4 }}>
                    {translatedError !== undefined &&
                    translatedError.trim() !== errorText ? (
                      <Text
                        selectable
                        style={{
                          fontSize: ROW_FONT_SIZE,
                          lineHeight: 20,
                          color: colors.statusDanger,
                        }}
                      >
                        {translatedError}
                      </Text>
                    ) : null}
                    {!errorInOutput ? (
                      <Text
                        selectable
                        style={{
                          fontSize: ROW_FONT_SIZE,
                          lineHeight: 20,
                          color:
                            translatedError !== undefined &&
                            translatedError.trim() !== errorText
                              ? colors.foregroundMuted
                              : colors.statusDanger,
                        }}
                      >
                        {errorText}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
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
