import {
  useRpc,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  SYSTEM_ACCOUNT_ID,
  refreshAccountsRpc,
  setDefaultAccountRpc,
  type AccountSummary,
  type DefaultAccountId,
  type QuotaBucket,
  type QuotaGroup,
} from "../../shared/antigravity/contracts";
import { percent, relative } from "./format";
import { displayLabel } from "./labels";
import { antigravityLogoSvg } from "./logo";
import { errorMessage, useAntigravityTranslation } from "./messages";
import { font, radius, remainingTone, space, tabular, tint, toneColor, type Colors } from "./theme";
import { Badge, Bar, Button, Divider, IconButton, Muted } from "./ui";
import { useAccounts } from "./useAccounts";

// Geometry follows the other footer rows (host status, built-in usage summary).
const FONT_SIZE = 12;
const ICON_SIZE = 14;
const SIDEBAR_LOGO = { svg: antigravityLogoSvg("sidebar") };
const POPOVER_LOGO = { svg: antigravityLogoSvg("popover") };

export interface QuotaSidebarItemOptions {
  readonly consoleScreenId: string;
  readonly onOpenAntigravity: () => void;
  readonly visible: boolean;
}

export type QuotaSidebarItemProps = PluginSidebarItemProps & QuotaSidebarItemOptions;

/** The quota group the sidebar summarizes: Gemini when present, else the first group. */
function primaryGroup(groups: readonly QuotaGroup[]): QuotaGroup | null {
  return groups.find((group) => /gemini/i.test(group.name) && !/argon/i.test(group.name)) ?? groups[0] ?? null;
}

function bucketFor(group: QuotaGroup | null, window: string): QuotaBucket | null {
  return group?.buckets.find((bucket) => bucket.window.trim().toLowerCase() === window && !bucket.disabled) ?? null;
}

function isWindowDisabled(group: QuotaGroup | null, window: string): boolean {
  if (!group) return false;
  const matching = group.buckets.filter((bucket) => bucket.window.trim().toLowerCase() === window);
  return matching.length > 0 && matching.every((bucket) => bucket.disabled);
}

function Meter({ colors, label, bucket, locale }: { colors: Colors; label: string; bucket: QuotaBucket | null; locale: string }) {
  const fraction = bucket?.remainingFraction ?? null;
  const tone = remainingTone(fraction);
  const warn = tone === "warning" || tone === "danger";
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={{ fontSize: FONT_SIZE, fontWeight: "600", color: colors.foregroundMuted }}>{label}</Text>
      <View style={{ flex: 1, minWidth: 16 }}>
        <Bar colors={colors} fraction={fraction ?? 0} tone={fraction === null ? "neutral" : tone} height={6} />
      </View>
      <Text
        numberOfLines={1}
        style={{
          fontSize: FONT_SIZE,
          ...tabular,
          width: 34,
          textAlign: "right",
          color: warn ? (tone === "danger" ? colors.statusDanger : colors.statusWarning) : colors.foreground,
        }}
      >
        {fraction === null ? "—" : percent(fraction, locale)}
      </Text>
    </View>
  );
}

function PopoverMeter({
  colors,
  label,
  bucket,
  now,
  locale,
}: {
  colors: Colors;
  label: string;
  bucket: QuotaBucket | null;
  now: number;
  locale: string;
}) {
  const { t } = useAntigravityTranslation();
  const fraction = bucket?.remainingFraction ?? null;
  const tone = remainingTone(fraction);
  const warn = tone === "warning" || tone === "danger";
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
        <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted }}>{label}</Text>
        <View style={{ flex: 1 }} />
        <Text
          numberOfLines={1}
          style={{
            ...font.caption,
            ...tabular,
            fontWeight: "600",
            color: warn ? toneColor(colors, tone) : colors.foreground,
          }}
        >
          {fraction === null ? "—" : percent(fraction, locale)}
        </Text>
      </View>
      <Bar colors={colors} fraction={fraction ?? 0} tone={fraction === null ? "neutral" : tone} height={5} />
      <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 14, color: colors.foregroundMuted }}>
        {bucket?.resetTime && !bucket.disabled
          ? Date.parse(bucket.resetTime) <= now
            ? t("resetting")
            : t("resets", { time: relative(bucket.resetTime, now, locale) })
          : "\u00a0"}
      </Text>
    </View>
  );
}

function PopoverAccountRow({
  account,
  colors,
  isSelectedDefault,
  isResolvedAuto,
  now,
  locale,
  busy,
  onSelectDefault,
}: {
  account: AccountSummary;
  colors: Colors;
  isSelectedDefault: boolean;
  isResolvedAuto: boolean;
  now: number;
  locale: string;
  busy: boolean;
  onSelectDefault(): void;
}) {
  const { t } = useAntigravityTranslation();
  const name = displayLabel(account.label, t, account.kind);
  const group = account.quota ? primaryGroup(account.quota) : null;
  const fiveHour = bucketFor(group, "5h");
  const weekly = bucketFor(group, "weekly");
  const activeCooldowns = account.cooldowns.filter((entry) => Date.parse(entry.until) > now);
  const geminiCooling = activeCooldowns.some((entry) => entry.pool === "all" || entry.pool === "gemini");
  const signedIn = account.status === "signed-in";

  return (
    <View
      style={{
        padding: space.sm + 2,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: isSelectedDefault || isResolvedAuto ? tint(colors.accent, 0.45) : colors.border,
        backgroundColor: isSelectedDefault || isResolvedAuto ? tint(colors.accent, 0.05) : colors.surface1,
        gap: space.xs + 2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: !account.usable
              ? colors.statusWarning
              : signedIn
                ? geminiCooling
                  ? colors.statusWarning
                  : colors.statusSuccess
                : colors.foregroundMuted,
          }}
        />
        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
          {name}
        </Text>
        {account.note ? (
          <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flexShrink: 2 }}>
            · {account.note}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {isResolvedAuto ? (
          <Badge colors={colors} label={t("autoRouting.short")} tone="accent" />
        ) : isSelectedDefault ? (
          <Badge colors={colors} label={t("badgeDefault")} tone="accent" icon="Star" />
        ) : account.usable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("action.makeDefault")}
            disabled={busy}
            onPress={onSelectDefault}
            style={(state) => ({
              paddingHorizontal: space.xs + 2,
              height: 22,
              borderRadius: radius.pill,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor:
                (state as { hovered?: boolean }).hovered || state.pressed
                  ? tint(colors.foreground, 0.08)
                  : tint(colors.foreground, 0.04),
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Icon name="Star" size={11} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 11, fontWeight: "500", color: colors.foregroundMuted }}>
              {t("sidebar.setDefault")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {signedIn && group ? (
        <View style={{ flexDirection: "row", gap: space.md }}>
          <PopoverMeter colors={colors} label="5H" bucket={fiveHour} now={now} locale={locale} />
          <PopoverMeter colors={colors} label="7D" bucket={weekly} now={now} locale={locale} />
        </View>
      ) : (
        <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
          {!account.usable ? t("callout.unusableTitle") : t(`status.${account.status}`)}
        </Text>
      )}
      {activeCooldowns.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {activeCooldowns.map((entry) => (
            <Badge
              key={entry.pool}
              colors={colors}
              tone="warning"
              icon="Clock"
              label={t("badgeCooldown", {
                pool: t(`cooldownPool.${entry.pool}`),
                time: relative(entry.until, now, locale),
              })}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function makeQuotaPopover(consoleScreenId: string, onOpenAntigravity: () => void) {
  return function QuotaPopover({ theme, layout, close, openScreen }: PluginPopoverProps) {
    const { colors } = theme;
    const { t, locale } = useAntigravityTranslation();
    const toast = useToast();
    const { data, accept } = useAccounts();
    const refresh = useRpc(refreshAccountsRpc);
    const setDefault = useRpc(setDefaultAccountRpc);
    const [refreshing, setRefreshing] = useState(false);
    const [switching, setSwitching] = useState(false);
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
      const timer = setInterval(() => setNow(Date.now()), 30_000);
      return () => clearInterval(timer);
    }, []);

    const accounts = data?.accounts ?? [];
    const signedInCount = accounts.filter((entry) => entry.usable && entry.status === "signed-in").length;
    const isAuto = data?.defaultAccountId === AUTO_ACCOUNT_ID;

    async function chooseDefault(accountId: DefaultAccountId) {
      if (switching) return;
      setSwitching(true);
      try {
        accept(await setDefault({ accountId }));
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        setSwitching(false);
      }
    }

    return (
      <View style={{ width: layout.compact ? "100%" : 344, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon icon={POPOVER_LOGO} size={18} color={colors.foreground} />
          <Text numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flex: 1 }}>
            {t("title")}
          </Text>
          <IconButton
            colors={colors}
            icon="RefreshCw"
            label={t("refreshAll")}
            loading={refreshing}
            onPress={() => {
              setRefreshing(true);
              void refresh({})
                .then(accept)
                .catch((reason: unknown) => toast.error(errorMessage(reason)))
                .finally(() => setRefreshing(false));
            }}
          />
          <Button
            colors={colors}
            size="sm"
            variant="secondary"
            icon="ExternalLink"
            label={t("sidebar.openConsole")}
            onPress={() => {
              close();
              onOpenAntigravity();
              openScreen({ screenId: consoleScreenId, params: { tab: "antigravity" } });
            }}
          />
        </View>

        {data ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <Muted colors={colors} small>
              {t("sidebar.signedInSummary", { signedIn: signedInCount, total: accounts.length })}
            </Muted>
            <View style={{ flex: 1 }} />
            <Pressable
              accessibilityRole="button"
              disabled={switching}
              onPress={() => {
                const fallbackTarget =
                  data.resolvedDefaultAccountId ??
                  accounts.find((entry) => entry.usable && entry.status === "signed-in")?.id ??
                  accounts.find((entry) => entry.usable)?.id ??
                  SYSTEM_ACCOUNT_ID;
                void chooseDefault((isAuto ? fallbackTarget : AUTO_ACCOUNT_ID) as DefaultAccountId);
              }}
              style={(state) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                height: 24,
                paddingHorizontal: space.sm,
                borderRadius: radius.pill,
                backgroundColor: isAuto
                  ? tint(colors.accent, 0.16)
                  : (state as { hovered?: boolean }).hovered
                    ? tint(colors.foreground, 0.08)
                    : tint(colors.foreground, 0.05),
              })}
            >
              <Icon name="Sparkles" size={12} color={isAuto ? colors.accent : colors.foregroundMuted} />
              <Text style={{ ...font.caption, fontWeight: "500", color: isAuto ? colors.accent : colors.foregroundMuted }}>
                {isAuto ? t("sidebar.autoOn") : t("sidebar.autoOff")}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <Divider colors={colors} />

        {accounts.length === 0 ? (
          <Muted colors={colors}>{t("loading")}</Muted>
        ) : (
          // PluginPopoverSurface already wraps popover content in a host ScrollView
          // (BottomSheetScrollView on compact, FloatingScrollView on wide).
          <View style={{ gap: space.sm }}>
            {accounts.map((account) => (
              <PopoverAccountRow
                key={account.id}
                account={account}
                colors={colors}
                isSelectedDefault={!isAuto && data?.defaultAccountId === account.id}
                isResolvedAuto={isAuto && data?.resolvedDefaultAccountId === account.id}
                now={now}
                locale={locale}
                busy={switching}
                onSelectDefault={() => void chooseDefault(account.id as DefaultAccountId)}
              />
            ))}
          </View>
        )}
      </View>
    );
  };
}

function QuotaSidebarItemBody({
  theme,
  currentScreen,
  openScreen,
  openPopover,
  consoleScreenId,
  onOpenAntigravity,
}: Omit<QuotaSidebarItemProps, "visible">) {
  const { colors } = theme;
  const { t, locale } = useAntigravityTranslation();
  const { data } = useAccounts();
  const onOpenRef = useRef(onOpenAntigravity);
  onOpenRef.current = onOpenAntigravity;
  const Popover = useMemo(
    () => makeQuotaPopover(consoleScreenId, () => onOpenRef.current()),
    [consoleScreenId],
  );
  const targetId = data?.resolvedDefaultAccountId ?? data?.defaultAccountId;
  const account = targetId ? data?.accounts.find((entry) => entry.id === targetId) : undefined;
  const group = account?.quota ? primaryGroup(account.quota) : null;
  const fiveHour = bucketFor(group, "5h");
  const weekly = bucketFor(group, "weekly");
  const fiveHourDisabled = isWindowDisabled(group, "5h");
  const weeklyDisabled = isWindowDisabled(group, "weekly");
  const hideFiveHour = fiveHourDisabled && !fiveHour && Boolean(weekly || !weeklyDisabled);
  const hideWeekly = weeklyDisabled && !weekly && Boolean(fiveHour);
  const hasQuota = fiveHour !== null || weekly !== null;

  // Hide cleanly when agy is not installed, there are no added profile accounts, and no quota is present.
  if (data && !data.agyPath && data.accounts.length <= 1 && !hasQuota) {
    return null;
  }

  const accountUnhealthy = Boolean(account && (!account.usable || account.status === "signed-out"));
  const active =
    currentScreen?.screenId === consoleScreenId &&
    currentScreen?.params?.tab === "antigravity";
  const describe = (bucket: QuotaBucket | null, disabled: boolean) =>
    disabled
      ? t("off")
      : bucket?.remainingFraction === null || bucket?.remainingFraction === undefined
        ? "—"
        : percent(bucket.remainingFraction, locale);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("sidebar.label", {
        fiveHour: describe(fiveHour, fiveHourDisabled),
        weekly: describe(weekly, weeklyDisabled),
      })}
      onPress={() => {
        if (typeof openPopover === "function") {
          openPopover(Popover);
        } else {
          onOpenAntigravity();
          openScreen({ screenId: consoleScreenId, params: { tab: "antigravity" } });
        }
      }}
      style={(state) => ({
        width: "100%",
        minHeight: 28,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: active
          ? colors.surface2
          : (state as { hovered?: boolean }).hovered || state.pressed
            ? tint(colors.foreground, 0.05)
            : "transparent",
      })}
    >
      {accountUnhealthy ? (
        <Icon name="AlertTriangle" size={ICON_SIZE} color={colors.statusWarning} />
      ) : (
        <Icon icon={SIDEBAR_LOGO} size={ICON_SIZE} color={colors.foregroundMuted} />
      )}
      {!hideFiveHour ? <Meter colors={colors} label="5H" bucket={fiveHour} locale={locale} /> : null}
      {!hideWeekly ? <Meter colors={colors} label="7D" bucket={weekly} locale={locale} /> : null}
    </Pressable>
  );
}

/** Footer row: the default account's 5-hour and weekly quota left, as meters. Hidden when `!visible`. */
export function QuotaSidebarItem(props: QuotaSidebarItemProps) {
  if (!props.visible) return null;
  return <QuotaSidebarItemBody {...props} />;
}
