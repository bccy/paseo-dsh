import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  SYSTEM_ACCOUNT_ID,
  isAntigravityProvider,
  isOrchestratorModel,
  type ModelFamily,
  type OrchestratorChoice,
  type OrchestratorState,
} from "../../shared/antigravity/contracts";
import type { AccountService } from "./accounts";
import { NEEDS_SIGN_IN, requireProbeCommandEnv, runAgy } from "./agy";
import { REAL_CLI_DIR, REAL_SETTINGS_FILE, paseoHome, profileHome, resolveAgy } from "./paths";
import type { PaseoApi } from "./types";

/**
 * agy 1.5.14 runs its Orchestrator models as a planner that hands the plan to an executor. Which
 * models play those roles comes from `"orchestrator": { "planner", "executor" }` in agy's
 * settings.json (values are model labels such as `Gemini 4 Carbon (High)`), not from the
 * Orchestrator model's own name. A planner the account cannot run falls back to agy's default.
 */
const SETTINGS_FILE = REAL_SETTINGS_FILE;

/** Preferred display order for known model families in each role; unknown catalog families remain selectable dynamically. */
export const PLANNER_FAMILIES = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "claude-opus-5-5"];
export const EXECUTOR_FAMILIES = ["gemini-4-hydrogen", "gemini-4-neon", "claude-sonnet-5-5"];

const MODEL_EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];
const LABEL_EFFORT = /^(.*?)\s*\(([^()]+)\)\s*$/;
const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_CONCURRENCY = 3;

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]!);
    }
  });
  await Promise.all(workers);
}

interface CatalogModel {
  id: string;
  label: string;
}

interface Catalog {
  models: CatalogModel[];
  fetchedAt: number;
  /** The sign-in the list belongs to; another Google account on the same profile lists anew. */
  identity: string;
}

/** After a failed `agy models`, wait this long before trying the account again. */
const FAILURE_BACKOFF_MS = 2 * 60_000;

type SettingsJson = Record<string, unknown> & { orchestrator?: Record<string, unknown> };

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function readSettingsJson(): Promise<SettingsJson> {
  let raw: string;
  try {
    raw = await fs.readFile(SETTINGS_FILE, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw error;
  }
  const text = stripBom(raw).trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${SETTINGS_FILE} does not hold a JSON object`);
  }
  return parsed as SettingsJson;
}

function orchestratorOf(settings: SettingsJson): Record<string, unknown> {
  const value = settings.orchestrator;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function savedRole(settings: SettingsJson, role: "planner" | "executor"): string | null {
  const value = orchestratorOf(settings)[role];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Model ids the user kept in Paseo's own Antigravity model list, when they curated one. */
async function curatedModelIds(): Promise<Set<string> | null> {
  try {
    const raw = await fs.readFile(path.join(paseoHome(), "config.json"), "utf8");
    const config = JSON.parse(raw) as {
      agents?: { providers?: Record<string, { models?: Array<{ id?: unknown }> }> };
    };
    const models = config.agents?.providers?.antigravity?.models;
    if (!Array.isArray(models)) return null;
    return new Set(models.map((model) => (typeof model?.id === "string" ? model.id : "")).filter(Boolean));
  } catch {
    return null;
  }
}

function parseCatalog(output: string): CatalogModel[] {
  const models: CatalogModel[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, label, ...extra] = line.split("\t");
    if (!id || !label || extra.length > 0 || /\s/.test(id)) continue;
    models.push({ id: id.trim(), label: label.trim() });
  }
  return models;
}

function isOrchestratorCatalogModel(model: CatalogModel): boolean {
  return (
    isOrchestratorModel(model.id) ||
    /(^|[-_/])orchestrator($|[-_/])/i.test(model.id) ||
    /^orchestrator\b/i.test(model.label)
  );
}

function familiesFor(
  preferredOrder: readonly string[],
  catalogs: ReadonlyMap<string, CatalogModel[]>,
  curated: ReadonlySet<string> | null,
): ModelFamily[] {
  const families = new Map<string, ModelFamily>();
  for (const [accountId, models] of catalogs) {
    for (const model of models) {
      if (isOrchestratorCatalogModel(model)) continue;
      const familyId = model.id.replace(MODEL_EFFORT_SUFFIX, "");
      const hasEffortSuffix = familyId !== model.id;
      const match = hasEffortSuffix ? LABEL_EFFORT.exec(model.label) : null;
      const familyLabel = match?.[1] ?? model.label;
      const effort = match?.[2] ?? "";
      let family = families.get(familyId);
      if (!family) {
        family = { id: familyId, label: familyLabel, variants: [], accounts: [] };
        families.set(familyId, family);
      }
      if (!family.accounts.includes(accountId)) family.accounts.push(accountId);
      if (!family.variants.some((variant) => variant.id === model.id)) {
        family.variants.push({ id: model.id, label: model.label, effort });
      }
    }
  }
  const rank = (id: string) => EFFORT_ORDER.indexOf(MODEL_EFFORT_SUFFIX.exec(id)?.[1] ?? "");
  const preferredRank = (id: string) => {
    const idx = preferredOrder.indexOf(id);
    return idx === -1 ? preferredOrder.length : idx;
  };
  const available = [...families.values()]
    .sort((a, b) => preferredRank(a.id) - preferredRank(b.id))
    .map((family) => ({
      ...family,
      variants: [...family.variants].sort((a, b) => rank(a.id) - rank(b.id)),
    }));
  // A family the user removed from Paseo's model list stays out of these choices too, unless that
  // list names none of them (then it says nothing about planners and executors).
  const kept = curated
    ? available.filter((family) => curated.has(family.id) || family.variants.some((variant) => curated.has(variant.id)))
    : available;
  return kept.length ? kept : available;
}

export class OrchestratorSettings {
  private readonly catalogs = new Map<string, Catalog>();
  private readonly fetching = new Map<string, Promise<CatalogModel[] | null>>();
  private readonly failures = new Map<string, number>();
  private readonly pendingReloads = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private globalSettingsCache: { planner: string | null; executor: string | null } = { planner: null, executor: null };
  private writing: Promise<unknown> = Promise.resolve();
  private writeSeq = 0;

  constructor(private readonly service: AccountService) {
    // Local build wires this from server/antigravity/index.ts as well; keeping it here matches upstream
    // v0.4.0 so a standalone orchestrator still feeds the account service with its catalog. Optional
    // call so partial/duck-typed services (unit tests, bootstrap) can still construct this class.
    this.service.setModelProvider?.((accountId) => this.supportedModelIds(accountId));
    // Prime global orchestrator settings cache asynchronously so synchronous routing paths stay aligned.
    void this.refreshGlobalSettingsCache();
  }

  private async refreshGlobalSettingsCache(): Promise<{ planner: string | null; executor: string | null }> {
    const settings = await readSettingsJson().catch((): SettingsJson => ({}));
    const next = {
      planner: savedRole(settings, "planner"),
      executor: savedRole(settings, "executor"),
    };
    this.globalSettingsCache = next;
    return next;
  }

  /** Synchronous view of effective planner and executor models for an account (override -> cached global). */
  cachedEffectiveModelsForAccount(accountId: string): { planner: string | null; executor: string | null } {
    if (accountId === SYSTEM_ACCOUNT_ID) return { ...this.globalSettingsCache };
    const override = this.accountOrchestratorOverride(accountId);
    return {
      planner: override && override.planner !== undefined ? override.planner : this.globalSettingsCache.planner,
      executor: override && override.executor !== undefined ? override.executor : this.globalSettingsCache.executor,
    };
  }

  invalidateAccount(accountId: string): void {
    this.catalogs.delete(accountId);
    this.failures.delete(accountId);
  }

  private currentIdentity(accountId: string): string {
    // Partial/duck-typed account services (unit tests, early bootstrap) may not expose a store yet;
    // treat the identity as unknown instead of throwing inside synchronous routing helpers.
    const store = this.service?.store as
      | { readonlyData?: () => { systemEmail?: string | null; accounts?: Array<{ id: string; email?: string | null }> } }
      | undefined;
    if (!store || typeof store.readonlyData !== "function") return "";
    const data = store.readonlyData();
    if (accountId === SYSTEM_ACCOUNT_ID) return data.systemEmail ?? "";
    return data.accounts?.find((entry) => entry.id === accountId)?.email ?? "";
  }

  /** Per-account Orchestrator override, tolerant of services without a full account store. */
  private accountOrchestratorOverride(
    accountId: string,
  ): { planner?: string | null; executor?: string | null } | null {
    const store = this.service?.store as
      | { get?: (id: string) => { orchestrator?: { planner?: string | null; executor?: string | null } | null } | null | undefined }
      | undefined;
    if (!store || typeof store.get !== "function") return null;
    return store.get(accountId)?.orchestrator ?? null;
  }

  /** Returns cached model ids, effort-stripped family ids, and display labels for `accountId` when valid, else null. */
  supportedModelIds(accountId: string): string[] | null {
    const cached = this.catalogs.get(accountId);
    if (!cached) return null;
    const identity = this.currentIdentity(accountId);
    if (identity && cached.identity && cached.identity !== identity) return null;
    // Paseo stores base family IDs separately from thinkingOptionId, while `agy models` emits effort-suffixed IDs.
    return [
      ...new Set(
        cached.models.flatMap(({ id, label }) => {
          const family = id.replace(MODEL_EFFORT_SUFFIX, "");
          return family !== id ? [id, family, label] : [id, label];
        }),
      ),
    ];
  }

  /** True when the cached model catalog for `accountId` is present, matches current identity, and is within TTL. */
  isCatalogFresh(accountId: string): boolean {
    const cached = this.catalogs.get(accountId);
    if (!cached) return false;
    const identity = this.currentIdentity(accountId);
    if (identity && cached.identity && cached.identity !== identity) return false;
    return Date.now() - cached.fetchedAt < CATALOG_TTL_MS;
  }

  /**
   * Whether `accountId` is known to support `model`. Returns `null` when the account's model
   * catalog has not been fetched yet so callers do not falsely block an unchecked account.
   */
  supportsModel(accountId: string, model: string | null | undefined): boolean | null {
    if (!model) return null;
    const cached = this.catalogs.get(accountId);
    if (!cached) return null;
    if (typeof this.service?.store?.readonlyData === "function" && cached.identity !== this.currentIdentity(accountId)) {
      return null;
    }
    const normalized = model.trim().toLowerCase().replace(/^antigravity\//, "");
    const stripped = normalized.replace(MODEL_EFFORT_SUFFIX, "");
    return cached.models.some((entry) => {
      const entryId = entry.id.toLowerCase();
      const entryLabel = entry.label.toLowerCase();
      if (entryId === normalized || entryLabel === normalized) return true;
      // Paseo stores base model ids (e.g. "gemini-4-neon") separately from thinkingOptionId,
      // while `agy models` lists effort-suffixed variants (e.g. "gemini-4-neon-high").
      if (normalized === stripped && entryId.replace(MODEL_EFFORT_SUFFIX, "") === normalized) return true;
      return false;
    });
  }

  async ensureModelSupport(accountId: string, model: string | null | undefined): Promise<boolean | null> {
    if (!model) return null;
    const identity = this.currentIdentity(accountId);
    const cached = this.catalogs.get(accountId);
    const fresh = cached && cached.identity === identity && Date.now() - cached.fetchedAt < CATALOG_TTL_MS;
    if (!fresh) {
      await this.catalog(accountId, identity, false).catch(() => null);
    }
    return this.supportsModel(accountId, model);
  }

  /** Returns the raw `agy models` IDs for `accountId`, fetching when missing or stale. */
  async listModelsForAccount(accountId: string, refresh = false): Promise<string[] | null> {
    const models = await this.catalog(accountId, this.currentIdentity(accountId), refresh);
    return models ? models.map((entry) => entry.id) : null;
  }

  /** Resolves the effective planner and executor model labels for an account (override -> global settings). */
  async effectiveModelsForAccount(accountId: string): Promise<{ planner: string | null; executor: string | null }> {
    const global = await this.refreshGlobalSettingsCache();
    if (accountId === SYSTEM_ACCOUNT_ID) {
      return { ...global };
    }
    const override = this.accountOrchestratorOverride(accountId);
    return {
      planner: override && override.planner !== undefined ? override.planner : global.planner,
      executor: override && override.executor !== undefined ? override.executor : global.executor,
    };
  }

  private catalog(accountId: string, identity: string, refresh: boolean): Promise<CatalogModel[] | null> {
    // Never launch `agy models` against an isolated/unsafe profile account.
    if (accountId !== SYSTEM_ACCOUNT_ID && this.service.isUnsafe?.(accountId) === true) {
      return Promise.resolve(null);
    }
    const cached = this.catalogs.get(accountId);
    const usable = cached && cached.identity === identity ? cached : undefined;
    if (usable && !refresh && Date.now() - usable.fetchedAt < CATALOG_TTL_MS) return Promise.resolve(usable.models);
    if (!refresh && Date.now() - (this.failures.get(accountId) ?? 0) < FAILURE_BACKOFF_MS) {
      return Promise.resolve(usable?.models ?? null);
    }
    const inflight = this.fetching.get(accountId);
    if (inflight) return inflight;
    const access = this.service.backgroundAccess(accountId);
    const task = access.run(async (signal) => {
      if (
        accountId !== SYSTEM_ACCOUNT_ID &&
        typeof this.service.hasSignInFile === "function" &&
        !(await this.service.hasSignInFile(accountId))
      ) {
        return null;
      }
      const agy = await this.service.agy();
      if (!access.current()) return null;
      if (!agy) throw new Error("Antigravity CLI (agy) was not found.");
      if (accountId !== SYSTEM_ACCOUNT_ID) await this.service.ensureAccountProfile(accountId);
      const env = await requireProbeCommandEnv(accountId);
      if (!access.current()) return null;
      if (!env) {
        this.failures.set(accountId, Date.now());
        return usable?.models ?? null;
      }
      const result = await runAgy(agy, ["models"], {
        env,
        signal,
        cwd: accountId === SYSTEM_ACCOUNT_ID ? os.tmpdir() : profileHome(accountId),
        timeoutMs: 30_000,
        stopWhen: NEEDS_SIGN_IN,
      });
      if (!access.current()) return null;
      const models = result.code === 0 && !result.timedOut && !result.stopped ? parseCatalog(result.stdout) : [];
      if (!models.length) {
        this.failures.set(accountId, Date.now());
        return usable?.models ?? null;
      }
      this.failures.delete(accountId);
      const prevIds = usable?.models.map((entry) => entry.id).join("\n") ?? "";
      const nextIds = models.map((entry) => entry.id).join("\n");
      this.catalogs.set(accountId, { models, fetchedAt: Date.now(), identity });
      if (prevIds !== nextIds) this.service.notifyChange();
      return models;
    }).finally(() => {
      if (this.fetching.get(accountId) === task) this.fetching.delete(accountId);
    });
    this.fetching.set(accountId, task);
    return task;
  }

  private cachedCatalog(accountId: string, identity: string): CatalogModel[] | null {
    const cached = this.catalogs.get(accountId);
    if (!cached) return null;
    if (identity && cached.identity && cached.identity !== identity) return null;
    return cached.models;
  }

  async state(
    refresh = false,
    options?: { background?: boolean; accountId?: string },
  ): Promise<OrchestratorState> {
    await this.service.init();
    const accountState = await this.service.state();
    const accounts = accountState.accounts.filter((account) => account.usable && account.status !== "signed-out");
    const mode = typeof this.service.backgroundRefreshMode === "function" ? this.service.backgroundRefreshMode() : "all";
    const activeId =
      accounts.find((account) => account.id === accountState.resolvedDefaultAccountId)?.id ??
      accounts[0]?.id ??
      SYSTEM_ACCOUNT_ID;
    const background = options?.background === true;
    const targetAccountId = options?.accountId;

    const shouldProbe = (id: string): boolean => {
      if (targetAccountId) return id === targetAccountId;
      if (refresh) {
        if (!background || mode === "all") return true;
        return mode === "active" && id === activeId;
      }
      if (mode === "all") return true;
      if (mode === "active") return id === activeId;
      return !background && id === activeId;
    };

    const catalogs = new Map<string, CatalogModel[]>();
    let error: string | null = null;
    let probedAny = false;
    await runPool(accounts, CATALOG_CONCURRENCY, async (account) => {
      const identity = account.email ?? "";
      if (!shouldProbe(account.id)) {
        const cached = this.cachedCatalog(account.id, identity);
        if (cached) catalogs.set(account.id, cached);
        return;
      }
      probedAny = true;
      try {
        const models = await this.catalog(account.id, identity, refresh);
        if (models) catalogs.set(account.id, models);
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
      }
    });
    // Keep configured account order, with the system sign-in first when present.
    const ordered = new Map(
      [...catalogs].sort(
        ([a], [b]) =>
          (a === SYSTEM_ACCOUNT_ID ? -1 : accounts.findIndex((x) => x.id === a)) -
          (b === SYSTEM_ACCOUNT_ID ? -1 : accounts.findIndex((x) => x.id === b)),
      ),
    );
    const curated = await curatedModelIds();
    let settings: SettingsJson = {};
    try {
      settings = await readSettingsJson();
      this.globalSettingsCache = {
        planner: savedRole(settings, "planner"),
        executor: savedRole(settings, "executor"),
      };
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    if (!ordered.size && !error && probedAny) error = "No signed-in account could list its models.";
    const overrides: Record<string, OrchestratorChoice> = {};
    for (const account of accountState.accounts) {
      if (account.kind === "profile" && account.orchestratorOverride) {
        overrides[account.id] = account.orchestratorOverride;
      }
    }
    const accountVariants: Record<string, string[]> = {};
    for (const [id, models] of ordered) {
      accountVariants[id] = [...new Set(models.filter((m) => !isOrchestratorCatalogModel(m)).map((m) => m.label))];
    }
    return {
      planner: savedRole(settings, "planner"),
      executor: savedRole(settings, "executor"),
      overrides,
      planners: familiesFor(PLANNER_FAMILIES, ordered, curated),
      executors: familiesFor(EXECUTOR_FAMILIES, ordered, curated),
      accountVariants,
      error,
    };
  }

  /**
   * Saves the planner and executor either globally (agy's settings.json) or as a per-account
   * override for a profile account. `null` restores agy's default.
   */
  async save(update: {
    planner?: string | null;
    executor?: string | null;
    accountId?: string;
    inheritGlobal?: boolean;
    replaceOverride?: boolean;
  }): Promise<OrchestratorState> {
    await this.service.store.load();
    this.service.store.assertWritable();
    if (update.accountId === SYSTEM_ACCOUNT_ID) {
      throw new Error("The system account uses the global Orchestrator setting.");
    }
    // Restoring global inheritance or resetting to agy default needs no model catalog probe first.
    if (update.accountId && update.inheritGlobal) {
      await this.service.patchAccountOrchestrator(update.accountId, { inheritGlobal: true });
      return this.state(false, { background: true, accountId: update.accountId });
    }
    const needsValidation = Boolean(update.planner || update.executor);
    if (needsValidation) {
      const state = await this.state(false, { accountId: update.accountId });
      const known = (families: readonly ModelFamily[], label: string) =>
        families.some((family) => family.variants.some((variant) => variant.label === label));
      const accountAllowed = update.accountId ? state.accountVariants?.[update.accountId] : undefined;
      if (update.planner) {
        if (!known(state.planners, update.planner)) {
          throw new Error(`${update.planner} is not a planner model your accounts can use.`);
        }
        if (accountAllowed && !accountAllowed.includes(update.planner)) {
          throw new Error(`${update.planner} is not available on this account.`);
        }
      }
      if (update.executor) {
        if (!known(state.executors, update.executor)) {
          throw new Error(`${update.executor} is not an executor model your accounts can use.`);
        }
        if (accountAllowed && !accountAllowed.includes(update.executor)) {
          throw new Error(`${update.executor} is not available on this account.`);
        }
      }
    }
    if (update.accountId) {
      await this.service.patchAccountOrchestrator(update.accountId, {
        planner: update.planner,
        executor: update.executor,
        replaceOverride: update.replaceOverride,
      });
      return this.state(false, { background: true, accountId: update.accountId });
    }

    const run = this.writing.then(async () => {
      const settings = await readSettingsJson();
      const orchestrator: Record<string, unknown> = { ...orchestratorOf(settings) };
      for (const role of ["planner", "executor"] as const) {
        const value = update[role];
        if (value === undefined) continue;
        if (value === null) delete orchestrator[role];
        else orchestrator[role] = value;
      }
      if (Object.keys(orchestrator).length) settings.orchestrator = orchestrator;
      else delete settings.orchestrator;
      await fs.mkdir(REAL_CLI_DIR, { recursive: true });
      const temp = `${SETTINGS_FILE}.paseo-${process.pid}-${Date.now()}-${++this.writeSeq}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temp, SETTINGS_FILE);
      this.globalSettingsCache = {
        planner: savedRole(settings, "planner"),
        executor: savedRole(settings, "executor"),
      };
    });
    this.writing = run.catch(() => undefined);
    await run;
    await this.service.syncAllProfiles();
    return this.state();
  }

  /** Reopens an agent so its next turn uses the saved choice; waits for a running turn to end. */
  async apply(paseo: PaseoApi, agentId: string): Promise<"now" | "after-turn" | "none"> {
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    if (!snapshot || snapshot.agent.archivedAt || !isAntigravityProvider(snapshot.agent.provider)) return "none";
    if (snapshot.agent.status === "running" || snapshot.agent.status === "initializing") {
      this.pendingReloads.add(agentId);
      // The turn may have ended while this ran; then nothing would pick the reload up.
      const again = await handle.refresh().catch(() => null);
      if (again && again.agent.status !== "running" && again.agent.status !== "initializing" && this.pendingReloads.delete(agentId)) {
        return (await this.reload(paseo, agentId)) ? "now" : "none";
      }
      return "after-turn";
    }
    this.pendingReloads.delete(agentId);
    return (await this.reload(paseo, agentId)) ? "now" : "none";
  }

  /** Reopens an idle agent. The settings are already saved, so a failure only delays them. */
  private async reload(paseo: PaseoApi, agentId: string): Promise<boolean> {
    try {
      await paseo.agents.ref(agentId).reload();
      return true;
    } catch (error) {
      console.error(`dsh-paseo/antigravity: could not reopen ${agentId}`, error);
      return false;
    }
  }

  register(
    server: PluginServerContext,
    options?: { onContext?: (ctx: PluginHandlerContext) => void },
  ): Array<() => void> {
    return [
      this.service.onStatusUpdated(({ accountId, signedInChanged, identityChanged }) => {
        if (signedInChanged || identityChanged) this.invalidateAccount(accountId);
      }),
      server.addHook("agent.turn.after", async ({ agent }, ctx) => {
        options?.onContext?.(ctx);
        const { paseo } = ctx;
        if (!this.pendingReloads.has(agent.id)) return;
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          void (async () => {
            if (!this.pendingReloads.has(agent.id)) return;
            const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
            if (!snapshot || snapshot.agent.archivedAt) {
              this.pendingReloads.delete(agent.id);
              return;
            }
            // Another turn started meanwhile: wait for that one.
            if (snapshot.agent.status === "running" || snapshot.agent.status === "initializing") return;
            this.pendingReloads.delete(agent.id);
            await this.reload(paseo, agent.id);
          })();
        }, 500);
        this.timers.add(timer);
      }),
      server.addHook("agent.archive.after", async ({ agent }, ctx) => {
        options?.onContext?.(ctx);
        this.pendingReloads.delete(agent.id);
      }),
      () => {
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        this.pendingReloads.clear();
      },
    ];
  }
}
