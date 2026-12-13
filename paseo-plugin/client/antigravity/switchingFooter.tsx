import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { ringColorFor } from "../jobs-popover-layout";
import { StatusRingMark } from "../status-ring";
import type { AgentObservation } from "./agents";
import { useAntigravityTranslation } from "./messages";
import { font, radius, space } from "./theme";

/**
 * Native-styled chat footer status bar shown right above the composer while an
 * Antigravity account switch is reloading the conversation. Renders nothing at rest.
 */
export function makeAccountSwitchingFooter(observation: AgentObservation) {
  return function AccountSwitchingFooter({ agentId, theme }: PluginChatFooterItemProps) {
    observation.useNotifications();
    const switching = useSyncExternalStore(
      observation.subscribe,
      () => observation.switchingFor(agentId),
      () => null,
    );
    const { t } = useAntigravityTranslation();
    if (!switching) return null;

    const { colors } = theme;
    const route =
      switching.fromLabel && switching.fromLabel !== switching.toLabel
        ? `${switching.fromLabel} → ${switching.toLabel}`
        : switching.toLabel;

    return (
      <View
        testID="antigravity-account-switching-footer"
        accessibilityRole="progressbar"
        accessibilityLabel={t("switchingNow", { label: switching.toLabel })}
        style={{
          paddingHorizontal: space.md,
          paddingTop: space.xs,
          paddingBottom: space.sm,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm + 2,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: radius.md,
            paddingHorizontal: space.md,
            paddingVertical: space.sm + 2,
          }}
        >
          <StatusRingMark size={16} color={ringColorFor(colors.surface0)} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
              <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground }}>
                {t("switchingBannerTitle")}
              </Text>
              <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted, flexShrink: 1 }}>
                {route}
              </Text>
            </View>
            <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
              {t("switchingBannerSubtitle")}
            </Text>
          </View>
        </View>
      </View>
    );
  };
}
