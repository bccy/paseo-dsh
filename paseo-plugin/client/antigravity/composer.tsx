import { useComposer, type PluginComposer } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import {
  ACCOUNT_METADATA_KEY,
  AUTO_ACCOUNT_ID,
  SYSTEM_ACCOUNT_ID,
  isAntigravityProvider,
} from "../../shared/antigravity/contracts";
import {
  accountSupportsModel,
  activeCooldownForModel,
  compactQuotaSummary,
  pickBestLocal,
} from "./accountQuota";
import { displayLabel, shortPlan } from "./labels";
import { useAntigravityTranslation } from "./messages";
import { useAccounts } from "./useAccounts";

const WORKSPACE_OR_GLOBAL_DEFAULT = "__default__";

function DraftAccount({ composer }: { composer: PluginComposer }) {
  const { data } = useAccounts();
  const { t, locale } = useAntigravityTranslation();
  const selected = composer.agent.metadata[ACCOUNT_METADATA_KEY];
  const accounts = data?.accounts ?? [];
  const hasSelected =
    typeof selected === "string" &&
    (selected === AUTO_ACCOUNT_ID || accounts.some((account) => account.id === selected));
  const hasWorkspaceDefaults =
    composer.context === "draft" && Object.keys(data?.workspaceDefaults ?? {}).length > 0;
  const configuredDefault =
    !data || data.defaultAccountId === AUTO_ACCOUNT_ID
      ? null
      : accounts.find((account) => account.id === data.defaultAccountId);
  const effectiveDefaultId = !data
    ? SYSTEM_ACCOUNT_ID
    : configuredDefault && (!configuredDefault.usable || configuredDefault.status === "signed-out")
      ? (accounts.find((account) => account.id === SYSTEM_ACCOUNT_ID && account.usable)?.id ?? data.defaultAccountId)
      : data.defaultAccountId;
  const draftModel = composer.agent.model ?? null;
  // Offer usable accounts that are not known to be signed out (keep the currently selected one visible if already picked).
  const selectable = accounts.filter(
    (account) => account.usable && (account.status !== "signed-out" || account.id === (hasSelected ? selected : effectiveDefaultId)),
  );
  const candidates = selectable.length > 0 ? selectable : accounts.filter((account) => account.usable);
  const fallbackTarget = hasWorkspaceDefaults
    ? WORKSPACE_OR_GLOBAL_DEFAULT
    : effectiveDefaultId === AUTO_ACCOUNT_ID || candidates.some((account) => account.id === effectiveDefaultId)
      ? effectiveDefaultId
      : (candidates[0]?.id ?? AUTO_ACCOUNT_ID);
  const rawActive = hasSelected ? selected : fallbackTarget;
  const activeValue =
    rawActive === WORKSPACE_OR_GLOBAL_DEFAULT ||
    rawActive === AUTO_ACCOUNT_ID ||
    candidates.some((account) => account.id === rawActive)
      ? rawActive
      : fallbackTarget;

  // Sync draft metadata when a previously chosen account was removed or isolated so UI and payload never diverge.
  useEffect(() => {
    if (!data || typeof selected !== "string") return;
    const stillValid = selected === AUTO_ACCOUNT_ID || candidates.some((account) => account.id === selected);
    if (!stillValid) {
      void composer.setMetadata({
        [ACCOUNT_METADATA_KEY]: activeValue === WORKSPACE_OR_GLOBAL_DEFAULT ? null : activeValue,
      });
    }
  }, [data, selected, candidates, activeValue, composer]);

  if (!data) return null;
  const recommendedAuto = pickBestLocal(accounts, draftModel, data.fallback.strategy);
  const recommendedName = recommendedAuto ? displayLabel(recommendedAuto.label, t, recommendedAuto.kind) : null;

  const options = [
    ...(hasWorkspaceDefaults
      ? [
          {
            value: WORKSPACE_OR_GLOBAL_DEFAULT,
            label: t("composerWorkspaceDefault"),
            description: t("composerWorkspaceDefaultDesc"),
          },
        ]
      : []),
    {
      value: AUTO_ACCOUNT_ID,
      label: t("autoRouting.label"),
      description: recommendedName
        ? t("autoRouting.currentBest", { account: recommendedName })
        : t("autoRouting.description"),
    },
    ...candidates.map((account) => {
      const email = account.kind === "profile" && account.status === "signed-out" ? null : account.email;
      const baseLabel = displayLabel(account.label, t, account.kind);
      const plan = shortPlan(account.plan, baseLabel);
      const quotaText = compactQuotaSummary(account, draftModel, locale, Date.now(), { includeReset: true });
      const unsupported = draftModel ? accountSupportsModel(account, draftModel) === false : false;
      const cooling = Boolean(activeCooldownForModel(account, draftModel));
      const statusText = unsupported
        ? t("modelUnsupported")
        : cooling
          ? t("coolingShort")
          : (quotaText ?? t(`status.${account.status}`));
      return {
        value: account.id,
        label: account.note ? `${baseLabel} · ${account.note}` : baseLabel,
        description: t("composerDescription", {
          detail: [email ?? t(`kind.${account.kind}`), plan].filter(Boolean).join(" · "),
          status: statusText,
        }),
      };
    }),
  ];
  return (
    <Select
      title={t("account")}
      icon="UserRound"
      value={activeValue}
      options={options}
      // An explicit value keeps that choice even when the global default changes later.
      onValueChange={({ value }) =>
        composer.setMetadata({
          [ACCOUNT_METADATA_KEY]: value === WORKSPACE_OR_GLOBAL_DEFAULT ? null : value,
        })
      }
    />
  );
}

/** Account picker for drafts and the New workspace composer; running agents use the pill. */
export function ComposerAccount() {
  const composer = useComposer();
  if (composer.context === "agent" || !isAntigravityProvider(composer.agent.provider)) return null;
  return <DraftAccount composer={composer} />;
}
