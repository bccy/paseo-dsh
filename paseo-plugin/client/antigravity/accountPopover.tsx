import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView as RNScrollView,
  Text,
  View,
  type PressableStateCallbackType,
  type ScrollView as NativeScrollView,
} from "react-native";
import type { AccountsState, AccountSummary, QuotaBucket, RefreshProgress } from "../../shared/antigravity/contracts";
import { isAppActiveNow, subscribeAppActive } from "../app-active";
import { tabular } from "../console-theme";
import {
  FACTS_FONT_SIZE,
  LIGHT_SURFACE_LUMINANCE,
  MARK_BOX,
  ROW_GAP,
  ROW_MARGIN_HORIZONTAL,
  TITLE_FONT_SIZE,
  popoverRootBox,
  relativeLuminance,
  rowActiveFill,
  rowBox,
} from "../jobs-popover-layout";
import { PopoverHairline } from "../popover-ui";
import { extractGeminiQuota, isBucketResetExpired, quotaPace, smartResetLabel } from "./accountQuota";
import { percent } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { geminiPlusSparkSvg, geminiSparkSvg } from "./logo";
import { errorMessage, useAntigravityTranslation } from "./messages";
import {
  SpeedPanel,
  readCachedTelemetry,
  writeCachedTelemetry,
  type SpeedExternalState,
  type SpeedPopoverOptions,
} from "./speedPopover";
import { remainingTone, tint, type Colors } from "./theme";
import { Bar } from "./ui";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

export interface AccountPopoverSnapshot {
  readonly accounts: readonly AccountSummary[];
  readonly currentAccountId: string;
  readonly pendingAccountId?: string | null;
  readonly running: boolean;
  readonly turnId?: string | null;
  readonly refreshing?: boolean;
  readonly refreshProgress?: RefreshProgress | null;
}

export interface AccountPopoverOptions {
  readonly agentId: string;
  readonly read: () => AccountPopoverSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly onSwitch: (account: AccountSummary, when: "now" | "after-turn", toast?: ToastApi, turnId?: string | null) => void;
  readonly onCancelPending?: (toast?: ToastApi) => void;
  readonly onRefreshAccount?: (account: AccountSummary, toast?: ToastApi) => Promise<AccountsState | null | void>;
  readonly onRefreshAll?: (toast?: ToastApi) => Promise<AccountsState | null | void>;
  readonly onManage: () => void;
  readonly onOpen?: () => void;
  readonly speed?: SpeedPopoverOptions;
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
  const lum = typeof colors.surface0 === "string" ? relativeLuminance(colors.surface0) : undefined;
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
  const pace = expired ? null : quotaPace(bucket, now);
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
        marker={pace?.timeLeft}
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
    const [tab, setTab] = useState<"accounts" | "speed">(() => "accounts");
    const [pagerWidth, setPagerWidth] = useState<number>(() => 0);
    const [accountsHeight, setAccountsHeight] = useState<number>(() => 0);
    const [pagerState] = useState(() => ({
      ref: null as NativeScrollView | null,
      scrollingTo: null as "accounts" | "speed" | null,
    }));
    const [refreshState] = useState(() => ({
      pendingAccounts: new Set<string>(),
      watchAccounts: new Set<string>(),
      pendingAll: false,
      watchAll: false,
    }));
    const [, setRefreshTick] = useState(() => 0);
    const bumpRefresh = () => setRefreshTick((value) => value + 1);
    const [speedState, setSpeedState] = useState<SpeedExternalState>(() => {
      const cached = options.speed ? readCachedTelemetry(options.speed.agentId) : null;
      return {
        telemetry: cached,
        loading: Boolean(options.speed && !cached),
        error: null,
        now: Date.now(),
      };
    });
    const { colors } = theme;
    const compact = layout.compact;
    const isZh = locale.toLowerCase().startsWith("zh");
    const fiveHourLabel = isZh ? "5小时" : "5h";
    const weeklyLabel = isZh ? "每周" : "7d";
    const lum = typeof colors.surface0 === "string" ? relativeLuminance(colors.surface0) : undefined;
    const isLight = lum !== undefined && lum > LIGHT_SURFACE_LUMINANCE;

    useEffect(() => {
      setSnapshot(options.read());
      options.onOpen?.();
      return options.subscribe(() => setSnapshot(options.read()));
    }, []);

    const notifyAccountRefreshDone = (list: readonly AccountSummary[], accountId: string) => {
      const target = list.find((entry) => entry.id === accountId);
      if (!target) return;
      const name = displayLabel(target.label, t, target.kind);
      if (target.status === "error") {
        toast.error(
          t("refreshAccountFailed", {
            label: name,
            detail: target.statusDetail || t("callout.errorTitle"),
          }),
        );
      } else {
        toast.show(t("refreshAccountDone", { label: name }), { variant: "success" });
      }
    };

    const notifyAllRefreshDone = (list: readonly AccountSummary[]) => {
      const failedCount = list.filter((entry) => entry.usable && entry.status === "error").length;
      if (failedCount > 0) {
        toast.show(t("refreshAllDoneWithErrors", { count: failedCount }), { variant: "warning" });
      } else {
        toast.show(t("refreshAllDone"), { variant: "success" });
      }
    };

    const progress = snapshot.refreshProgress ?? null;
    const activeRefreshIds = new Set(progress?.activeAccountIds ?? []);
    const serverRefreshingAll = Boolean(progress ? progress.all : snapshot.refreshing);
    const isRefreshingAll = refreshState.pendingAll || serverRefreshingAll;

    useEffect(() => {
      const liveActive = new Set(snapshot.refreshProgress?.activeAccountIds ?? []);
      const liveAll = Boolean(snapshot.refreshProgress ? snapshot.refreshProgress.all : snapshot.refreshing);
      for (const id of [...refreshState.watchAccounts]) {
        if (!refreshState.pendingAccounts.has(id) && !liveActive.has(id)) {
          refreshState.watchAccounts.delete(id);
          notifyAccountRefreshDone(snapshot.accounts, id);
        }
      }
      if (refreshState.watchAll && !refreshState.pendingAll && !liveAll) {
        refreshState.watchAll = false;
        notifyAllRefreshDone(snapshot.accounts);
      }
    }, [snapshot]);

    const handleRefreshAccount = (account: AccountSummary) => {
      if (!options.onRefreshAccount || !account.usable) return;
      if (refreshState.pendingAccounts.has(account.id) || activeRefreshIds.has(account.id)) return;
      refreshState.pendingAccounts.add(account.id);
      refreshState.watchAccounts.add(account.id);
      bumpRefresh();
      void options
        .onRefreshAccount(account, toast)
        .then((next) => {
          refreshState.pendingAccounts.delete(account.id);
          if (next) {
            const stillActive = (next.refreshProgress?.activeAccountIds ?? []).includes(account.id);
            if (!stillActive && refreshState.watchAccounts.delete(account.id)) {
              notifyAccountRefreshDone(next.accounts, account.id);
            }
          }
          bumpRefresh();
        })
        .catch((err: unknown) => {
          refreshState.pendingAccounts.delete(account.id);
          refreshState.watchAccounts.delete(account.id);
          bumpRefresh();
          toast.error(errorMessage(err));
        });
    };

    const handleRefreshAll = () => {
      if (!options.onRefreshAll || isRefreshingAll) return;
      refreshState.pendingAll = true;
      refreshState.watchAll = true;
      bumpRefresh();
      void options
        .onRefreshAll(toast)
        .then((next) => {
          refreshState.pendingAll = false;
          if (next) {
            const stillRunning = Boolean(next.refreshProgress ? next.refreshProgress.all : next.refreshing);
            if (!stillRunning && refreshState.watchAll) {
              refreshState.watchAll = false;
              notifyAllRefreshDone(next.accounts);
            }
          }
          bumpRefresh();
        })
        .catch((err: unknown) => {
          refreshState.pendingAll = false;
          refreshState.watchAll = false;
          bumpRefresh();
          toast.error(errorMessage(err));
        });
    };

    // Prefetch telemetry silently the moment the popover opens so switching to the
    // Speed & cache tab renders immediately with zero loading jump; poll every 5s
    // only while the Speed tab is active and the app is in foreground.
    useEffect(() => {
      const speed = options.speed;
      if (!speed) return;
      let alive = true;
      let timer: ReturnType<typeof setInterval> | null = null;

      const load = async () => {
        try {
          const data = await speed.fetchTelemetry();
          if (!alive) return;
          if (data) writeCachedTelemetry(speed.agentId, data);
          setSpeedState({ telemetry: data, loading: false, error: null, now: Date.now() });
        } catch (err) {
          if (!alive) return;
          setSpeedState((prev) => ({
            telemetry: prev.telemetry,
            loading: false,
            error: errorMessage(err),
            now: Date.now(),
          }));
        }
      };

      const startTimer = () => {
        if (timer !== null || tab !== "speed") return;
        timer = setInterval(() => {
          void load();
        }, 5_000);
      };
      const stopTimer = () => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };

      void load();
      if (tab === "speed" && isAppActiveNow()) startTimer();
      const unsub =
        tab === "speed"
          ? subscribeAppActive((active) => {
              if (!alive) return;
              if (active) {
                void load();
                startTimer();
              } else {
                stopTimer();
              }
            })
          : null;

      return () => {
        alive = false;
        stopTimer();
        unsub?.();
      };
    }, [tab]);

    const root = { ...popoverRootBox(), paddingBottom: 6 };
    const muted = extraMutedColor(colors);
    const now = Date.now();
    const resettingLabel = t("resetting");

    const selectTab = (next: "accounts" | "speed") => {
      setTab(next);
      if (pagerWidth > 0 && pagerState.ref) {
        pagerState.scrollingTo = next;
        pagerState.ref.scrollTo({ x: next === "speed" ? pagerWidth : 0, animated: true });
      }
    };

    const tabBar = options.speed ? (
      <View
        style={{
          flexDirection: "row",
          gap: 3,
          marginHorizontal: 10,
          marginTop: 4,
          marginBottom: 6,
          padding: 3,
          borderRadius: 10,
          backgroundColor: tint(colors.foreground, isLight ? 0.05 : 0.06),
          borderWidth: 1,
          borderColor: tint(colors.border, 0.6),
        }}
      >
        {(
          [
            { key: "accounts", icon: "UserRound", label: isZh ? "账号" : "Accounts" },
            { key: "speed", icon: "Gauge", label: isZh ? "速度与缓存" : "Speed & cache" },
          ] as const
        ).map((item) => {
          const active = tab === item.key;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => selectTab(item.key)}
              style={({ hovered = false, pressed }: HoverState) => ({
                flex: 1,
                height: compact ? 34 : 30,
                borderRadius: 7,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                paddingHorizontal: 8,
                backgroundColor: active
                  ? isLight
                    ? colors.surface0
                    : tint(colors.foreground, 0.11)
                  : hovered || pressed
                    ? tint(colors.foreground, 0.04)
                    : "transparent",
                borderWidth: active ? 1 : 0,
                borderColor: active ? tint(colors.border, isLight ? 0.85 : 0.45) : "transparent",
              })}
            >
              <Icon
                name={item.icon}
                size={13}
                color={active ? colors.foreground : colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12.5,
                  lineHeight: 16,
                  fontWeight: active ? "600" : "500",
                  color: active ? colors.foreground : colors.foregroundMuted,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    ) : null;

    const accountsBody = (
      <View
        onLayout={(event) => {
          const measured = Math.round(event.nativeEvent.layout.height);
          if (measured > 0) {
            setAccountsHeight((prev) => (Math.abs(prev - measured) > 2 ? measured : prev));
          }
        }}
      >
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
          const canRefresh = Boolean(options.onRefreshAccount && account.usable);
          const accountRefreshing =
            refreshState.pendingAccounts.has(account.id) || activeRefreshIds.has(account.id);
          const refreshBtnSize = compact ? 28 : 24;

          return (
            <View key={account.id}>
              <View style={{ position: "relative" }}>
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
                        justifyContent: gemini ? "flex-start" : "center",
                        gap: gemini ? 6 : 0,
                        paddingVertical: compact ? (gemini ? 10 : 10) : gemini ? 8 : 6,
                        opacity: unavailable ? 0.55 : 1,
                      },
                      fill === undefined ? undefined : { backgroundColor: colors[fill] },
                    ];
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: ROW_GAP,
                      paddingRight: options.onRefreshAccount ? refreshBtnSize + 4 : 0,
                    }}
                  >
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
                      {accountRefreshing ? (
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: FACTS_FONT_SIZE,
                            fontWeight: "500",
                            color: colors.accent,
                          }}
                        >
                          {t("refreshing")}
                        </Text>
                      ) : secondaryText ? (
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

                {options.onRefreshAccount ? (
                  <View
                    style={
                      gemini
                        ? { position: "absolute", right: 10, top: 6, zIndex: 2 }
                        : { position: "absolute", right: 10, top: 0, bottom: 0, justifyContent: "center", zIndex: 2 }
                    }
                  >
                    <Pressable
                      testID={`antigravity-popover-refresh-${account.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("action.refreshAccount", { label })}
                      accessibilityState={{ disabled: !canRefresh || accountRefreshing, busy: accountRefreshing }}
                      disabled={!canRefresh || accountRefreshing}
                      onPress={() => handleRefreshAccount(account)}
                      style={({ hovered = false, pressed }: HoverState) => ({
                        width: refreshBtnSize,
                        height: refreshBtnSize,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: !canRefresh ? 0.35 : 1,
                        backgroundColor:
                          hovered || pressed ? tint(colors.foreground, 0.08) : "transparent",
                      })}
                    >
                      {accountRefreshing && ActivityIndicator ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Icon
                          name="RefreshCw"
                          size={compact ? 14 : 13}
                          color={accountRefreshing ? colors.accent : colors.foregroundMuted}
                        />
                      )}
                    </Pressable>
                  </View>
                ) : null}
              </View>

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

        {options.onRefreshAll && snapshot.accounts.length > 0 ? (
          <>
            {isRefreshingAll && progress && progress.total > 0 ? (
              <View
                testID="antigravity-popover-refresh-progress"
                style={{ marginHorizontal: 12, marginTop: 2, marginBottom: 4 }}
              >
                <Bar
                  colors={colors}
                  fraction={progress.completed / progress.total}
                  tone="accent"
                  height={3}
                />
              </View>
            ) : null}
            <View
              testID="antigravity-popover-footer-actions"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                marginHorizontal: ROW_MARGIN_HORIZONTAL,
              }}
            >
              <Pressable
                testID="antigravity-popover-refresh-all"
                accessibilityRole="button"
                accessibilityLabel={t("refreshAllAccounts")}
                accessibilityState={{ disabled: isRefreshingAll, busy: isRefreshingAll }}
                disabled={isRefreshingAll}
                onPress={handleRefreshAll}
                style={({ hovered = false, pressed }: HoverState) => {
                  const fill = !isRefreshingAll ? rowActiveFill(hovered, pressed) : undefined;
                  return [
                    {
                      ...rowBox({ compact }),
                      flex: 1,
                      minWidth: 0,
                      marginHorizontal: 0,
                      justifyContent: "center",
                    },
                    fill === undefined ? undefined : { backgroundColor: colors[fill] },
                  ];
                }}
              >
                <View style={{ width: MARK_BOX, height: MARK_BOX, alignItems: "center", justifyContent: "center" }}>
                  {isRefreshingAll && ActivityIndicator ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : (
                    <Icon
                      name="RefreshCw"
                      size={MARK_BOX}
                      color={isRefreshingAll ? colors.accent : colors.foregroundMuted}
                    />
                  )}
                </View>
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: TITLE_FONT_SIZE,
                    fontWeight: isRefreshingAll ? "500" : "400",
                    color: isRefreshingAll ? colors.accent : colors.foreground,
                    flexShrink: 1,
                    ...(isRefreshingAll ? tabular : {}),
                  }}
                >
                  {isRefreshingAll
                    ? progress && progress.total > 0
                      ? t("refreshingShortProgress", { completed: progress.completed, total: progress.total })
                      : t("refreshing")
                    : t("refreshAllAccounts")}
                </Text>
              </Pressable>

              <View style={{ width: 1, height: 16, backgroundColor: tint(colors.border, 0.7) }} />

              <Pressable
                testID="antigravity-popover-manage"
                accessibilityRole="button"
                accessibilityLabel={t("manage")}
                onPress={() => {
                  close();
                  options.onManage();
                }}
                style={({ hovered = false, pressed }: HoverState) => {
                  const fill = rowActiveFill(hovered, pressed);
                  return [
                    {
                      ...rowBox({ compact }),
                      flex: 1,
                      minWidth: 0,
                      marginHorizontal: 0,
                      justifyContent: "center",
                    },
                    fill === undefined ? undefined : { backgroundColor: colors[fill] },
                  ];
                }}
              >
                <View style={{ width: MARK_BOX, height: MARK_BOX, alignItems: "center", justifyContent: "center" }}>
                  <Icon name="Settings2" size={MARK_BOX} color={colors.foregroundMuted} />
                </View>
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: TITLE_FONT_SIZE,
                    fontWeight: "400",
                    color: colors.foreground,
                    flexShrink: 1,
                  }}
                >
                  {t("manage")}
                </Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable
            testID="antigravity-popover-manage"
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
        )}
      </View>
    );

    const canSwipe = Boolean(options.speed && typeof RNScrollView !== "undefined" && pagerWidth > 0);

    return (
      <View
        style={root}
        onLayout={(event) => {
          const measuredW = Math.round(event.nativeEvent.layout.width);
          if (measuredW > 0) {
            setPagerWidth((prev) => (Math.abs(prev - measuredW) > 1 ? measuredW : prev));
          }
        }}
      >
        {tabBar}
        {canSwipe && options.speed ? (
          <RNScrollView
            ref={(node) => {
              pagerState.ref = node;
            }}
            horizontal
            pagingEnabled
            directionalLockEnabled
            nestedScrollEnabled
            bounces={false}
            showsHorizontalScrollIndicator={false}
            scrollEventThrottle={16}
            onScroll={(event) => {
              const x = event.nativeEvent.contentOffset.x;
              if (pagerWidth <= 0) return;
              if (pagerState.scrollingTo !== null) {
                const targetX = pagerState.scrollingTo === "speed" ? pagerWidth : 0;
                if (Math.abs(x - targetX) <= 2) pagerState.scrollingTo = null;
                return;
              }
              const nextTab = x >= pagerWidth * 0.5 ? "speed" : "accounts";
              setTab((prev) => (prev === nextTab ? prev : nextTab));
            }}
            onMomentumScrollEnd={(event) => {
              pagerState.scrollingTo = null;
              const x = event.nativeEvent.contentOffset.x;
              const nextTab = x >= pagerWidth * 0.5 ? "speed" : "accounts";
              setTab((prev) => (prev === nextTab ? prev : nextTab));
            }}
            onScrollEndDrag={(event) => {
              const vx = event.nativeEvent.velocity?.x ?? 0;
              if (Math.abs(vx) < 0.05) {
                pagerState.scrollingTo = null;
                const x = event.nativeEvent.contentOffset.x;
                const nextTab = x >= pagerWidth * 0.5 ? "speed" : "accounts";
                setTab((prev) => (prev === nextTab ? prev : nextTab));
              }
            }}
            style={{ width: pagerWidth }}
          >
            <View style={{ width: pagerWidth }}>{accountsBody}</View>
            <View
              style={
                accountsHeight > 0
                  ? { width: pagerWidth, height: accountsHeight, overflow: "hidden" }
                  : { width: pagerWidth, height: 1, overflow: "hidden", opacity: 0 }
              }
            >
              {accountsHeight > 0 ? (
                <SpeedPanel
                  theme={theme}
                  layout={layout}
                  close={close}
                  {...options.speed}
                  embedded
                  fixedHeight={accountsHeight}
                  externalState={speedState}
                />
              ) : null}
            </View>
          </RNScrollView>
        ) : tab === "speed" && options.speed ? (
          <SpeedPanel
            theme={theme}
            layout={layout}
            close={close}
            {...options.speed}
            embedded
            fixedHeight={accountsHeight > 0 ? accountsHeight : undefined}
            externalState={speedState}
          />
        ) : (
          accountsBody
        )}
      </View>
    );
  };
}
