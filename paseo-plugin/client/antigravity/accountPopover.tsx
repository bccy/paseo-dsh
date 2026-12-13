import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import type { AccountSummary, QuotaBucket } from "../../shared/antigravity/contracts";
import { tabular } from "../console-theme";
import {
  FACTS_FONT_SIZE,
  LIGHT_SURFACE_LUMINANCE,
  MARK_BOX,
  ROW_GAP,
  TITLE_FONT_SIZE,
  popoverRootBox,
  relativeLuminance,
  rowActiveFill,
  rowBox,
} from "../jobs-popover-layout";
import { PopoverHairline } from "../popover-ui";
import { extractGeminiQuota, isBucketResetExpired, smartResetLabel } from "./accountQuota";
import { percent } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { geminiPlusSparkSvg, geminiSparkSvg } from "./logo";
import { useAntigravityTranslation } from "./messages";
import { remainingTone, tint, type Colors } from "./theme";
import { Bar } from "./ui";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

export interface AccountPopoverSnapshot {
  readonly accounts: readonly AccountSummary[];
  readonly currentAccountId: string;
  readonly pendingAccountId?: string | null;
  readonly running: boolean;
  readonly turnId?: string | null;
}

export interface AccountPopoverOptions {
  readonly agentId: string;
  readonly read: () => AccountPopoverSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly onSwitch: (account: AccountSummary, when: "now" | "after-turn", toast?: ToastApi, turnId?: string | null) => void;
  readonly onCancelPending?: (toast?: ToastApi) => void;
  readonly onManage: () => void;
}

const GEMINI_SPARK_ICON = { svg: geminiSparkSvg("acct-popover") };
const GEMINI_PLUS_SPARK_ICON = { svg: geminiPlusSparkSvg("acct-popover") };

type PlanTier = "ultra" | "pro" | "plus" | "other";

function classifyPlanTier(planLabel: string): PlanTier {
  const lower = planLabel.trim().toLowerCase();
  if (/\bultra\b/.test(lower)) return "ultra";
  if (/\bpro\b/.test(lower)) return "pro";
  if (/\bplus\b/.test(lower)) return "plus";
  return "other";
}

function PlanBadge({ colors, label }: { colors: Colors; label: string }) {
  const tier = classifyPlanTier(label);
  const lum = relativeLuminance(colors.surface0);
  const isLight = lum !== undefined && lum > LIGHT_SURFACE_LUMINANCE;

  let textColor: string;
  let backgroundColor: string;
  let borderColor: string;
  let sparkIcon: { svg: string } | null = null;
  let display = label;

  if (tier === "ultra") {
    display = "ULTRA";
    sparkIcon = GEMINI_SPARK_ICON;
    textColor = isLight ? "#6D28D9" : "#D8B4FE";
    backgroundColor = tint(isLight ? "#7C3AED" : "#A855F7", isLight ? 0.1 : 0.16);
    borderColor = tint(isLight ? "#7C3AED" : "#C084FC", isLight ? 0.3 : 0.42);
  } else if (tier === "pro") {
    display = "PRO";
    sparkIcon = GEMINI_SPARK_ICON;
    textColor = colors.foreground;
    backgroundColor = tint(colors.foreground, isLight ? 0.05 : 0.08);
    borderColor = tint(colors.foreground, isLight ? 0.16 : 0.18);
  } else if (tier === "plus") {
    display = "PLUS";
    sparkIcon = GEMINI_PLUS_SPARK_ICON;
    textColor = isLight ? "#0369A1" : "#7DD3FC";
    backgroundColor = tint(isLight ? "#0284C7" : "#38BDF8", isLight ? 0.1 : 0.14);
    borderColor = tint(isLight ? "#0284C7" : "#38BDF8", isLight ? 0.28 : 0.32);
  } else {
    textColor = colors.foregroundMuted;
    backgroundColor = tint(colors.foreground, 0.05);
    borderColor = colors.border;
  }

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 3.5,
        height: 18,
        paddingLeft: sparkIcon ? 5 : 6,
        paddingRight: 6.5,
        borderRadius: 999,
        borderWidth: 1,
        backgroundColor,
        borderColor,
        flexShrink: 0,
      }}
    >
      {sparkIcon ? <Icon icon={sparkIcon} size={10.5} /> : null}
      <Text
        numberOfLines={1}
        style={{
          fontSize: 10,
          lineHeight: 12,
          fontWeight: "600",
          letterSpacing: tier === "other" ? 0 : 0.4,
          color: textColor,
        }}
      >
        {display}
      </Text>
    </View>
  );
}

function extraMutedColor(colors: Colors): string {
  return (colors as Record<string, string>).foregroundExtraMuted ?? colors.foregroundMuted;
}

function InlineQuotaMeter({
  colors,
  mutedColor,
  label,
  bucket,
  locale,
  isZh,
  now,
  resettingLabel,
  showResetRow,
}: {
  colors: Colors;
  mutedColor: string;
  label: string;
  bucket: QuotaBucket;
  locale: string;
  isZh: boolean;
  now: number;
  resettingLabel: string;
  showResetRow: boolean;
}) {
  const expired = isBucketResetExpired(bucket, now);
  const fraction = expired ? null : bucket.remainingFraction;
  const tone = expired ? "neutral" : remainingTone(fraction);
  const remaining = expired ? null : smartResetLabel(bucket, locale, now);
  const resetText = expired
    ? resettingLabel
    : remaining
      ? isZh
        ? `${remaining}后重置`
        : `Resets in ${remaining}`
      : null;
  const warn = !expired && (tone === "warning" || tone === "danger");
  const valueColor = warn
    ? tone === "danger"
      ? colors.statusDanger
      : colors.statusWarning
    : colors.foregroundMuted;

  return (
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
        <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 14, fontWeight: "500", color: colors.foregroundMuted }}>
          {label}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            fontSize: 11,
            lineHeight: 14,
            ...tabular,
            fontWeight: warn ? "600" : "500",
            textAlign: "right",
            color: valueColor,
          }}
        >
          {fraction === null ? "—" : percent(fraction, locale)}
        </Text>
      </View>
      <Bar
        colors={colors}
        fraction={fraction ?? 0}
        tone={fraction === null ? "neutral" : tone}
        height={4}
      />
      {showResetRow ? (
        <Text
          numberOfLines={1}
          style={{ fontSize: 11, lineHeight: 14, ...tabular, color: mutedColor, opacity: 0.68 }}
        >
          {resetText ?? "\u00a0"}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Frameless composer popover for switching an Antigravity agent's account,
 * showing Gemini's 5-hour and weekly remaining quota bars beneath each account.
 */
export function makeAccountPopover(
  options: AccountPopoverOptions,
): ComponentType<PluginButtonContentProps> {
  return function AccountPopover({ theme, layout, close }: PluginButtonContentProps) {
    const { t, locale } = useAntigravityTranslation();
    const toast = useToast();
    const [snapshot, setSnapshot] = useState<AccountPopoverSnapshot>(() => options.read());
    const [pendingId, setPendingId] = useState<string | null>(null);
    const { colors } = theme;
    const compact = layout.compact;
    const isZh = locale.toLowerCase().startsWith("zh");
    const fiveHourLabel = isZh ? "5小时" : "5h";
    const weeklyLabel = isZh ? "每周" : "7d";

    useEffect(() => {
      setSnapshot(options.read());
      return options.subscribe(() => setSnapshot(options.read()));
    }, []);

    const root = { ...popoverRootBox(), paddingBottom: 6 };
    const muted = extraMutedColor(colors);
    const now = Date.now();
    const resettingLabel = t("resetting");

    return (
      <View style={root}>
        {snapshot.accounts.map((account) => {
          const selected = account.id === snapshot.currentAccountId;
          const unavailable = !account.usable || account.status === "signed-out";
          const disabled = selected || unavailable;
          const label = displayLabel(account.label, t, account.kind);
          const email =
            account.kind === "profile" && account.status === "signed-out" ? null : account.email;
          const secondaryText = [account.note, email].filter(Boolean).join(" · ");
          const planTag = shortPlan(account.plan);
          const titleLine = [label, secondaryText, account.plan].filter(Boolean).join(" · ");
          const gemini = !unavailable ? extractGeminiQuota(account.quota) : null;
          const showResetRow = Boolean(
            gemini &&
              ((gemini.fiveHour &&
                (isBucketResetExpired(gemini.fiveHour, now) || Boolean(smartResetLabel(gemini.fiveHour, locale, now)))) ||
                (gemini.weekly &&
                  (isBucketResetExpired(gemini.weekly, now) || Boolean(smartResetLabel(gemini.weekly, locale, now))))),
          );
          const confirming = snapshot.running && pendingId === account.id && !disabled;
          const iconName = selected ? "Check" : unavailable ? "UserX" : "UserRound";
          const iconColor = selected
            ? colors.foreground
            : unavailable
              ? muted
              : colors.foregroundMuted;

          return (
            <View key={account.id}>
              <Pressable
                disabled={disabled}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled, expanded: confirming }}
                accessibilityLabel={titleLine}
                onPress={() => {
                  if (disabled) return;
                  if (snapshot.running) {
                    setPendingId((prev) => (prev === account.id ? null : account.id));
                    return;
                  }
                  close();
                  options.onSwitch(account, "after-turn", toast);
                }}
                style={({ hovered = false, pressed }: HoverState) => {
                  const fill = !disabled ? rowActiveFill(hovered, pressed) : undefined;
                  return [
                    {
                      ...rowBox({ compact }),
                      flexDirection: "column",
                      alignItems: "stretch",
                      gap: gemini ? 6 : 0,
                      paddingVertical: compact ? (gemini ? 10 : 10) : gemini ? 8 : 6,
                      opacity: unavailable ? 0.55 : 1,
                    },
                    fill === undefined ? undefined : { backgroundColor: colors[fill] },
                  ];
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: ROW_GAP }}>
                  <View style={{ width: MARK_BOX, height: MARK_BOX, alignItems: "center", justifyContent: "center" }}>
                    <Icon name={iconName} size={MARK_BOX} color={iconColor} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 6 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: TITLE_FONT_SIZE,
                        fontWeight: selected ? "600" : "500",
                        color: unavailable ? muted : colors.foreground,
                        flexShrink: 0,
                      }}
                    >
                      {label}
                    </Text>
                    {secondaryText ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: FACTS_FONT_SIZE,
                          fontWeight: "400",
                          color: muted,
                          opacity: 0.78,
                        }}
                      >
                        {secondaryText}
                      </Text>
                    ) : null}
                  </View>
                  {planTag ? <PlanBadge colors={colors} label={planTag} /> : null}
                </View>

                {gemini ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 16,
                      paddingLeft: MARK_BOX + ROW_GAP,
                    }}
                  >
                    {gemini.fiveHour ? (
                      <InlineQuotaMeter
                        colors={colors}
                        mutedColor={muted}
                        label={fiveHourLabel}
                        bucket={gemini.fiveHour}
                        locale={locale}
                        isZh={isZh}
                        now={now}
                        resettingLabel={resettingLabel}
                        showResetRow={showResetRow}
                      />
                    ) : null}
                    {gemini.weekly ? (
                      <InlineQuotaMeter
                        colors={colors}
                        mutedColor={muted}
                        label={weeklyLabel}
                        bucket={gemini.weekly}
                        locale={locale}
                        isZh={isZh}
                        now={now}
                        resettingLabel={resettingLabel}
                        showResetRow={showResetRow}
                      />
                    ) : null}
                  </View>
                ) : null}
              </Pressable>

              {confirming ? (
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 12 + MARK_BOX + ROW_GAP,
                    paddingRight: 12,
                    paddingTop: 2,
                    paddingBottom: 6,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setPendingId(null);
                      close();
                      options.onSwitch(account, "now", toast, snapshot.turnId ?? null);
                    }}
                    style={({ hovered = false, pressed }: HoverState) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 10,
                      paddingVertical: compact ? 6 : 4,
                      borderRadius: 999,
                      backgroundColor:
                        hovered || pressed ? tint(colors.accent, 0.22) : tint(colors.accent, 0.14),
                    })}
                  >
                    <Icon name="Zap" size={12} color={colors.accent} />
                    <Text style={{ fontSize: FACTS_FONT_SIZE, fontWeight: "500", color: colors.accent }}>
                      {t("now")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setPendingId(null);
                      close();
                      options.onSwitch(account, "after-turn", toast);
                    }}
                    style={({ hovered = false, pressed }: HoverState) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 10,
                      paddingVertical: compact ? 6 : 4,
                      borderRadius: 999,
                      backgroundColor: hovered || pressed ? colors.surface2 : colors.surface1,
                    })}
                  >
                    <Icon name="Clock" size={12} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: FACTS_FONT_SIZE, fontWeight: "500", color: colors.foreground }}>
                      {t("after")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          );
        })}

        {snapshot.pendingAccountId && snapshot.pendingAccountId !== snapshot.currentAccountId && options.onCancelPending ? (
          <>
            <PopoverHairline theme={theme} marginVertical={4} />
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                close();
                options.onCancelPending?.(toast);
              }}
              style={({ hovered = false, pressed }: HoverState) => {
                const fill = rowActiveFill(hovered, pressed);
                return [rowBox({ compact }), fill === undefined ? undefined : { backgroundColor: colors[fill] }];
              }}
            >
              <View style={{ width: MARK_BOX, height: MARK_BOX, alignItems: "center", justifyContent: "center" }}>
                <Icon name="X" size={MARK_BOX} color={colors.statusWarning} />
              </View>
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: TITLE_FONT_SIZE,
                  fontWeight: "400",
                  color: colors.statusWarning,
                }}
              >
                {(() => {
                  const target = snapshot.accounts.find((entry) => entry.id === snapshot.pendingAccountId);
                  return t("cancelPendingSwitch", {
                    label: target ? displayLabel(target.label, t, target.kind) : snapshot.pendingAccountId,
                  });
                })()}
              </Text>
            </Pressable>
          </>
        ) : null}

        {snapshot.accounts.length > 0 ? <PopoverHairline theme={theme} marginVertical={4} /> : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("manage")}
          onPress={() => {
            close();
            options.onManage();
          }}
          style={({ hovered = false, pressed }: HoverState) => {
            const fill = rowActiveFill(hovered, pressed);
            return [rowBox({ compact }), fill === undefined ? undefined : { backgroundColor: colors[fill] }];
          }}
        >
          <View style={{ width: MARK_BOX, height: MARK_BOX, alignItems: "center", justifyContent: "center" }}>
            <Icon name="Settings2" size={MARK_BOX} color={colors.foregroundMuted} />
          </View>
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: TITLE_FONT_SIZE,
              fontWeight: "400",
              color: colors.foreground,
            }}
          >
            {t("manage")}
          </Text>
        </Pressable>
      </View>
    );
  };
}
