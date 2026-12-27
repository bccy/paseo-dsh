import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsCard, SettingsRow, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  SYSTEM_ACCOUNT_ID,
  clearCooldownRpc,
  createAccountRpc,
  moveAccountRpc,
  refreshAccountsRpc,
  removeAccountRpc,
  renameAccountRpc,
  runQuotaKeepaliveRpc,
  setAccountOptionsRpc,
  setBackgroundRefreshRpc,
  setDefaultAccountRpc,
  setFallbackRpc,
  setQuotaKeepaliveRpc,
  signOutAccountRpc,
  type AccountSummary,
  type BackgroundRefreshMode,
  type DefaultAccountId,
  type FallbackStrategy,
  type KeepalivePool,
  type KeepaliveStaggerMode,
} from "../../shared/antigravity/contracts";
import { AccountCard, type CardAction } from "./AccountCard";
import { useAppActive } from "../app-active";
import type { AgentObservation } from "./agents";
import {
  AccountAgentsDialog,
  ConfirmRemove,
  ConfirmSignOut,
  NameDialog,
  NoteDialog,
  RecoverFilesDialog,
  RoutingPreviewDialog,
  WorkspaceDefaultsDialog,
} from "./dialogs";
import { relative } from "./format";
import { displayLabel } from "./labels";
import { errorMessage, useAntigravityTranslation } from "./messages";
import { AccountOrchestratorDialog, OrchestratorRows } from "./orchestrator";
import { SignIn } from "./signIn";
import { font, radius, space, tabular, tint, type Colors } from "./theme";
import { Bar, Button, Callout, Muted } from "./ui";
import { useAccounts } from "./useAccounts";

export interface AntigravityTabProps {
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly host: PluginSurfaceProps["host"];
  readonly navigation?: PluginSurfaceProps["navigation"];
  /** Optional content width provided by the unified console scroll container. */
  readonly width?: number;
  /** Optional compact override provided by the unified console shell. */
  readonly compact?: boolean;
}

type Dialog =
  | { kind: "add" }
  | { kind: "rename"; account: AccountSummary }
  | { kind: "editNote"; account: AccountSummary }
  | { kind: "remove"; account: AccountSummary }
  | { kind: "signOut"; account: AccountSummary }
  | { kind: "signIn"; account: AccountSummary }
  | { kind: "recoverFiles"; account: AccountSummary }
  | { kind: "manageAgents"; account: AccountSummary }
  | { kind: "orchestratorOverride"; account: AccountSummary }
  | { kind: "routingPreview" }
  | { kind: "workspaceDefaults" };

function SectionTitle({ colors, title, count }: { colors: Colors; title: string; count?: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
      <Text style={{ ...font.heading, color: colors.foreground }}>{title}</Text>
      {count !== undefined ? <Text style={{ ...font.small, color: colors.foregroundMuted }}>{count}</Text> : null}
    </View>
  );
}

function AddAccountCard({ colors, onAdd }: { colors: Colors; onAdd(): void }) {
  const { t } = useAntigravityTranslation();
  return (
    <View
      style={{
        flexGrow: 1,
        minHeight: 160,
        borderWidth: 1,
        borderStyle: "dashed",
        borderColor: colors.border,
        borderRadius: radius.lg,
        padding: space.xl,
        alignItems: "center",
        justifyContent: "center",
        gap: space.md,
      }}
    >
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tint(colors.accent, 0.14),
        }}
      >
        <Icon name="UserPlus" size={20} color={colors.accent} />
      </View>
      <Text style={{ ...font.heading, color: colors.foreground, textAlign: "center" }}>{t("empty.title")}</Text>
      <Button colors={colors} variant="primary" icon="Plus" label={t("add")} onPress={onAdd} />
    </View>
  );
}

function ManageAgentsDialogHost({
  colors,
  account,
  accounts,
  observation,
  onOpenAgent,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  accounts: readonly AccountSummary[];
  observation: AgentObservation;
  onOpenAgent?: (agentId: string) => void;
  onClose(): void;
}) {
  const members = useSyncExternalStore(observation.subscribe, observation.members);
  const filtered = useMemo(
    () => members.filter((member) => member.account === account.id),
    [members, account.id],
  );
  return (
    <AccountAgentsDialog
      colors={colors}
      account={account}
      accounts={accounts}
      agents={filtered}
      onOpenAgent={onOpenAgent}
      onClose={onClose}
    />
  );
}

/**
 * Embeddable Antigravity Accounts & Settings content for Tab 2 of the unified Console.
 * Renders directly inside the Console's outer scroll container (no inner `ScrollView`
 * and no duplicate Usage section).
 */
export function AntigravityTabContent({
  theme,
  layout,
  navigation,
  host,
  width: externalWidth,
  compact: externalCompact,
  observation,
}: AntigravityTabProps & { observation: AgentObservation }) {
  const { colors } = theme;
  const { t, locale } = useAntigravityTranslation();
  const toast = useToast();
  const { data, error, accept, refetch } = useAccounts();
  const counts = useSyncExternalStore(observation.subscribe, observation.counts);
  const create = useRpc(createAccountRpc);
  const refresh = useRpc(refreshAccountsRpc);
  const rename = useRpc(renameAccountRpc);
  const move = useRpc(moveAccountRpc);
  const setOptions = useRpc(setAccountOptionsRpc);
  const clearCooldown = useRpc(clearCooldownRpc);
  const remove = useRpc(removeAccountRpc);
  const setDefault = useRpc(setDefaultAccountRpc);
  const setFallback = useRpc(setFallbackRpc);
  const setBackgroundRefresh = useRpc(setBackgroundRefreshRpc);
  const setQuotaKeepalive = useRpc(setQuotaKeepaliveRpc);
  const runQuotaKeepalive = useRpc(runQuotaKeepaliveRpc);
  const signOut = useRpc(signOutAccountRpc);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, CardAction | null>>({});
  const [pendingRefreshIds, setPendingRefreshIds] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [runningKeepalive, setRunningKeepalive] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const dialogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchedRefreshAllRef = useRef(false);
  const watchedRefreshAccountsRef = useRef<Set<string>>(new Set());
  const appActive = useAppActive();

  useEffect(() => {
    return () => {
      if (dialogTimerRef.current) clearTimeout(dialogTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!appActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [appActive]);

  const contentWidth = externalWidth && externalWidth > 0 ? externalWidth : measuredWidth;
  const compact = externalCompact ?? (layout.compact || (contentWidth > 0 && contentWidth < 560));
  const useModalMenu = compact || Platform.OS !== "web";
  const openMenuRef = useRef<string | null>(null);
  openMenuRef.current = openMenuId;

  const openDialog = useCallback((next: Dialog, fromClosingModal = false) => {
    if (dialogTimerRef.current) {
      clearTimeout(dialogTimerRef.current);
      dialogTimerRef.current = null;
    }
    if (fromClosingModal && Platform.OS !== "web") {
      dialogTimerRef.current = setTimeout(() => {
        dialogTimerRef.current = null;
        setDialog(next);
      }, 180);
      return;
    }
    setDialog(next);
  }, []);

  const track = useCallback(
    async (accountId: string, action: CardAction, task: () => Promise<void>) => {
      setBusy((current) => ({ ...current, [accountId]: action }));
      try {
        await task();
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        setBusy((current) => ({ ...current, [accountId]: null }));
      }
    },
    [toast],
  );

  const refreshProgress = data?.refreshProgress;
  const serverRefreshingAll = Boolean(refreshProgress ? refreshProgress.all : data?.refreshing);
  const isRefreshingAll = refreshingAll || serverRefreshingAll;
  const activeRefreshIds = useMemo(
    () => new Set(refreshProgress?.activeAccountIds ?? []),
    [refreshProgress],
  );

  const notifyAccountRefreshDone = useCallback(
    (list: readonly AccountSummary[], accountId: string) => {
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
    },
    [toast, t],
  );

  const notifyAllRefreshDone = useCallback(
    (list: readonly AccountSummary[]) => {
      const failedCount = list.filter((entry) => entry.usable && entry.status === "error").length;
      if (failedCount > 0) {
        toast.show(t("refreshAllDoneWithErrors", { count: failedCount }), { variant: "warning" });
      } else {
        toast.show(t("refreshAllDone"), { variant: "success" });
      }
    },
    [toast, t],
  );

  useEffect(() => {
    if (!data) return;
    const liveActive = new Set(data.refreshProgress?.activeAccountIds ?? []);
    const liveAll = Boolean(data.refreshProgress ? data.refreshProgress.all : data.refreshing);
    for (const id of [...watchedRefreshAccountsRef.current]) {
      if (!pendingRefreshIds.has(id) && !liveActive.has(id)) {
        watchedRefreshAccountsRef.current.delete(id);
        notifyAccountRefreshDone(data.accounts, id);
      }
    }
    if (watchedRefreshAllRef.current && !refreshingAll && !liveAll) {
      watchedRefreshAllRef.current = false;
      notifyAllRefreshDone(data.accounts);
    }
  }, [data, pendingRefreshIds, refreshingAll, notifyAccountRefreshDone, notifyAllRefreshDone]);

  const onToggleMenu = useCallback((accountId: string) => {
    setOpenMenuId((current) => (current === accountId ? null : accountId));
  }, []);

  const onAction = useCallback(
    (account: AccountSummary, action: CardAction) => {
      const wasModalMenuOpen = Boolean(openMenuRef.current) && useModalMenu;
      setOpenMenuId(null);
      const input = { accountId: account.id };
      switch (action) {
        case "refresh": {
          if (!account.usable || pendingRefreshIds.has(account.id) || activeRefreshIds.has(account.id)) return;
          setPendingRefreshIds((prev) => {
            const next = new Set(prev);
            next.add(account.id);
            return next;
          });
          watchedRefreshAccountsRef.current.add(account.id);
          void refresh({ accountId: account.id, async: true })
            .then((next) => {
              accept(next);
              const stillActive = (next.refreshProgress?.activeAccountIds ?? []).includes(account.id);
              if (!stillActive && watchedRefreshAccountsRef.current.delete(account.id)) {
                notifyAccountRefreshDone(next.accounts, account.id);
              }
            })
            .catch((reason: unknown) => {
              watchedRefreshAccountsRef.current.delete(account.id);
              toast.error(errorMessage(reason));
            })
            .finally(() => {
              setPendingRefreshIds((prev) => {
                if (!prev.has(account.id)) return prev;
                const next = new Set(prev);
                next.delete(account.id);
                return next;
              });
            });
          return;
        }
        case "makeDefault":
          return void track(account.id, action, async () => {
            accept(await setDefault(input));
          });
        case "moveUp":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "up" }));
          });
        case "moveDown":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "down" }));
          });
        case "toggleFallback":
          return void track(account.id, action, async () => {
            accept(await setOptions({ accountId: account.id, fallbackEnabled: !account.fallbackEnabled }));
          });
        case "clearCooldown":
          return void track(account.id, action, async () => {
            accept(await clearCooldown(input));
            toast.show(t("cooldownCleared", { label: displayLabel(account.label, t, account.kind) }), { variant: "success" });
          });
        case "signOut":
          return openDialog({ kind: "signOut", account }, wasModalMenuOpen);
        case "rename":
          return openDialog({ kind: "rename", account }, wasModalMenuOpen);
        case "editNote":
          return openDialog({ kind: "editNote", account }, wasModalMenuOpen);
        case "remove":
          return openDialog({ kind: "remove", account }, wasModalMenuOpen);
        case "signIn":
          return openDialog({ kind: "signIn", account }, wasModalMenuOpen);
        case "recoverFiles":
          return openDialog({ kind: "recoverFiles", account }, wasModalMenuOpen);
        case "manageAgents":
          return openDialog({ kind: "manageAgents", account }, wasModalMenuOpen);
        case "orchestratorOverride":
          return openDialog({ kind: "orchestratorOverride", account }, wasModalMenuOpen);
      }
    },
    [
      useModalMenu,
      track,
      accept,
      refresh,
      setDefault,
      move,
      setOptions,
      clearCooldown,
      toast,
      t,
      openDialog,
      pendingRefreshIds,
      activeRefreshIds,
      notifyAccountRefreshDone,
    ],
  );

  const gap = compact ? space.md : space.lg;
  const columns = contentWidth >= 820 ? 2 : 1;
  const cardWidth = columns === 2 ? (contentWidth - gap) / 2 : contentWidth;
  const profiles = data?.accounts.filter((account) => account.kind === "profile") ?? [];
  const isAutoDefault = data?.defaultAccountId === AUTO_ACCOUNT_ID;
  const resolvedAutoAccount = data?.resolvedDefaultAccountId
    ? data.accounts.find((account) => account.id === data.resolvedDefaultAccountId)
    : undefined;
  const fallback = isAutoDefault
    ? resolvedAutoAccount
    : data?.accounts.find((account) => account.id === data.defaultAccountId);
  const defaultUnavailable =
    !isAutoDefault &&
    fallback &&
    fallback.kind === "profile" &&
    (!fallback.usable || fallback.status === "signed-out");
  // An odd number of cards leaves room for the add tile beside the last one.
  const showAddTile = data !== undefined && (profiles.length === 0 || (columns === 2 && data.accounts.length % 2 === 1));

  return (
    <View
      style={{
        width: "100%",
        gap: compact ? space.xl : space.xxl,
        zIndex: openMenuId && !useModalMenu ? 2 : 0,
      }}
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        setMeasuredWidth((prev) => (Math.abs(prev - nextWidth) < 1 ? prev : nextWidth));
      }}
    >
      {/* React Native Web gives each View its own stacking context (z-index: 0). Layer
          non-accessible dismiss Pressables at each ancestor so clicks outside the menu close
          it while menu items stay on top. */}
      {openMenuId && !useModalMenu ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("dialog.close")}
          onPress={() => setOpenMenuId(null)}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 15 }}
        />
      ) : null}

      {error ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="CircleAlert"
          title={error.message}
          action={<Button colors={colors} size="sm" label={t("retry")} onPress={() => void refetch()} />}
        />
      ) : null}

      {data && data.problems.length > 0 ? (
        <Callout colors={colors} tone="warning" icon="TriangleAlert" title={t("hostProblems")}>
          {data.problems.map((problem) => (
            <Muted key={problem} colors={colors}>
              {problem}
            </Muted>
          ))}
        </Callout>
      ) : null}

      {!data && !error ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.xl, alignSelf: "center" }}>
          <ActivityIndicator color={colors.accent} />
          <Muted colors={colors}>{t("loading")}</Muted>
        </View>
      ) : null}

      {data ? (
        <View style={{ gap: space.md, zIndex: openMenuId && !useModalMenu ? 20 : 0 }}>
          {openMenuId && !useModalMenu ? (
            <Pressable
              accessible={false}
              focusable={false}
              onPress={() => setOpenMenuId(null)}
              style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 50 }}
            />
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <SectionTitle colors={colors} title={t("accountsHeading")} count={data.accounts.length} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Button
                colors={colors}
                size={compact ? "sm" : "md"}
                variant="secondary"
                icon="RefreshCw"
                label={
                  isRefreshingAll
                    ? refreshProgress && refreshProgress.total > 0
                      ? compact
                        ? `${refreshProgress.completed}/${refreshProgress.total}`
                        : t("refreshingProgress", {
                            completed: refreshProgress.completed,
                            total: refreshProgress.total,
                          })
                      : compact
                        ? ""
                        : t("refreshingAll")
                    : compact
                      ? ""
                      : t("refreshAll")
                }
                accessibilityLabel={t("refreshAll")}
                loading={isRefreshingAll}
                onPress={() => {
                  if (isRefreshingAll) return;
                  setOpenMenuId(null);
                  setRefreshingAll(true);
                  watchedRefreshAllRef.current = true;
                  void refresh({ async: true })
                    .then((next) => {
                      accept(next);
                      const stillRunning = Boolean(next.refreshProgress ? next.refreshProgress.all : next.refreshing);
                      if (!stillRunning && watchedRefreshAllRef.current) {
                        watchedRefreshAllRef.current = false;
                        notifyAllRefreshDone(next.accounts);
                      }
                    })
                    .catch((reason: unknown) => {
                      watchedRefreshAllRef.current = false;
                      toast.error(errorMessage(reason));
                    })
                    .finally(() => setRefreshingAll(false));
                }}
              />
              <Button
                colors={colors}
                size={compact ? "sm" : "md"}
                variant="primary"
                icon="Plus"
                label={compact ? "" : t("add")}
                accessibilityLabel={t("add")}
                onPress={() => {
                  setOpenMenuId(null);
                  setDialog({ kind: "add" });
                }}
              />
            </View>
          </View>
          {isRefreshingAll ? (
            <View
              testID="antigravity-refresh-progress-banner"
              style={{
                borderWidth: 1,
                borderColor: tint(colors.accent, 0.28),
                backgroundColor: tint(colors.accent, 0.08),
                borderRadius: radius.md,
                paddingHorizontal: space.md,
                paddingVertical: space.sm + 2,
                gap: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text
                  numberOfLines={1}
                  style={{ ...font.small, fontWeight: "500", color: colors.foreground, flex: 1 }}
                >
                  {(() => {
                    const base =
                      refreshProgress && refreshProgress.total > 0
                        ? t("refreshingProgress", {
                            completed: refreshProgress.completed,
                            total: refreshProgress.total,
                          })
                        : t("refreshingAll");
                    const activeNames = (refreshProgress?.activeAccountIds ?? [])
                      .map((id) => data.accounts.find((entry) => entry.id === id))
                      .filter((entry): entry is AccountSummary => Boolean(entry))
                      .map((entry) => displayLabel(entry.label, t, entry.kind));
                    return activeNames.length > 0 ? `${base} · ${activeNames.join(" / ")}` : base;
                  })()}
                </Text>
                {refreshProgress && refreshProgress.total > 0 ? (
                  <Text style={{ ...font.caption, ...tabular, fontWeight: "600", color: colors.accent }}>
                    {`${refreshProgress.completed}/${refreshProgress.total}`}
                  </Text>
                ) : null}
              </View>
              {refreshProgress && refreshProgress.total > 0 ? (
                <Bar
                  colors={colors}
                  fraction={refreshProgress.completed / refreshProgress.total}
                  tone="accent"
                  height={4}
                />
              ) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap, zIndex: openMenuId && !useModalMenu ? 60 : 0 }}>
            {openMenuId && !useModalMenu ? (
              <Pressable
                accessible={false}
                focusable={false}
                onPress={() => setOpenMenuId(null)}
                style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 500 }}
              />
            ) : null}
            {data.accounts.map((account, index) => {
              const isOpen = openMenuId === account.id;
              return (
                <View
                  key={account.id}
                  style={{
                    width: cardWidth || "100%",
                    alignSelf: "stretch",
                    zIndex: isOpen ? 1000 : data.accounts.length - index,
                  }}
                >
                  <AccountCard
                    account={account}
                    colors={colors}
                    count={counts ? (counts.get(account.id) ?? 0) : undefined}
                    now={now}
                    busy={busy[account.id] ?? null}
                    refreshing={pendingRefreshIds.has(account.id) || activeRefreshIds.has(account.id)}
                    compact={compact}
                    canMoveUp={index > 0}
                    canMoveDown={index < data.accounts.length - 1}
                    menuOpen={isOpen}
                    onToggleMenu={onToggleMenu}
                    onAction={onAction}
                  />
                </View>
              );
            })}
            {showAddTile ? (
              <View style={{ width: cardWidth || "100%", alignSelf: "stretch" }}>
                <AddAccountCard colors={colors} onAdd={() => setDialog({ kind: "add" })} />
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      {data ? (
        <View style={{ gap: space.md }}>
          <SectionTitle colors={colors} title={t("settingsHeading")} />
          <SettingsCard>
            <SettingsSelect
              label={t("overview.default")}
              hint={
                isAutoDefault
                  ? resolvedAutoAccount
                    ? t("autoRouting.currentBest", {
                        account: displayLabel(resolvedAutoAccount.label, t, resolvedAutoAccount.kind),
                      })
                    : t("autoRouting.noEligible")
                  : undefined
              }
              value={data.defaultAccountId}
              options={[
                { value: AUTO_ACCOUNT_ID, label: t("autoRouting.label") },
                ...data.accounts
                  .filter((account) => account.usable || account.id === data.defaultAccountId)
                  .map((account) => {
                    const base = displayLabel(account.label, t, account.kind);
                    return { value: account.id, label: account.note ? `${base} · ${account.note}` : base };
                  }),
              ]}
              onValueChange={(accountId) => {
                void setDefault({ accountId: accountId as DefaultAccountId })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            <SettingsSwitch
              label={t("settings.fallback")}
              value={data.fallback.enabled}
              onValueChange={(enabled) => {
                void setFallback({ enabled })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            <SettingsSelect
              label={t("settings.retries")}
              disabled={!data.fallback.enabled}
              value={String(data.fallback.retries)}
              options={[0, 1, 2, 3].map((count) => ({
                value: String(count),
                label: count === 0 ? t("settings.retryNone") : t("settings.retryCount", { count }),
              }))}
              onValueChange={(value) => {
                void setFallback({ retries: Number(value) })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            <SettingsSelect
              label={t("settings.strategy")}
              disabled={!data.fallback.enabled && !isAutoDefault}
              value={data.fallback.strategy}
              options={[
                { value: "order", label: t("settings.strategyOrder") },
                { value: "quota", label: t("settings.strategyQuota") },
                { value: "reset", label: t("settings.strategyReset") },
              ]}
              onValueChange={(value) => {
                void setFallback({ strategy: value as FallbackStrategy })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            <SettingsSelect
              label={t("preemptive.label")}
              hint={t("preemptive.hint")}
              disabled={!data.fallback.enabled}
              value={String(data.fallback.preemptiveThreshold)}
              options={[
                { value: "0", label: t("preemptive.off") },
                { value: "0.05", label: t("preemptive.threshold", { percent: 5 }) },
                { value: "0.1", label: t("preemptive.threshold", { percent: 10 }) },
                { value: "0.15", label: t("preemptive.threshold", { percent: 15 }) },
                { value: "0.2", label: t("preemptive.threshold", { percent: 20 }) },
              ]}
              onValueChange={(value) => {
                void setFallback({ preemptiveThreshold: Number(value) })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            <SettingsSelect
              label={t("settings.backgroundRefresh")}
              hint={t("settings.backgroundRefreshHint")}
              value={data.backgroundRefresh}
              options={[
                { value: "all", label: t("settings.backgroundRefreshAll") },
                { value: "active", label: t("settings.backgroundRefreshActive") },
                { value: "manual", label: t("settings.backgroundRefreshManual") },
              ]}
              onValueChange={(value) => {
                void setBackgroundRefresh({ mode: value as BackgroundRefreshMode })
                  .then(accept)
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
            {(() => {
              const keepalive = data.quotaKeepalive ?? {
                enabled: false,
                pools: ["gemini", "third-party"] as KeepalivePool[],
                autoClean: true,
                stagger: "off" as KeepaliveStaggerMode,
              };
              const keepaliveStatus = data.quotaKeepaliveStatus;
              const isKeepaliveRunning = runningKeepalive || keepaliveStatus?.running === true;
              const hasGemini = keepalive.pools.includes("gemini");
              const hasThirdParty = keepalive.pools.includes("third-party");
              const poolSelection =
                hasGemini && hasThirdParty ? "both" : hasThirdParty ? "third-party" : "gemini";
              const staggerSelection: KeepaliveStaggerMode = keepalive.stagger ?? "off";
              const lastAttempt = keepaliveStatus?.recentAttempts[0] ?? null;
              const progress = keepaliveStatus?.progress ?? null;
              const deferredList = keepaliveStatus?.deferred ?? [];
              const nextDeferred = deferredList[0] ?? null;
              const deferredText =
                keepalive.enabled && nextDeferred
                  ? deferredList.length > 1
                    ? t("settings.quotaKeepaliveDeferredMore", {
                        label: displayLabel(
                          nextDeferred.label,
                          t,
                          nextDeferred.accountId === SYSTEM_ACCOUNT_ID ? "system" : "profile",
                        ),
                        pool: t(`cooldownPool.${nextDeferred.pool}`),
                        time: relative(nextDeferred.scheduledAt, now, locale),
                        more: deferredList.length - 1,
                      })
                    : t("settings.quotaKeepaliveDeferred", {
                        label: displayLabel(
                          nextDeferred.label,
                          t,
                          nextDeferred.accountId === SYSTEM_ACCOUNT_ID ? "system" : "profile",
                        ),
                        pool: t(`cooldownPool.${nextDeferred.pool}`),
                        time: relative(nextDeferred.scheduledAt, now, locale),
                      })
                  : null;
              const nextCheckText =
                keepalive.enabled && keepaliveStatus?.nextCheckAt
                  ? t("settings.quotaKeepaliveNextCheck", {
                      time: relative(keepaliveStatus.nextCheckAt, now, locale),
                    })
                  : null;
              let progressText: string | null = null;
              if (isKeepaliveRunning) {
                if (progress) {
                  const accountLabel = displayLabel(
                    progress.label,
                    t,
                    progress.accountId === SYSTEM_ACCOUNT_ID ? "system" : "profile",
                  );
                  const poolLabel = progress.pool ? t(`cooldownPool.${progress.pool}`) : null;
                  const params = {
                    label: accountLabel,
                    pool: poolLabel ?? "",
                    completed: progress.completed,
                    total: progress.total,
                  };
                  const base =
                    progress.stage === "pinging"
                      ? t("settings.quotaKeepaliveProgressPinging", params)
                      : progress.stage === "cleaning"
                        ? t("settings.quotaKeepaliveProgressCleaning", params)
                        : poolLabel
                          ? t("settings.quotaKeepaliveProgressCheckingPool", params)
                          : t("settings.quotaKeepaliveProgressRefreshing", params);
                  progressText =
                    progress.activeCount && progress.activeCount > 1
                      ? `${base} · ${t("settings.quotaKeepaliveProgressParallel", { count: progress.activeCount })}`
                      : base;
                } else {
                  progressText = t("settings.quotaKeepaliveRunning");
                }
              }
              let lastSummary: string | null = null;
              if (lastAttempt) {
                const accountLabel = displayLabel(
                  lastAttempt.label,
                  t,
                  lastAttempt.accountId === SYSTEM_ACCOUNT_ID ? "system" : "profile",
                );
                const poolLabel = t(`cooldownPool.${lastAttempt.pool}`);
                const timeText = relative(lastAttempt.at, now, locale);
                if (lastAttempt.status === "ok") {
                  lastSummary = lastAttempt.cleaned
                    ? t("settings.quotaKeepaliveLastOkCleaned", {
                        label: accountLabel,
                        pool: poolLabel,
                        time: timeText,
                      })
                    : t("settings.quotaKeepaliveLastOk", {
                        label: accountLabel,
                        pool: poolLabel,
                        time: timeText,
                      });
                } else {
                  lastSummary = t("settings.quotaKeepaliveLastFailed", {
                    label: accountLabel,
                    pool: poolLabel,
                    detail: lastAttempt.detail ?? t("settings.quotaKeepaliveUnknownError"),
                  });
                }
              }
              const runHint =
                progressText ||
                [deferredText, lastSummary, nextCheckText].filter(Boolean).join(" · ") ||
                t("settings.quotaKeepaliveRunHint");
              return (
                <>
                  <SettingsSwitch
                    label={t("settings.quotaKeepalive")}
                    hint={t("settings.quotaKeepaliveHint")}
                    value={keepalive.enabled}
                    onValueChange={(enabled) => {
                      void setQuotaKeepalive({ enabled })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                  <SettingsSelect
                    label={t("settings.quotaKeepalivePools")}
                    disabled={!keepalive.enabled}
                    value={poolSelection}
                    options={[
                      { value: "both", label: t("settings.quotaKeepalivePoolsBoth") },
                      { value: "gemini", label: t("settings.quotaKeepalivePoolsGemini") },
                      { value: "third-party", label: t("settings.quotaKeepalivePoolsThirdParty") },
                    ]}
                    onValueChange={(value) => {
                      const pools: KeepalivePool[] =
                        value === "both"
                          ? ["gemini", "third-party"]
                          : value === "third-party"
                            ? ["third-party"]
                            : ["gemini"];
                      void setQuotaKeepalive({ pools })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                  <SettingsSelect
                    label={t("settings.quotaKeepaliveStagger")}
                    hint={t("settings.quotaKeepaliveStaggerHint")}
                    disabled={!keepalive.enabled}
                    value={staggerSelection}
                    options={[
                      { value: "off", label: t("settings.quotaKeepaliveStaggerOff") },
                      { value: "weekly", label: t("settings.quotaKeepaliveStaggerWeekly") },
                      { value: "all", label: t("settings.quotaKeepaliveStaggerAll") },
                    ]}
                    onValueChange={(value) => {
                      const stagger: KeepaliveStaggerMode =
                        value === "all" || value === "weekly" ? value : "off";
                      void setQuotaKeepalive({ stagger })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                  <SettingsSwitch
                    label={t("settings.quotaKeepaliveAutoClean")}
                    hint={t("settings.quotaKeepaliveAutoCleanHint")}
                    disabled={!keepalive.enabled}
                    value={keepalive.autoClean}
                    onValueChange={(autoClean) => {
                      void setQuotaKeepalive({ autoClean })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                  <SettingsRow label={t("settings.quotaKeepaliveRun")} hint={runHint}>
                    <Button
                      colors={colors}
                      size="sm"
                      variant="secondary"
                      icon="Zap"
                      loading={isKeepaliveRunning}
                      disabled={!data.agyPath}
                      label={t("settings.quotaKeepaliveRunButton")}
                      onPress={() => {
                        setRunningKeepalive(true);
                        void runQuotaKeepalive({})
                          .then((result) => {
                            accept(result.state);
                            const failedCount = result.attempts.filter((a) => a.status === "failed").length;
                            if (result.triggered > 0 && failedCount === 0) {
                              toast.show(
                                t("settings.quotaKeepaliveRunDone", { count: result.triggered }),
                                { variant: "success" },
                              );
                            } else if (result.triggered > 0 && failedCount > 0) {
                              toast.show(
                                t("settings.quotaKeepaliveRunPartial", {
                                  ok: result.triggered,
                                  failed: failedCount,
                                }),
                                { variant: "warning" },
                              );
                            } else if (failedCount > 0) {
                              const firstDetail = result.attempts.find((a) => a.status === "failed")?.detail;
                              toast.error(
                                firstDetail || t("settings.quotaKeepaliveRunFailed", { count: failedCount }),
                              );
                            } else if ((result.state.quotaKeepaliveStatus?.deferred?.length ?? 0) > 0) {
                              toast.show(
                                t("settings.quotaKeepaliveRunDeferred", {
                                  count: result.state.quotaKeepaliveStatus?.deferred?.length ?? 0,
                                }),
                                { variant: "success" },
                              );
                            } else {
                              toast.show(t("settings.quotaKeepaliveRunNone"), { variant: "success" });
                            }
                          })
                          .catch((reason: unknown) => toast.error(errorMessage(reason)))
                          .finally(() => setRunningKeepalive(false));
                      }}
                    />
                  </SettingsRow>
                </>
              );
            })()}
            <SettingsRow
              label={t("workspaceDefaults.row")}
              hint={
                Object.keys(data.workspaceDefaults ?? {}).length > 0
                  ? t("workspaceDefaults.configured", {
                      count: Object.keys(data.workspaceDefaults ?? {}).length,
                    })
                  : t("workspaceDefaults.noneConfigured")
              }
            >
              <Button
                colors={colors}
                size="sm"
                variant="secondary"
                icon="FolderCog"
                label={t("workspaceDefaults.manage")}
                onPress={() => setDialog({ kind: "workspaceDefaults" })}
              />
            </SettingsRow>
            <SettingsRow label={t("routing.previewRow")} hint={t("routing.previewRowHint")}>
              <Button
                colors={colors}
                size="sm"
                variant="secondary"
                icon="GitBranch"
                label={t("routing.previewButton")}
                onPress={() => setDialog({ kind: "routingPreview" })}
              />
            </SettingsRow>
            <OrchestratorRows colors={colors} accounts={data.accounts} />
            <SettingsRow label={t("overview.cli")} hint={data.agyPath ?? undefined}>
              <Text style={{ ...font.small, color: data.agyPath ? colors.foreground : colors.statusWarning }}>
                {data.agyPath ? t("overview.cliValue", { version: data.agyVersion ?? "?" }) : t("overview.cliMissing")}
              </Text>
            </SettingsRow>
          </SettingsCard>
          {defaultUnavailable && fallback ? (
            <Callout
              colors={colors}
              tone="warning"
              icon="TriangleAlert"
              title={t("overview.defaultUnavailable", { label: displayLabel(fallback.label, t, fallback.kind) })}
            />
          ) : null}
        </View>
      ) : null}

      {dialog?.kind === "add" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.addTitle")}
          initial=""
          confirmLabel={t("dialog.continue")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            const result = await create({ label });
            accept(result.state);
            if (Platform.OS !== "web") {
              setDialog(null);
              openDialog({ kind: "signIn", account: result.account }, true);
            } else {
              setDialog({ kind: "signIn", account: result.account });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.renameTitle")}
          initial={displayLabel(dialog.account.label, t, dialog.account.kind)}
          confirmLabel={t("dialog.save")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            accept(await rename({ accountId: dialog.account.id, label }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "editNote" ? (
        <NoteDialog
          colors={colors}
          account={dialog.account}
          onClose={() => setDialog(null)}
          onSubmit={async (note) => {
            accept(await setOptions({ accountId: dialog.account.id, note }));
            setDialog(null);
            toast.show(note ? t("note.saved") : t("note.cleared"), { variant: "success" });
          }}
        />
      ) : null}
      {dialog?.kind === "remove" ? (
        <ConfirmRemove
          colors={colors}
          accountId={dialog.account.id}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          onMigrateFirst={() => {
            const target = dialog.account;
            openDialog({ kind: "manageAgents", account: target }, Platform.OS !== "web");
          }}
          onClose={() => setDialog(null)}
          onConfirm={async (force) => {
            const { state, moved } = await remove({ accountId: dialog.account.id, ...(force ? { force: true } : {}) });
            accept(state);
            setDialog(null);
            if (moved) {
              toast.show(t("dialog.removedMoved", { count: moved.items.length, folder: moved.folder }), {
                variant: "success",
                durationMs: 8000,
              });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "signOut" ? (
        <ConfirmSignOut
          colors={colors}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          activeCount={counts?.get(dialog.account.id) ?? 0}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            accept(await signOut({ accountId: dialog.account.id }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "routingPreview" ? (
        <RoutingPreviewDialog colors={colors} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "workspaceDefaults" && data ? (
        <WorkspaceDefaultsDialog
          colors={colors}
          accounts={data.accounts}
          workspaceDefaults={data.workspaceDefaults ?? {}}
          onUpdated={accept}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "signIn" ? (
        <SignIn key={dialog.account.id} account={dialog.account} colors={colors} accept={accept} close={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "recoverFiles" ? (
        <RecoverFilesDialog colors={colors} account={dialog.account} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "manageAgents" && data ? (
        <ManageAgentsDialogHost
          colors={colors}
          account={dialog.account}
          accounts={data.accounts}
          observation={observation}
          onOpenAgent={
            navigation?.openAgent
              ? (agentId) => navigation.openAgent({ agentId, serverId: host.id })
              : undefined
          }
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "orchestratorOverride" ? (
        <AccountOrchestratorDialog
          colors={colors}
          account={dialog.account}
          onSaved={() => {
            void refetch();
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </View>
  );
}
