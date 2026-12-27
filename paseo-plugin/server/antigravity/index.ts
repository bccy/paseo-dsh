import type {
  PluginHandlerContext,
  PluginHookRequests,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  accountRemovalPreviewRpc,
  agentSpeedBriefsRpc,
  agentTelemetryRpc,
  backgroundTasksRpc,
  cancelPendingSwitchRpc,
  cancelSignInRpc,
  clearCooldownRpc,
  conversationUsageDetailRpc,
  createAccountRpc,
  getOrchestratorRpc,
  getSignInStatusRpc,
  listAccountsRpc,
  listAgentArtifactsRpc,
  listSubagentsRpc,
  migrateAccountAgentsRpc,
  modelHealthRpc,
  moveAccountRpc,
  readAgentArtifactRpc,
  recoverSavedFilesRpc,
  refreshAccountsRpc,
  removeAccountRpc,
  renameAccountRpc,
  routingPreviewRpc,
  runQuotaKeepaliveRpc,
  savedFilesRpc,
  searchArtifactsAttachmentRpc,
  setAccountOptionsRpc,
  setBackgroundRefreshRpc,
  setDefaultAccountRpc,
  setFallbackRpc,
  setOrchestratorRpc,
  setQuotaKeepaliveRpc,
  setWorkspaceDefaultAccountRpc,
  signOutAccountRpc,
  startSignInAsyncRpc,
  startSignInRpc,
  subagentArtifactRpc,
  subagentCountsRpc,
  subagentDetailRpc,
  submitSignInAsyncRpc,
  submitSignInRpc,
  switchAgentAccountRpc,
  toolSummariesRpc,
  watchAccountsSubscription,
} from "../../shared/antigravity/contracts";
import { AccountHistory } from "./accountHistory";
import { AccountService } from "./accounts";
import { ArtifactReader } from "./artifacts";
import { BackgroundTaskReader } from "./backgroundTasks";
import { ContextReader } from "./context";
import { ConversationDbCache } from "./conversationDb";
import { FallbackController } from "./fallback";
import {
  PendingSwitches,
  cancelPendingSwitch,
  countActiveAgentsOnAccount,
  migrateAccountAgents,
  previewAccountRemoval,
  registerHooks,
  switchAgentAccount,
} from "./hooks";
import { QuotaKeepaliveController } from "./keepalive";
import { OrchestratorSettings } from "./orchestrator";
import { syncAntigravityOpenVikingHook } from "./openviking-hook";
import {
  detectAntigravityPresence,
  keepaliveStaggerFile,
  legacyPricingFile,
  shouldRegisterAntigravityOpenHookSync,
  type AntigravityPresence,
} from "./paths";
import { UsageStatsReader, type AntigravityPricerCallback } from "./stats";
import { SubagentReader } from "./subagents";
import { TelemetryReader } from "./telemetry";
import { createUsageSource } from "./usage";
import type { PluginNotificationsDispatcher } from "../notifications";

export interface RegisterAntigravityServerOptions {
  /** Optional callback invoked with each hook/RPC handler context (e.g. to capture PaseoApi). */
  onContext?: (ctx: PluginHandlerContext) => void;
  /** Optional Paseo 0.18+ notification dispatcher for fallback and unexpected sign-out alerts. */
  notifications?: PluginNotificationsDispatcher;
  /** Optional override for `agent.open.before` hook gating (defaults to `shouldRegisterAntigravityOpenHookSync()`). */
  registerOpenBefore?: boolean;
  /** Optional override for Antigravity presence detection (defaults to `detectAntigravityPresence`). */
  detectPresence?: () => Promise<AntigravityPresence>;
  /** Optional agent-create transformer merged inside the existing `agent.create.before` hook. */
  applyAgentCreate?: (
    request: PluginHookRequests["agent.create.before"],
  ) => Promise<PluginHookRequests["agent.create.before"] | undefined>;
  /** Optional session-open transformer merged inside Antigravity's already-gated `agent.open.before` hook. */
  applySessionOpen?: (request: PluginSessionOpenRequest) => Promise<PluginSessionOpenRequest>;
}

export interface AntigravityServerHandle {
  dispose: () => Promise<void>;
  stats: UsageStatsReader;
  service: AccountService;
  detectPresence: () => Promise<AntigravityPresence>;
  legacyPricingPath: string;
  openHookRegistered: boolean;
  setPricer: (pricer: AntigravityPricerCallback | undefined) => void;
}

export function registerAntigravityServer(
  server: PluginServerContext,
  opts: RegisterAntigravityServerOptions = {},
): AntigravityServerHandle {
  const onContext = opts.onContext;
  const history = new AccountHistory();
  const service = new AccountService(history);
  const pending = new PendingSwitches();
  const context = new ContextReader();
  const conversationDb = new ConversationDbCache();
  const stats = new UsageStatsReader({
    getAccountLabels: () => service.accountLabels(),
    accountHistory: history,
    getActiveEmail: (at) => history.emailAt(at),
    getAccountQuota: (at) => service.currentUsageAccounts(at),
    // Refresh the identity timeline before every stats read so usage queries see the live account.
    beforeRead: () => service.syncUsageIdentity(),
    dbCache: conversationDb,
  });

  // The sidebar must reflect the Google account that actually served usage: the persisted timeline
  // knows the active identity and its quota even before the system account cache is refreshed.
  const accountState = async () => {
    const state = await service.state();
    const system = state.accounts.find((account) => account.kind === "system");
    const active = history.emailAt(Date.now());
    if (system && system.status !== "signed-out" && active && active !== system.email?.toLowerCase()) {
      const snapshot = history.quotaFor(active);
      Object.assign(system, {
        email: active,
        quota: snapshot?.quota ?? null,
        plan: snapshot?.plan ?? null,
        checkedAt: snapshot ? new Date(snapshot.checkedAt).toISOString() : null,
      });
    }
    return state;
  };
  const subagents = new SubagentReader(context);
  const backgroundTasks = new BackgroundTaskReader(context);
  const artifacts = new ArtifactReader(context, subagents);
  const telemetry = new TelemetryReader({ dbCache: conversationDb });
  let activePricer: AntigravityPricerCallback | undefined;
  const orchestrator = new OrchestratorSettings(service);
  const detectPresence = opts.detectPresence ?? (() => detectAntigravityPresence());
  const registerOpenBefore = opts.registerOpenBefore ?? shouldRegisterAntigravityOpenHookSync();

  // AccountService.init() runs one-time legacy data dir migration before loading accounts.json/status.json,
  // ensuring hooks, fallback, orchestrator, usage source, and RPCs all share the same ordered init promise.
  const ready = service.init();

  let disposed = false;
  let warmup: NodeJS.Timeout | null = null;
  let quotaTimer: NodeJS.Timeout | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;
  let quotaRunning = false;
  let sweepRunning = false;

  const activeRefreshTarget = (state: {
    resolvedDefaultAccountId: string | null;
    accounts: readonly { id: string; usable: boolean; status: string }[];
  }): string | null =>
    state.resolvedDefaultAccountId ??
    state.accounts.find((account) => account.usable && account.status !== "signed-out")?.id ??
    null;

  const fallback = new FallbackController(service, pending, orchestrator, opts.notifications);
  const keepalive = new QuotaKeepaliveController(service, orchestrator, {
    staggerStatePath: keepaliveStaggerFile(),
  });
  service.setModelProvider((accountId) => orchestrator.supportedModelIds(accountId));
  service.setKeepaliveStatusProvider(() => keepalive.status());
  service.setDefaultResolver((accounts, strategy) => fallback.pickBestSync(accounts, null, strategy));
  const removers: Array<() => void> = [];
  removers.push(
    service.onChange(() => {
      void keepalive.schedule().catch(() => undefined);
    }),
  );
  const lastAccountStatus = new Map<string, string>();
  removers.push(
    service.onStatusUpdated((event) => {
      const prev = lastAccountStatus.get(event.accountId);
      lastAccountStatus.set(event.accountId, event.status);
      if (prev === "signed-in" && event.status === "signed-out" && !event.manual) {
        void opts.notifications?.notifyAccountSignedOut({
          accountId: event.accountId,
          label: service.labelOf(event.accountId),
        });
      }
    }),
  );

  const dispose = () => {
    disposed = true;
    if (warmup) clearTimeout(warmup);
    if (quotaTimer) clearInterval(quotaTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    warmup = null;
    quotaTimer = null;
    sweepTimer = null;
    for (const remove of removers) remove();
    removers.length = 0;
    keepalive.dispose();
    fallback.dispose();
    stats.dispose();
    return service.dispose();
  };

  try {
    removers.push(
      ...registerHooks(server, service, pending, fallback, {
        registerOpenBefore,
        onContext,
        applyAgentCreate: opts.applyAgentCreate,
        applySessionOpen: opts.applySessionOpen,
        onTurnStart: (at) => service.syncUsageIdentity(at),
        onConversationAccount: (conversationId, accountId, at = Date.now()) => {
          // Attribute immediately with the best label we have, then re-attribute once the identity
          // sample resolves so a mid-conversation account switch carries its Google email.
          const label = service.labelOf(accountId);
          stats.recordConversationAccount(conversationId, accountId, at, label);
          void service.syncUsageIdentity().catch(() => undefined).then(() => {
            stats.recordConversationAccount(conversationId, accountId, at, label);
          });
        },
        onAgentArchived: (agentId) => {
          context.forget(agentId);
          subagents.forget(agentId);
        },
      }),
    );
    removers.push(fallback.register(server, { onContext }));
    removers.push(...orchestrator.register(server, { onContext }));
    if (typeof server.registerUsageSource === "function") {
      server.registerUsageSource(createUsageSource(service));
    }

    server.handle(listAccountsRpc, async ({ refresh }, ctx) => {
      onContext?.(ctx);
      await ready;
      if (refresh) await service.refreshAll({ forcePlan: true });
      return accountState();
    });

    server.handle(refreshAccountsRpc, async ({ accountId, async: runAsync }, ctx) => {
      onContext?.(ctx);
      await ready;
      if (accountId) {
        service.requireAccount(accountId);
        if (runAsync) {
          service.startRefreshOne(accountId, { forcePlan: true });
        } else {
          await service.refreshOne(accountId, { forcePlan: true });
        }
        orchestrator.invalidateAccount(accountId);
      } else if (runAsync) {
        service.startRefreshAll({ forcePlan: true });
      } else {
        await service.refreshAll({ forcePlan: true });
      }
      return accountState();
    });

    server.handle(setWorkspaceDefaultAccountRpc, async ({ workspaceId, accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.setWorkspaceDefault(workspaceId, accountId);
      return accountState();
    });

    server.handle(createAccountRpc, async ({ label }, ctx) => {
      onContext?.(ctx);
      await ready;
      const account = await service.create(label);
      return { account, state: await accountState() };
    });

    server.handle(renameAccountRpc, async ({ accountId, label }, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.rename(accountId, label);
      return accountState();
    });

    server.handle(moveAccountRpc, async ({ accountId, direction }, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.move(accountId, direction);
      return accountState();
    });

    server.handle(setAccountOptionsRpc, async ({ accountId, fallbackEnabled, note, orchestratorOverride }, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.setAccountOptions(accountId, { fallbackEnabled, note, orchestratorOverride });
      return accountState();
    });

    server.handle(clearCooldownRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      if (accountId) service.requireAccount(accountId);
      fallback.clearCooldown(accountId);
      return accountState();
    });

    server.handle(setFallbackRpc, async (patch, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.setFallback(patch);
      if (patch.enabled === false) fallback.cancelAllRetries();
      return accountState();
    });

    server.handle(setBackgroundRefreshRpc, async ({ mode }, ctx) => {
      onContext?.(ctx);
      await ready;
      const prev = service.backgroundRefreshMode();
      const changed = await service.setBackgroundRefresh(mode);
      const state = await accountState();
      if (changed && mode !== "manual") {
        if (mode === "all") {
          void service
            .refreshAll()
            .then(() => orchestrator.state(false, { background: true }))
            .catch(() => undefined);
        } else if (prev === "manual") {
          const target = activeRefreshTarget(state);
          void (target ? service.refreshOne(target) : Promise.resolve())
            .then(() => orchestrator.state(false, { background: true }))
            .catch(() => undefined);
        }
      }
      return state;
    });

    server.handle(setQuotaKeepaliveRpc, async (patch, ctx) => {
      onContext?.(ctx);
      await ready;
      const changed = await service.setQuotaKeepalive(patch);
      if (changed) {
        await keepalive.schedule();
      }
      return accountState();
    });

    server.handle(runQuotaKeepaliveRpc, async ({ accountId, pool, ignoreStagger }, ctx) => {
      onContext?.(ctx);
      await ready;
      if (accountId) service.requireAccount(accountId);
      const result = await keepalive.runNow({ accountId, pool, ignoreStagger });
      return { ...result, state: await accountState() };
    });

    server.handle(setDefaultAccountRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      await service.setDefault(accountId);
      return accountState();
    });

    server.handle(savedFilesRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return service.savedFiles(accountId);
    });

    server.handle(recoverSavedFilesRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      const moved = await service.recoverSavedFiles(accountId);
      return { moved };
    });

    server.handle(accountRemovalPreviewRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return previewAccountRemoval(ctx.paseo, service, pending, accountId);
    });

    server.handle(removeAccountRpc, async ({ accountId, force }, ctx) => {
      onContext?.(ctx);
      await ready;
      fallback.clearCooldown(accountId);
      keepalive.resetAccount(accountId);
      orchestrator.invalidateAccount(accountId);
      const moved = await service.remove(accountId, {
        force,
        checkActiveAgents: force ? undefined : () => countActiveAgentsOnAccount(ctx.paseo, pending, accountId),
      });
      return { state: await accountState(), moved };
    });

    server.handle(signOutAccountRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      fallback.clearCooldown(accountId);
      keepalive.resetAccount(accountId);
      orchestrator.invalidateAccount(accountId);
      await service.signOut(accountId);
      return accountState();
    });

    server.handle(startSignInRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return service.startSignIn(accountId);
    });

    server.handle(submitSignInRpc, async ({ loginId, code }, ctx) => {
      onContext?.(ctx);
      await ready;
      const accountId = service.signIns.accountOf(loginId);
      await service.submitSignIn(loginId, code);
      if (accountId) {
        fallback.clearCooldown(accountId);
        keepalive.resetAccount(accountId);
        orchestrator.invalidateAccount(accountId);
      }
      return accountState();
    });

    server.handle(startSignInAsyncRpc, async ({ accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return service.startSignInAsync(accountId);
    });

    server.handle(submitSignInAsyncRpc, async ({ loginId, code }, ctx) => {
      onContext?.(ctx);
      await ready;
      return service.submitSignInAsync(loginId, code, (accountId: string) => {
        fallback.clearCooldown(accountId);
        keepalive.resetAccount(accountId);
        orchestrator.invalidateAccount(accountId);
      });
    });

    server.handle(getSignInStatusRpc, async ({ loginId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return service.getSignInStatus(loginId);
    });

    server.handle(cancelSignInRpc, async ({ loginId }, ctx) => {
      onContext?.(ctx);
      await ready;
      service.cancelSignIn(loginId);
      return {};
    });

    server.handle(switchAgentAccountRpc, async (input, ctx) => {
      onContext?.(ctx);
      await ready;
      fallback.cancelAgent(input.agentId);
      fallback.clearCooldown(input.accountId);
      return switchAgentAccount(ctx.paseo, service, pending, { ...input, manual: true });
    });

    server.handle(cancelPendingSwitchRpc, async ({ agentId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return cancelPendingSwitch(ctx.paseo, pending, agentId);
    });

    server.handle(routingPreviewRpc, async ({ model, workspaceId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return fallback.previewRouting(model, workspaceId);
    });

    server.handle(migrateAccountAgentsRpc, async (input, ctx) => {
      onContext?.(ctx);
      await ready;
      fallback.clearCooldown(input.toAccountId);
      return migrateAccountAgents(ctx.paseo, service, pending, input);
    });

    server.handle(listSubagentsRpc, async ({ agentId, origin }, ctx) => {
      onContext?.(ctx);
      return subagents.list(ctx.paseo, agentId, origin ? { origin } : undefined);
    });

    server.handle(subagentCountsRpc, async ({ agentIds }, ctx) => {
      onContext?.(ctx);
      return { counts: await subagents.counts(ctx.paseo, agentIds) };
    });

    server.handle(agentSpeedBriefsRpc, async ({ agentIds }, ctx) => {
      onContext?.(ctx);
      return { briefs: await telemetry.readBriefs(ctx.paseo, context, agentIds) };
    });

    server.handle(agentTelemetryRpc, async ({ agentId }, ctx) => {
      onContext?.(ctx);
      return telemetry.readAgentTelemetry(ctx.paseo, context, stats, agentId, activePricer);
    });

    server.handle(modelHealthRpc, async (input, ctx) => {
      onContext?.(ctx);
      return telemetry.queryModelHealth(stats, input);
    });

    server.handle(conversationUsageDetailRpc, async ({ conversationId }, ctx) => {
      onContext?.(ctx);
      return telemetry.queryConversationDetail(stats, conversationId, activePricer);
    });

    server.handle(subagentDetailRpc, async ({ agentId, subagentId, full, origin }, ctx) => {
      onContext?.(ctx);
      return subagents.detail(ctx.paseo, agentId, subagentId, { full, origin });
    });

    server.handle(subagentArtifactRpc, async ({ agentId, subagentId, path: artifactPath }, ctx) => {
      onContext?.(ctx);
      return subagents.artifact(ctx.paseo, agentId, subagentId, artifactPath);
    });

    server.handle(toolSummariesRpc, async ({ agentId }, ctx) => {
      onContext?.(ctx);
      return subagents.toolSummaries(ctx.paseo, agentId);
    });

    server.handle(backgroundTasksRpc, async ({ agentId }, ctx) => {
      onContext?.(ctx);
      return backgroundTasks.list(ctx.paseo, agentId);
    });

    server.handle(listAgentArtifactsRpc, async ({ agentId }, ctx) => {
      onContext?.(ctx);
      return artifacts.list(ctx.paseo, agentId);
    });

    server.handle(readAgentArtifactRpc, async ({ agentId, conversationId, path: artifactPath }, ctx) => {
      onContext?.(ctx);
      return artifacts.read(ctx.paseo, agentId, conversationId, artifactPath);
    });

    server.handle(searchArtifactsAttachmentRpc, async ({ query, conversationIds }, ctx) => {
      onContext?.(ctx);
      return artifacts.searchAttachments(query, conversationIds);
    });

    server.handle(getOrchestratorRpc, async ({ refresh, background, accountId }, ctx) => {
      onContext?.(ctx);
      await ready;
      return orchestrator.state(refresh ?? false, { background, accountId });
    });

    server.handle(
      setOrchestratorRpc,
      async ({ planner, executor, accountId, inheritGlobal, replaceOverride, applyTo }, ctx) => {
        onContext?.(ctx);
        await ready;
        const state = await orchestrator.save({ planner, executor, accountId, inheritGlobal, replaceOverride });
        const applied = applyTo ? await orchestrator.apply(ctx.paseo, applyTo) : "none";
        return { state, applied };
      },
    );

    // Must return synchronously: a returned promise closes the subscription when it settles.
    server.handle(watchAccountsSubscription, (_input, ctx) => {
      onContext?.(ctx);
      const { push, signal } = ctx;
      const stop = service.onChange((revision) => {
        void push({ revision }).catch(() => undefined);
      });
      signal.addEventListener("abort", stop, { once: true });
      void ready.then(() => push({ revision: service.currentRevision() })).catch(() => undefined);
    });
  } catch (error) {
    void dispose().catch(() => console.warn("Antigravity cleanup failed after registration error"));
    throw error;
  }

  // Only start background agy quota polling AFTER synchronous registrations succeed AND
  // when agy is installed or profile accounts exist, so pure-DSH machines spawn zero `agy`
  // processes and short-lived harness scripts exit cleanly without leaking active timers.
  void ready
    .then(() => detectPresence())
    .then((presence) => {
      if (disposed || (!presence.agyInstalled && !presence.hasAntigravityAccounts)) return;
      void syncAntigravityOpenVikingHook().catch((error: unknown) => {
        console.warn("dsh-paseo/antigravity: OpenViking hook sync skipped", error);
      });
      keepalive.start();
      warmup = setTimeout(() => {
        if (disposed) return;
        void ready
          .then(async () => {
            const mode = service.backgroundRefreshMode();
            if (mode === "manual") return;
            if (mode === "active") {
              const state = await accountState();
              const target = activeRefreshTarget(state);
              if (target) await service.refreshOne(target);
              await orchestrator.state(false, { background: true }).catch(() => undefined);
              return;
            }
            await service.refreshAll();
            await orchestrator.state(false, { background: true }).catch(() => undefined);
          })
          .catch((error: unknown) => {
            console.error("dsh-paseo/antigravity: initial refresh failed", error);
          });
      }, 3000);
      warmup.unref?.();
      quotaTimer = setInterval(() => {
        if (disposed || quotaRunning) return;
        quotaRunning = true;
        void ready
          .then(async () => {
            const mode = service.backgroundRefreshMode();
            if (mode === "manual") return;
            const state = await accountState();
            const now = Date.now();
            const due = new Set<string>();
            const target = activeRefreshTarget(state);
            if (target) due.add(target);
            if (mode === "all") {
              for (const account of state.accounts) {
                if (!account.usable || account.status !== "signed-in" || !account.quota) continue;
                const expired = account.quota.some((group) =>
                  group.buckets.some((bucket) => {
                    if (bucket.disabled || !bucket.resetTime) return false;
                    const resetAt = Date.parse(bucket.resetTime);
                    return Number.isFinite(resetAt) && resetAt <= now;
                  }),
                );
                if (expired) due.add(account.id);
              }
            }
            await Promise.all([...due].map((id) => service.refreshOne(id)));
          })
          .catch(() => undefined)
          .finally(() => {
            quotaRunning = false;
          });
      }, 3 * 60_000);
      quotaTimer.unref?.();
      sweepTimer = setInterval(() => {
        if (disposed || sweepRunning) return;
        sweepRunning = true;
        void ready
          .then(() => (service.backgroundRefreshMode() === "all" ? service.refreshAll() : undefined))
          .catch(() => undefined)
          .finally(() => {
            sweepRunning = false;
          });
      }, 15 * 60_000);
      sweepTimer.unref?.();
    })
    .catch(() => undefined);

  return {
    dispose,
    stats,
    service,
    detectPresence,
    legacyPricingPath: legacyPricingFile(),
    openHookRegistered: registerOpenBefore,
    setPricer(pricer) {
      activePricer = pricer;
    },
  };
}

export * from "./paths";
export * from "./stats";
export { AccountService } from "./accounts";
export { ContextReader, conversationIdFrom } from "./context";
export { FallbackController } from "./fallback";
export {
  PendingSwitches,
  cancelPendingSwitch,
  countActiveAgentsOnAccount,
  migrateAccountAgents,
  previewAccountRemoval,
  registerHooks,
  switchAgentAccount,
} from "./hooks";
export {
  QuotaKeepaliveController,
  computeKeepaliveStaggerPlan,
  evaluatePoolKeepaliveState,
  selectKeepaliveModel,
} from "./keepalive";
export { OrchestratorSettings } from "./orchestrator";
export {
  buildOpenVikingHooksEntry,
  syncAntigravityOpenVikingHook,
  type SyncOpenVikingHookOptions,
  type SyncOpenVikingHookResult,
} from "./openviking-hook";
export { BackgroundTaskReader } from "./backgroundTasks";
export { SubagentReader } from "./subagents";
export { createUsageSource, quotaWindows } from "./usage";
