import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsRow, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  getOrchestratorRpc,
  setOrchestratorRpc,
  type AccountSummary,
  type ModelFamily,
  type OrchestratorState,
} from "../../shared/antigravity/contracts";
import { displayLabel, joinList } from "./labels";
import { errorMessage, useAntigravityTranslation } from "./messages";
import { font, space, type Colors } from "./theme";
import { Button, Callout, Muted } from "./ui";

const DEFAULT_VALUE = "__default__";
const INHERIT_VALUE = "__inherit__";
export const ORCHESTRATOR_QUERY_KEY = ["antigravity-accounts", "orchestrator"] as const;

/** "Gemini 4 Carbon (High)" -> "Carbon High". */
export function shortModelLabel(label: string): string {
  return label
    .replace(/^Gemini\s+4\s+/i, "")
    .replace(/^Gemini\s+/i, "")
    .replace(/^Claude\s+/i, "")
    .replace(/\s*\(([^()]+)\)\s*$/, " $1")
    .trim();
}

export interface OrchestratorPreset {
  id: "default" | "quality" | "balanced";
  planner: string | null;
  executor: string | null;
}

function pickVariant(
  families: readonly ModelFamily[],
  familyIds: readonly string[],
  efforts: readonly string[],
): string | null {
  for (const id of familyIds) {
    const family = families.find((entry) => entry.id === id);
    if (!family?.variants.length) continue;
    for (const effort of efforts) {
      const variant = family.variants.find((item) => item.id.endsWith(`-${effort}`));
      if (variant) return variant.label;
    }
    return family.variants[family.variants.length - 1]!.label;
  }
  return null;
}

/** Derives quick presets from the models the user's accounts can actually run. */
export function resolvePresets(state: OrchestratorState): OrchestratorPreset[] {
  const qualityPlanner = pickVariant(state.planners, ["gemini-4-neon", "claude-opus-5-5", "gemini-4-carbon"], ["xhigh", "max", "high"]);
  const qualityExecutor = pickVariant(state.executors, ["gemini-4-hydrogen", "claude-sonnet-5-5"], ["xhigh", "high"]);
  const balancedPlanner = pickVariant(state.planners, ["gemini-4-carbon", "gemini-4-neon", "gemini-4-argon"], ["high", "medium"]);
  const balancedExecutor = pickVariant(state.executors, ["gemini-4-hydrogen", "claude-sonnet-5-5"], ["high", "medium"]);
  const presets: OrchestratorPreset[] = [{ id: "default", planner: null, executor: null }];
  if (qualityPlanner || qualityExecutor) {
    presets.push({ id: "quality", planner: qualityPlanner, executor: qualityExecutor });
  }
  if (
    (balancedPlanner || balancedExecutor) &&
    (balancedPlanner !== qualityPlanner || balancedExecutor !== qualityExecutor)
  ) {
    presets.push({ id: "balanced", planner: balancedPlanner, executor: balancedExecutor });
  }
  return presets;
}

const PREFERRED_EFFORT_ORDER = ["high", "medium", "xhigh", "max", "low", "minimal"] as const;

function variantEffortKey(variant: ModelFamily["variants"][number]): string {
  const fromLabel = variant.effort.trim().toLowerCase();
  if (fromLabel) return fromLabel;
  const fromId = /-(minimal|low|medium|high|xhigh|max)$/i.exec(variant.id)?.[1]?.toLowerCase();
  return fromId ?? "";
}

export function findFamilySelection(
  families: readonly ModelFamily[],
  value: string,
): { family: ModelFamily; variant: ModelFamily["variants"][number] } | null {
  if (value === DEFAULT_VALUE || value === INHERIT_VALUE) return null;
  for (const family of families) {
    const variant = family.variants.find((item) => item.label === value);
    if (variant) return { family, variant };
  }
  return null;
}

export function pickVariantForFamily(family: ModelFamily, preferredEffort?: string | null): string {
  if (family.variants.length <= 1) return family.variants[0]?.label ?? "";
  const target = preferredEffort?.trim().toLowerCase();
  if (target) {
    const exact = family.variants.find((variant) => variantEffortKey(variant) === target);
    if (exact) return exact.label;
  }
  for (const effort of PREFERRED_EFFORT_ORDER) {
    const match = family.variants.find((variant) => variantEffortKey(variant) === effort);
    if (match) return match.label;
  }
  return family.variants[family.variants.length - 1]!.label;
}

export function familyOptions(
  families: readonly ModelFamily[],
  currentValue: string,
  defaultLabel: string,
  inheritLabel?: string,
): Array<{ value: string; label: string }> {
  const items: Array<{ value: string; label: string }> = [
    ...(inheritLabel ? [{ value: INHERIT_VALUE, label: inheritLabel }] : []),
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...families.map((family) => ({
      value: family.id,
      label: family.variants.length === 1 ? family.variants[0]!.label : family.label,
    })),
  ];
  if (
    currentValue !== DEFAULT_VALUE &&
    currentValue !== INHERIT_VALUE &&
    !findFamilySelection(families, currentValue)
  ) {
    items.push({ value: currentValue, label: currentValue });
  }
  return items;
}

function OrchestratorRoleSelector({
  colors,
  label,
  effortLabel,
  hint,
  value,
  families,
  defaultLabel,
  inheritLabel,
  disabled,
  onChange,
}: {
  colors: Colors;
  label: string;
  effortLabel: string;
  hint?: string;
  value: string;
  families: readonly ModelFamily[];
  defaultLabel: string;
  inheritLabel?: string;
  disabled?: boolean;
  onChange(value: string): void;
}) {
  const selection = findFamilySelection(families, value);
  const selectedFamilyValue = selection ? selection.family.id : value;
  const selectOptions = useMemo(
    () => familyOptions(families, value, defaultLabel, inheritLabel),
    [families, value, defaultLabel, inheritLabel],
  );
  const handleFamilyChange = (nextFamilyId: string) => {
    if (nextFamilyId === DEFAULT_VALUE || nextFamilyId === INHERIT_VALUE) {
      onChange(nextFamilyId);
      return;
    }
    const family = families.find((entry) => entry.id === nextFamilyId);
    if (!family) {
      onChange(nextFamilyId);
      return;
    }
    const previousEffort = selection ? variantEffortKey(selection.variant) : null;
    const nextVariantLabel = pickVariantForFamily(family, previousEffort);
    if (nextVariantLabel) onChange(nextVariantLabel);
  };

  return (
    <>
      <SettingsSelect
        label={label}
        hint={hint}
        value={selectedFamilyValue}
        options={selectOptions}
        onValueChange={handleFamilyChange}
        disabled={disabled}
      />
      {selection && selection.family.variants.length > 1 ? (
        <SettingsRow label={effortLabel}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {selection.family.variants.map((variant) => {
              const active = variant.label === selection.variant.label;
              return (
                <Button
                  key={variant.id}
                  colors={colors}
                  size="sm"
                  variant={active ? "primary" : "secondary"}
                  label={variant.effort || variant.label}
                  disabled={disabled}
                  onPress={() => onChange(variant.label)}
                />
              );
            })}
          </View>
        </SettingsRow>
      ) : null}
    </>
  );
}

function filterFamiliesForAccount(
  families: readonly ModelFamily[],
  accountId: string,
  accountVariants: readonly string[] | undefined,
): ModelFamily[] {
  if (accountVariants && accountVariants.length > 0) {
    const allowed = new Set(accountVariants);
    return families
      .map((family) => ({
        ...family,
        variants: family.variants.filter((variant) => allowed.has(variant.label)),
      }))
      .filter((family) => family.variants.length > 0);
  }
  const byFamily = families.filter((family) => family.accounts.includes(accountId));
  return byFamily.length ? byFamily : [...families];
}

/** Accounts among `accounts` that cannot run the family of `label`. */
function missingOn(
  label: string | null,
  families: readonly ModelFamily[],
  accounts: readonly AccountSummary[],
  t: (key: "systemName") => string,
): string[] {
  if (!label) return [];
  const family = families.find((entry) => entry.variants.some((variant) => variant.label === label));
  if (!family) return [];
  return accounts
    .filter(
      (account) =>
        account.usable &&
        account.status === "signed-in" &&
        account.supportedModels !== null &&
        !family.accounts.includes(account.id),
    )
    .map((account) => displayLabel(account.label, t, account.kind));
}

/** Planner and executor rows for the console's settings card. */
export function OrchestratorRows({
  colors,
  accounts,
  onChange,
}: {
  colors: Colors;
  accounts: readonly AccountSummary[];
  onChange(state: OrchestratorState): void;
}) {
  const { t, locale } = useAntigravityTranslation();
  const toast = useToast();
  const cache = useQueryClient();
  const read = useRpc(getOrchestratorRpc);
  const save = useRpc(setOrchestratorRpc);
  const [retrying, setRetrying] = useState(false);
  const query = useQuery({ queryKey: ORCHESTRATOR_QUERY_KEY, queryFn: () => read({}), staleTime: 60_000 });
  const state = query.data;

  if (query.isError && !state) {
    return (
      <SettingsRow label={t("orchestrator.settingsPlanner")} hint={errorMessage(query.error)}>
        <Button
          colors={colors}
          size="sm"
          icon="RefreshCw"
          label={t("retry")}
          loading={query.isFetching}
          onPress={() => void query.refetch()}
        />
      </SettingsRow>
    );
  }
  if (!state) return null;
  if (!state.planners.length && !state.executors.length) {
    if (!state.error) return null;
    return (
      <SettingsRow label={t("orchestrator.settingsPlanner")} hint={state.error}>
        <Button
          colors={colors}
          size="sm"
          icon="RefreshCw"
          label={t("retry")}
          loading={retrying}
          onPress={() => {
            setRetrying(true);
            void read({ refresh: true })
              .then((next) => {
                cache.setQueryData(ORCHESTRATOR_QUERY_KEY, next);
                void cache.invalidateQueries({
                  queryKey: ORCHESTRATOR_QUERY_KEY,
                  predicate: (entry) => entry.queryKey.length > ORCHESTRATOR_QUERY_KEY.length,
                });
                onChange(next);
              })
              .catch((reason: unknown) => toast.error(errorMessage(reason)))
              .finally(() => setRetrying(false));
          }}
        />
      </SettingsRow>
    );
  }

  const change = (patch: { planner?: string | null; executor?: string | null }) => {
    void save(patch)
      .then(({ state: next }) => {
        cache.setQueryData(ORCHESTRATOR_QUERY_KEY, next);
        void cache.invalidateQueries({
          queryKey: ORCHESTRATOR_QUERY_KEY,
          predicate: (entry) => entry.queryKey.length > ORCHESTRATOR_QUERY_KEY.length,
        });
        onChange(next);
        toast.show(t("orchestrator.applied.none"), { durationMs: 2500 });
      })
      .catch((reason: unknown) => toast.error(errorMessage(reason)));
  };
  const plannerMissing = missingOn(state.planner, state.planners, accounts, t);
  const executorMissing = missingOn(state.executor, state.executors, accounts, t);
  const presets = resolvePresets(state);

  return (
    <>
      {state.planners.length ? (
        <OrchestratorRoleSelector
          colors={colors}
          label={t("orchestrator.settingsPlanner")}
          effortLabel={t("orchestrator.plannerEffort")}
          hint={
            plannerMissing.length
              ? t("orchestrator.missingOn", { accounts: joinList(plannerMissing, locale) })
              : undefined
          }
          value={state.planner ?? DEFAULT_VALUE}
          families={state.planners}
          defaultLabel={t("orchestrator.default")}
          onChange={(value) => change({ planner: value === DEFAULT_VALUE ? null : value })}
        />
      ) : null}
      {state.executors.length ? (
        <OrchestratorRoleSelector
          colors={colors}
          label={t("orchestrator.settingsExecutor")}
          effortLabel={t("orchestrator.executorEffort")}
          hint={
            executorMissing.length
              ? t("orchestrator.missingOn", { accounts: joinList(executorMissing, locale) })
              : undefined
          }
          value={state.executor ?? DEFAULT_VALUE}
          families={state.executors}
          defaultLabel={t("orchestrator.default")}
          onChange={(value) => change({ executor: value === DEFAULT_VALUE ? null : value })}
        />
      ) : null}
      {presets.length > 1 ? (
        <SettingsRow label={t("orchestrator.presets")}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {presets.map((preset) => {
              const active = state.planner === preset.planner && state.executor === preset.executor;
              const labelKey =
                preset.id === "quality"
                  ? "orchestrator.presetQuality"
                  : preset.id === "balanced"
                    ? "orchestrator.presetBalanced"
                    : "orchestrator.presetDefault";
              return (
                <Button
                  key={preset.id}
                  colors={colors}
                  size="sm"
                  variant={active ? "primary" : "secondary"}
                  label={t(labelKey)}
                  onPress={() => change({ planner: preset.planner, executor: preset.executor })}
                />
              );
            })}
          </View>
        </SettingsRow>
      ) : null}
    </>
  );
}

/** Modal to configure an optional per-account Orchestrator override for a profile account. */
export function AccountOrchestratorDialog({
  colors,
  account,
  onSaved,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  onSaved(state: OrchestratorState): void;
  onClose(): void;
}) {
  const { t } = useAntigravityTranslation();
  const toast = useToast();
  const cache = useQueryClient();
  const read = useRpc(getOrchestratorRpc);
  const save = useRpc(setOrchestratorRpc);
  const accountQueryKey = useMemo(() => [...ORCHESTRATOR_QUERY_KEY, account.id] as const, [account.id]);
  const query = useQuery({
    queryKey: accountQueryKey,
    queryFn: () => read({ accountId: account.id }),
    staleTime: 60_000,
  });
  const state = query.data;
  const label = displayLabel(account.label, t, account.kind);

  const [mode, setMode] = useState<"inherit" | "custom">(account.orchestratorOverride ? "custom" : "inherit");
  const initialRoleValue = (value: string | null | undefined) =>
    value === undefined ? INHERIT_VALUE : value === null ? DEFAULT_VALUE : value;
  const [planner, setPlanner] = useState<string>(initialRoleValue(account.orchestratorOverride?.planner));
  const [executor, setExecutor] = useState<string>(initialRoleValue(account.orchestratorOverride?.executor));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seededAccountRef = useRef<string | null>(account.orchestratorOverride ? account.id : null);

  const accountVariants = state?.accountVariants?.[account.id];
  const plannerList = useMemo(
    () => filterFamiliesForAccount(state?.planners ?? [], account.id, accountVariants),
    [state?.planners, account.id, accountVariants],
  );
  const executorList = useMemo(
    () => filterFamiliesForAccount(state?.executors ?? [], account.id, accountVariants),
    [state?.executors, account.id, accountVariants],
  );

  useEffect(() => {
    if (!state || mode !== "custom") return;
    const hasLabel = (list: readonly ModelFamily[], target: string | null) =>
      Boolean(target && list.some((family) => family.variants.some((variant) => variant.label === target)));
    if (seededAccountRef.current !== account.id) {
      seededAccountRef.current = account.id;
      if (!account.orchestratorOverride) {
        setPlanner(INHERIT_VALUE);
        setExecutor(INHERIT_VALUE);
        return;
      }
    }
    if (planner !== DEFAULT_VALUE && planner !== INHERIT_VALUE && plannerList.length > 0 && !hasLabel(plannerList, planner)) {
      setPlanner(DEFAULT_VALUE);
    }
    if (executor !== DEFAULT_VALUE && executor !== INHERIT_VALUE && executorList.length > 0 && !hasLabel(executorList, executor)) {
      setExecutor(DEFAULT_VALUE);
    }
  }, [account.id, account.orchestratorOverride, state, mode, plannerList, executorList, planner, executor]);

  const effectivePlanner =
    mode === "inherit"
      ? (state?.planner ?? null)
      : planner === INHERIT_VALUE
        ? (state?.planner ?? null)
        : planner === DEFAULT_VALUE
          ? null
          : planner;
  const effectiveExecutor =
    mode === "inherit"
      ? (state?.executor ?? null)
      : executor === INHERIT_VALUE
        ? (state?.executor ?? null)
        : executor === DEFAULT_VALUE
          ? null
          : executor;

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const bothInherited = mode === "inherit" || (planner === INHERIT_VALUE && executor === INHERIT_VALUE);
      const payload = bothInherited
        ? { accountId: account.id, inheritGlobal: true }
        : {
            accountId: account.id,
            replaceOverride: true,
            ...(planner !== INHERIT_VALUE ? { planner: planner === DEFAULT_VALUE ? null : planner } : {}),
            ...(executor !== INHERIT_VALUE ? { executor: executor === DEFAULT_VALUE ? null : executor } : {}),
          };
      const result = await save(payload);
      cache.setQueryData(accountQueryKey, result.state);
      void cache.invalidateQueries({ queryKey: ORCHESTRATOR_QUERY_KEY, exact: true });
      onSaved(result.state);
      toast.show(t("dialog.overrideSaved", { label }), { variant: "success" });
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={t("dialog.overrideTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button
            colors={colors}
            size="sm"
            variant={mode === "inherit" ? "primary" : "secondary"}
            label={t("dialog.overrideInherit")}
            disabled={busy}
            onPress={() => setMode("inherit")}
          />
          <Button
            colors={colors}
            size="sm"
            variant={mode === "custom" ? "primary" : "secondary"}
            label={t("dialog.overrideCustom")}
            disabled={busy}
            onPress={() => setMode("custom")}
          />
        </View>

        {mode === "custom" && state ? (
          <View style={{ gap: space.sm }}>
            {plannerList.length ? (
              <OrchestratorRoleSelector
                colors={colors}
                label={t("orchestrator.planner")}
                effortLabel={t("orchestrator.plannerEffort")}
                value={planner}
                families={plannerList}
                defaultLabel={t("orchestrator.default")}
                inheritLabel={t("orchestrator.inheritRole", { model: state.planner ?? t("orchestrator.default") })}
                onChange={setPlanner}
                disabled={busy}
              />
            ) : null}
            {executorList.length ? (
              <OrchestratorRoleSelector
                colors={colors}
                label={t("orchestrator.executor")}
                effortLabel={t("orchestrator.executorEffort")}
                value={executor}
                families={executorList}
                defaultLabel={t("orchestrator.default")}
                inheritLabel={t("orchestrator.inheritRole", { model: state.executor ?? t("orchestrator.default") })}
                onChange={setExecutor}
                disabled={busy}
              />
            ) : null}
          </View>
        ) : mode === "custom" && query.isLoading ? (
          <Muted colors={colors}>{t("loading")}</Muted>
        ) : mode === "custom" && query.error ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={errorMessage(query.error)} />
        ) : null}

        {state ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="Workflow"
            title={t("orchestrator.effectivePreview", {
              scope:
                mode === "inherit" || (planner === INHERIT_VALUE && executor === INHERIT_VALUE)
                  ? t("dialog.overrideInherit")
                  : t("dialog.overrideCustom"),
            })}
          >
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {t("orchestrator.slashCurrent", {
                planner: effectivePlanner ?? t("orchestrator.default"),
                executor: effectiveExecutor ?? t("orchestrator.default"),
              })}
            </Text>
          </Callout>
        ) : null}

        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button colors={colors} variant="primary" label={t("dialog.save")} loading={busy} onPress={() => void submit()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}
