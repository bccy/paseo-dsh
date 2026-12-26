/**
 * One plugin-drawn runtime error notice row.
 *
 * The host's `error` / `notification` timeline items (and `[System Error]`
 * assistant messages, which Paseo stores as assistant text) are intercepted by
 * `index.client.tsx` and rendered through this component so the same
 * Layer 1 local rules + Layer 2 fast-model translation pipeline covers every
 * provider: Claude, Codex, DSH and Antigravity.
 *
 * Chinese is the primary text; the verbatim English diagnostic stays one tap
 * away so paths, codes and stack frames remain copyable. In English mode the
 * component renders the original message with no translation request.
 *
 * @module dsh-paseo/client/error-notice
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isSystemErrorMessage,
  stripSystemErrorPrefix,
} from "../shared/error-translate";
import { font, radius, space, tint } from "./console-theme";
import { useErrorTranslation } from "./error-translate";
import type { ErrorNoticeData, ErrorNoticeLevel } from "./error-timeline";
import { useCurrentLocale, useLocaleText } from "./use-locale";

const LEVEL_ICON: Record<ErrorNoticeLevel, string> = {
  info: "Info",
  warning: "TriangleAlert",
  error: "CircleAlert",
};

export function ErrorNotice({
  item,
  theme,
}: PluginTimelineItemProps<ErrorNoticeData>) {
  const { colors } = theme;
  const locale = useCurrentLocale();
  const text = useLocaleText();
  const data = item.data;
  const system = data.origin === "system" || isSystemErrorMessage(data.message);
  const body = system ? stripSystemErrorPrefix(data.message) : data.message;
  const error = useErrorTranslation(body, locale, { enabled: true });
  const translated = error.remote ?? error.local?.message;
  const pendingVisible = locale === "zh-CN" && translated === undefined && error.pending;
  const displayText = translated ?? (pendingVisible ? text.errorNotice.translating : body);
  const hasOriginal = translated !== undefined && translated.trim() !== body.trim();
  const [showOriginal, setShowOriginal] = useState(false);

  const baseColor =
    data.level === "error"
      ? colors.statusDanger
      : data.level === "warning"
        ? colors.statusWarning
        : colors.accent;
  const background = tint(baseColor, data.level === "error" ? 0.1 : 0.08);

  return (
    <View
      testID="dsh-error-notice"
      style={{
        borderRadius: radius.md,
        overflow: "hidden",
        marginBottom: space.sm,
        backgroundColor: background,
      }}
    >
      <View style={{ paddingHorizontal: space.md, paddingVertical: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
          <View style={{ height: 20, justifyContent: "center", flexShrink: 0 }}>
            <Icon name={LEVEL_ICON[data.level]} size={16} color={baseColor} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
            {system ? (
              <Text
                selectable
                style={{ ...font.caption, color: baseColor, fontWeight: "600" }}
              >
                {text.errorNotice.systemError}
              </Text>
            ) : null}
            <Text
              selectable
              style={{
                ...font.body,
                color: pendingVisible ? colors.foregroundMuted : colors.foreground,
              }}
            >
              {displayText}
            </Text>
            {hasOriginal ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  showOriginal ? text.errorNotice.hideOriginal : text.errorNotice.original
                }
                onPress={() => setShowOriginal((value) => !value)}
                style={{ alignSelf: "flex-start", paddingVertical: 2 }}
              >
                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
                  {showOriginal ? text.errorNotice.hideOriginal : text.errorNotice.original}
                </Text>
              </Pressable>
            ) : null}
            {hasOriginal && showOriginal ? (
              <Text
                selectable
                style={{ ...font.caption, color: colors.foregroundMuted, marginTop: space.xs }}
              >
                {body}
              </Text>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}
