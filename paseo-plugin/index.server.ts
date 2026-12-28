import { accessSync, constants, statSync } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import type {
  PluginHandlerContext,
  PluginHookChecks,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { buildCapabilitiesSnapshot, capabilitiesGetRpc } from "./shared/capabilities";
import { claudeToolSummariesRpc } from "./shared/claude-tool-summaries";
import { goalControl, goalSnapshot, isTerminalGoalErrorCode, type GoalAnswer } from "./shared/goal";
import { imagePreviewRpc } from "./shared/image-preview";
import { isTerminalJobsErrorCode, jobsSnapshot, jobsStop, type JobsAnswer } from "./shared/jobs";
import { isTerminalTeamErrorCode, teamSnapshot, type TeamAnswer } from "./shared/team";
import { subagentLiveSnapshot } from "./shared/subagent-live";
import { rewindNoticeArm } from "./shared/rewind-notice";
import { languageSettings, timelineStyleSettings } from "./shared/settings";
import {
  lookupThinkingCacheRpc,
  translateCommandSummaryRpc,
  translateErrorRpc,
  translateThinkingRpc,
  translateToolLabelRpc,
} from "./shared/translate";
import { registerAntigravityServer } from "./server/antigravity";
import { ClaudeToolSummariesReader } from "./server/claude-tool-summaries";
import { dshHome, ensurePaseoProfile } from "./server/bootstrap";
import { DiagnosticsService, registerDiagnosticsRpc } from "./server/diagnostics";
import { resolveDshCommand } from "./server/dsh-command.mjs";
import { DshPlugins } from "./server/dsh-plugins";
import { registerDshPluginsRpc } from "./server/dsh-plugins-rpc";
import { contributeGenUiServer } from "./server/genui";
import { createNotificationDispatcher } from "./server/notifications";
import { createPillFeed } from "./server/pill-feed";
import { PricingStore, registerPricingRpc } from "./server/pricing";
import { capturePaseo } from "./server/rewind-notice-append";
import { ThinkingTranslator } from "./server/translate";
import { UsageStatsEngine, registerUsageStatsRpc } from "./server/usage-stats";
import {
  controlAgentGoal,
  createDshProvider,
  readAgentGoal,
  readAgentJobs,
  readAgentTeam,
  stopAgentJob,
  subscribeAgentSubagents,
} from "./server/provider";

function isExecutableFile(candidate: string, isWin: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (!isWin) accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fast, zero-subprocess check for whether the configured `dsh` binary can be
 * resolved from `DSH_BINARY` or `PATH`.
 */
export function isDshBinaryResolvable(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  platform?: NodeJS.Platform;
}): boolean {
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const raw = env["DSH_BINARY"]?.trim();
  const command = raw && raw !== "" ? raw : "dsh";

  const launch = resolveDshCommand(command, env, cwd);
  if (launch.args.length > 0) return true;

  if (command.includes("/") || command.includes("\\")) {
    return isExecutableFile(resolve(cwd, command), isWin);
  }

  const pathKey = Object.keys(env).sort().find((key) => key.toLowerCase() === "path");
  const rawPath = pathKey === undefined ? "" : (env[pathKey] ?? "");
  if (rawPath === "") return false;

  const dirs = rawPath
    .split(isWin ? ";" : delimiter)
    .map((entry) => entry.replace(/^"|"$/g, ""))
    .filter((entry) => entry !== "")
    .map((entry) => resolve(cwd, entry));

  let exts: string[] = [""];
  if (isWin) {
    const pathextKey = Object.keys(env).sort().find((key) => key.toLowerCase() === "pathext");
    const rawExt = pathextKey === undefined ? "" : (env[pathextKey] ?? "");
    const configured = (rawExt || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((ext) => ext.trim())
      .filter((ext) => ext !== "");
    exts = extname(command) !== "" ? ["", ...configured] : configured;
  }

  for (const dir of dirs) {
    for (const ext of exts) {
      if (isExecutableFile(join(dir, `${command}${ext}`), isWin)) return true;
    }
  }
  return false;
}

async function hasDshSessionFiles(dir: string, depth = 0): Promise<boolean> {
  if (depth > 4) return false;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && (entry.name.endsWith(".v4.jsonl.zstd") || entry.name.endsWith(".jsonl"))) {
      return true;
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && await hasDshSessionFiles(join(dir, entry.name), depth + 1)) {
      return true;
    }
  }
  return false;
}

export interface DshPresence {
  dshInstalled: boolean;
  hasDshSessions: boolean;
}

/** Detect whether DSH CLI is installed and whether `$DSH_HOME/sessions` contains session logs. */
export async function detectDshPresence(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  platform?: NodeJS.Platform;
}): Promise<DshPresence> {
  const env = options?.env ?? process.env;
  const dshInstalled = isDshBinaryResolvable(options);
  const hasDshSessions = await hasDshSessionFiles(join(dshHome(env), "sessions"));
  return { dshInstalled, hasDshSessions };
}

/**
 * The lifecycle events the server half listens on **only** to capture the Paseo
 * API handle.
 *
 * A provider connection is not handed that handle: `connect()` receives the
 * launch configuration, protocol versions and capabilities, nothing else, and
 * the plugin process's single `PaseoApi` instance is passed to hook, RPC and
 * tool callbacks instead. The rewind report needs it (its timeline append is
 * the one delivery channel the host's rewind run lock cannot swallow — see
 * `server/rewind-notice-append`), so it is captured from every callback the
 * host offers.
 *
 * These use the public `addHook` API, never `agent.open.before`: the host
 * invalidates plugin sessions for a plugin that registers that before-hook on
 * every start and stop, which reloads every agent before its next prompt.
 */
const CAPTURE_HOOKS = [
  "agent.create.after",
  "agent.turn.before",
  "agent.turn.after",
  "agent.permission.before",
  "agent.permission.after",
  "agent.archive.after",
] as const;

/**
 * Register the DeepSeek Harness provider, provisioning the DSH profile it needs,
 * and the subscriptions the client half watches through.
 *
 * Paseo's plugin installer runs no install scripts, so this plugin is
 * self-sufficient: on load it writes `$DSH_HOME/profiles/<name>` and the bridge
 * bundle it carries (see server/bootstrap.ts). Provisioning is best-effort —
 * a filesystem failure is logged and the provider still registers, so the
 * failure surfaces as an honest error when a session tries to start `dsh`.
 * The log must say the profile is **not** ready in that case: a provisioning
 * failure is a different state from "profile ready", and a message that does
 * not name it leaves a half-written or stale bridge looking like a working
 * install.
 *
 * **The three subscriptions are how the composer pills get their data.** Their
 * client half lives in the app's bundle while the data lives in a DSH child
 * process: the client cannot reach `ctx.jobs`/`ctx.goals`/`agentTeam`, and the
 * provider protocol has no request shape for "background jobs / current goal /
 * team board of this agent" (that would be a Paseo protocol extension, not
 * something a plugin may invent). Until 0.16 the only supported channel was a
 * plugin RPC the client polled; 0.16's plugin subscriptions are the same channel
 * with the polling moved to the side that owns the data (`server/pill-feed`):
 * one read per agent, shared by every client watching it, pushed only when the
 * snapshot changes, and stopped when the last subscriber releases.
 *
 * **`goal.control` is the one RPC that stays.** It carries the popover's button
 * presses into DSH's `/goal` command path, and after it succeeds it asks the goal
 * feed to re-read immediately — that is what keeps the pill's phase correct in
 * the same interaction instead of up to one interval later.
 *
 * The rewind-notice arm RPC carries no answer at all. It exists because the
 * handle can only be captured from a callback, and after a daemon restart the
 * user may rewind before any turn hook fires; the client bundle calls it once
 * when it loads, so a connected app always has a captured handle. It is the
 * same capture the hooks above perform — see {@link CAPTURE_HOOKS}.
 */
export default function contribute(server: PluginServerContext) {
  try {
    const provisioned = ensurePaseoProfile();
    process.stderr.write(
      `[dsh-paseo] DSH profile "${provisioned.profile}" ready at ${provisioned.dir}`
        + ` (${provisioned.bridgeFiles} bridge files${provisioned.patchCreated ? ", starter patch written" : ""})\n`,
    );
  } catch (error) {
    process.stderr.write(
      `[dsh-paseo] DSH profile is NOT ready: provisioning failed: `
        + `${error instanceof Error ? error.message : String(error)}. `
        + "The provider is still registered; the previous bridge generation (if any) stays in place, "
        + "and sessions fail if it cannot serve this plugin build\n",
    );
  }

  // Paseo v0.23.0 exposes a plugin-scoped service-account handle directly on
  // `server.paseo`, eliminating the pre-first-hook window and avoiding
  // caller-scoped downscoping; retain callback capture for older hosts.
  if ("paseo" in server && server.paseo) {
    capturePaseo(server.paseo);
  }
  const capture = (context: PluginHandlerContext): void => {
    capturePaseo(context.paseo);
  };
  // Integrated Generative UI server contribution: keeps `registerLifecycleHooks: false`
  // so zero new lifecycle hooks are added; turn-after repair & `render_ui` auto-allow
  // dispatch from the audited observation hooks below.
  const genui = contributeGenUiServer(server, { onContext: capture });
  const cleanups = CAPTURE_HOOKS.map((name) =>
    server.addHook(name, (async (event: unknown, context: PluginHandlerContext) => {
      if (name === "agent.turn.before") {
        genui.handleTurnBefore(event as PluginHookEvents["agent.turn.before"], context);
        return;
      }
      if (name === "agent.turn.after") {
        await genui.handleTurnAfter(event as PluginHookEvents["agent.turn.after"], context);
        return;
      }
      if (name === "agent.permission.before") {
        return await genui.handlePermissionBefore(
          event as PluginHookChecks["agent.permission.before"]["payload"],
          context,
        );
      }
      capture(context);
    }) as never),
  );

  const notifications = createNotificationDispatcher(server.notifications);
  server.registerProvider(
    createDshProvider({
      goalNotifications: notifications,
      prepareDshSession: genui.prepareDshSession,
    }),
  );
  server.registerSettings(timelineStyleSettings);
  server.registerSettings(languageSettings);

  // The DSH Plugins page manages the profile this provider drives. One manager
  // for the whole plugin process: its in-flight job is the page's serialization
  // point, and the write lock it takes is DSH's own (`package.json.lock`), so a
  // page action queues behind a DSH-side install instead of racing it.
  const dshPlugins = new DshPlugins({
    onJobFinished: (event) => {
      if (event.kind === "check") return;
      void notifications.notifyDshPluginJob({
        jobId: event.id,
        kind: event.kind,
        ok: event.ok,
        target: event.target,
        errorDetail: event.errorDetail,
      });
    },
  });
  const disposeDshPlugins = registerDshPluginsRpc(server, dshPlugins);

  // Integrated Antigravity Console server half: multi-account management,
  // fallback, subagents, orchestrator, usage source, and conditional
  // `agent.open.before` hook registration (gated inside `server/antigravity/hooks.ts`
  // by `shouldRegisterAntigravityOpenHookSync()` so pure-DSH hosts never register it).
  const antigravity = registerAntigravityServer(server, {
    onContext: capture,
    notifications,
    applyAgentCreate: genui.applyAgentCreate,
    applySessionOpen: genui.applySessionOpen,
  });

  // Environment & Route Overview + on-demand full Doctor RPCs for Console Settings tab.
  const diagnostics = new DiagnosticsService();
  const disposeDiagnostics = registerDiagnosticsRpc(server, diagnostics, { onCall: capture });

  // Dual-currency pricing store & unified DSH + Antigravity usage analytics.
  const pricingStore = new PricingStore({
    legacyAntigravityPricingPath: antigravity.legacyPricingPath,
  });
  void pricingStore.load().catch(() => undefined);
  antigravity.setPricer((modelId, input, cached, output, at) => {
    const resolver = pricingStore.createResolver();
    const res = resolver.priceCall({
      provider: "antigravity",
      model: modelId,
      tokens: { input, cached, output },
      at,
    });
    if (!res.priced || res.cost === null) return null;
    const costUsd = res.displayCurrency === "CNY" ? res.cost / Math.max(0.01, resolver.usdToCnyRate) : res.cost;
    return { cost: costUsd, priced: true };
  });
  const usageEngine = new UsageStatsEngine({
    pricer: pricingStore,
    antigravityStats: antigravity.stats,
  });
  const disposePricing = registerPricingRpc(server, pricingStore, {
    getSeenModels: () => usageEngine.seenPricingModels({ waitMs: 0 }),
    getConfiguredModels: async () => {
      try {
        const [overview, resolver] = await Promise.all([
          diagnostics.overview(),
          pricingStore.resolver(),
        ]);
        const configured = new Map<string, string>();
        const record = (modelId: string | undefined, providerId: string | undefined, label?: string): void => {
          const trimmedId = modelId?.trim();
          if (!trimmedId) return;
          const key = resolver.resolveKey(trimmedId, providerId);
          if (!key || key === "unknown") return;
          if (!configured.has(key)) {
            configured.set(key, label?.trim() || trimmedId);
          }
        };
        for (const provider of overview.providers) {
          for (const model of provider.models) {
            record(model.id, provider.id, model.name);
          }
        }
        if (overview.route.model) {
          record(overview.route.model, overview.route.provider);
        }
        return configured;
      } catch {
        return new Map<string, string>();
      }
    },
    startAutoSync: true,
    autoSyncDelayMs: 4_000,
    onContext: capture,
  });
  const disposeUsageStats = registerUsageStatsRpc(server, usageEngine, {
    startPrewarm: true,
    prewarmDelayMs: 3_000,
    onContext: capture,
  });

  /**
   * One feed per pill. Each is a singleton for the plugin process, which is what
   * makes "two app windows, one read" true: the second window's subscription
   * joins the running feed instead of starting its own.
   *
   * Only a **read that threw** reaches these log lines; a returned
   * `available: false` is an answer, and the client's pill decides what it means.
   */
  const jobsFeed = createPillFeed<JobsAnswer>({
    read: readAgentJobs,
    isTerminal: (answer) => !answer.available && isTerminalJobsErrorCode(answer.error?.code),
    onError: (message, error) => {
      process.stderr.write(
        `[dsh-paseo] ${message}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
  const goalFeed = createPillFeed<GoalAnswer>({
    read: readAgentGoal,
    isTerminal: (answer) => !answer.available && isTerminalGoalErrorCode(answer.error?.code),
    onError: (message, error) => {
      process.stderr.write(
        `[dsh-paseo] ${message}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
  const teamFeed = createPillFeed<TeamAnswer>({
    read: readAgentTeam,
    isTerminal: (answer) => !answer.available && isTerminalTeamErrorCode(answer.error?.code),
    onError: (message, error) => {
      process.stderr.write(
        `[dsh-paseo] ${message}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });

  // A subscription handler starts the work and returns; the subscription stays
  // open until `signal` aborts. Returning an already-settled promise here would
  // close it on the spot, so the return value is deliberately `void`.
  server.handle(jobsSnapshot, ({ agentId }, context) => {
    capture(context);
    jobsFeed.subscribe(agentId, (answer) => context.push(answer), context.signal);
  });

  server.handle(goalSnapshot, ({ agentId }, context) => {
    capture(context);
    goalFeed.subscribe(agentId, (answer) => context.push(answer), context.signal);
  });

  server.handle(teamSnapshot, ({ agentId }, context) => {
    capture(context);
    teamFeed.subscribe(agentId, (answer) => context.push(answer), context.signal);
  });

  // Event-driven cross-turn live updates for `subagent` / `subagent_fork`
  // timeline cards (zero polling; opened only while a card is `"running"`).
  server.handle(subagentLiveSnapshot, ({ agentId }, context) => {
    capture(context);
    subscribeAgentSubagents(agentId, (event) => context.push(event), context.signal);
  });

  // The jobs popover's stop button. Paseo's own background-task bar
  // (`background_work`) is not forwarded to plugin providers, so stopping a DSH
  // background command is this package's job: the RPC asks the bridge, which
  // calls DSH's registry `kill()`. A refusal is a value (`ok: false` + a shared
  // code), never a quiet success — see `shared/jobs.ts`.
  server.handle(jobsStop, async ({ agentId, jobId }, context) => {
    capture(context);
    return await stopAgentJob(agentId, jobId);
  });

  server.handle(goalControl, async ({ agentId, action, objective, expected }, context) => {
    capture(context);
    const result = await controlAgentGoal(agentId, action, objective, expected);
    if (result.ok || action === "clear") goalFeed.refresh(agentId);
    // DSH's own answer travels verbatim in both directions: a refused command
    // (a paused goal at its round cap rejects `resume`) must reach the popover as
    // the runtime's sentence, never as a success.
    return result.ok
      ? { ok: true, message: result.message }
      : { ok: false, error: result.error };
  });

  const thinkingTranslator = new ThinkingTranslator();
  server.handle(translateThinkingRpc, async ({ text, target, contextHint }, context) => {
    capture(context);
    return thinkingTranslator.translate(text, target, { contextHint });
  });
  server.handle(lookupThinkingCacheRpc, async ({ texts, target, contextHints }, context) => {
    capture(context);
    return { results: await thinkingTranslator.lookupCache(texts, target, contextHints) };
  });
  server.handle(translateToolLabelRpc, async ({ cacheKey, server: mcpServer, tool, target }, context) => {
    capture(context);
    return thinkingTranslator.translateToolLabel(cacheKey, mcpServer, tool, target);
  });
  server.handle(translateCommandSummaryRpc, async ({ mode, text, target }, context) => {
    capture(context);
    return thinkingTranslator.translateCommandSummary(mode, text, target);
  });
  server.handle(translateErrorRpc, async ({ text, target }, context) => {
    capture(context);
    return thinkingTranslator.translateError(text, target);
  });

  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
  const HARD_MAX_IMAGE_BYTES = 24 * 1024 * 1024;
  const IMAGE_MIME: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
  };

  function isWithinRoot(target: string, root: string): boolean {
    const normRoot = root.endsWith(sep) ? root : `${root}${sep}`;
    return target === root || target.startsWith(normRoot);
  }

  server.handle(imagePreviewRpc, async (input, context) => {
    capture(context);
    const empty = {
      dataUri: null,
      mime: null,
      errorCode: null,
      errorDetail: null,
      bytes: null,
      limit: MAX_IMAGE_BYTES,
      tooLarge: false,
    } as const;
    const ref = context.paseo.agents.ref(input.agentId);
    const agentSnapshot = ref.current() ?? (await ref.refresh().catch(() => null))?.agent ?? null;
    if (!agentSnapshot) {
      return { ...empty, errorCode: "unreadable" as const, errorDetail: "Agent not found." };
    }
    const baseCwd = agentSnapshot.cwd || input.cwd || process.cwd();
    const absolute = isAbsolute(input.path) ? resolve(input.path) : resolve(baseCwd, input.path);
    const mime = IMAGE_MIME[extname(absolute).toLowerCase()];
    if (mime === undefined) {
      return { ...empty, errorCode: "unsupported-format" as const };
    }
    try {
      const parentReal = await realpath(dirname(absolute));
      const candidatePath = join(parentReal, basename(absolute));
      const allowedRoots = (
        await Promise.all([
          realpath(baseCwd).catch(() => null),
          realpath(tmpdir()).catch(() => null),
        ])
      ).filter((root): root is string => Boolean(root));
      if (!allowedRoots.some((root) => isWithinRoot(candidatePath, root))) {
        return {
          ...empty,
          mime,
          errorCode: "unreadable" as const,
          errorDetail: "Path is outside the agent workspace.",
        };
      }
      const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
      const fh = await open(candidatePath, constants.O_RDONLY | noFollow);
      try {
        const entry = await fh.stat();
        if (!entry.isFile()) return { ...empty, mime, errorCode: "not-file" as const };
        if (entry.size > HARD_MAX_IMAGE_BYTES) {
          return { ...empty, mime, bytes: entry.size, errorCode: "too-large-hard" as const };
        }
        if (entry.size > MAX_IMAGE_BYTES && input.allowLarge !== true) {
          return {
            ...empty,
            mime,
            bytes: entry.size,
            tooLarge: true,
            errorCode: "too-large" as const,
          };
        }
        const readCap = input.allowLarge === true ? HARD_MAX_IMAGE_BYTES : MAX_IMAGE_BYTES;
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(Math.min(64 * 1024, readCap + 1));
        for (;;) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, readCap + 1 - total), null);
          if (bytesRead <= 0) break;
          total += bytesRead;
          if (total > readCap) {
            if (readCap === HARD_MAX_IMAGE_BYTES) {
              return { ...empty, mime, bytes: total, errorCode: "too-large-hard" as const };
            }
            return { ...empty, mime, bytes: total, tooLarge: true, errorCode: "too-large" as const };
          }
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        }
        const bytes = Buffer.concat(chunks, total);
        return {
          ...empty,
          dataUri: `data:${mime};base64,${bytes.toString("base64")}`,
          mime,
          bytes: bytes.byteLength,
        };
      } finally {
        await fh.close().catch(() => undefined);
      }
    } catch (error) {
      return {
        ...empty,
        mime,
        errorCode: "unreadable" as const,
        errorDetail: error instanceof Error ? error.message : String(error),
      };
    }
  });

  const claudeToolSummaries = new ClaudeToolSummariesReader();
  server.handle(claudeToolSummariesRpc, async ({ agentId }, context) => {
    capture(context);
    return claudeToolSummaries.readForAgent(context.paseo, agentId);
  });

  server.handle(rewindNoticeArm, (_input, context) => {
    capture(context);
    return {};
  });

  server.handle(capabilitiesGetRpc, async (_input, context) => {
    capture(context);
    const [dshPresence, agyPresence] = await Promise.all([
      detectDshPresence(),
      antigravity.detectPresence(),
    ]);
    return buildCapabilitiesSnapshot({
      dshInstalled: dshPresence.dshInstalled,
      hasDshSessions: dshPresence.hasDshSessions,
      agyInstalled: agyPresence.agyInstalled,
      hasAntigravityData: agyPresence.hasAntigravityData,
      hasAntigravityAccounts: agyPresence.hasAntigravityAccounts,
    });
  });

  return async () => {
    const stopped = [thinkingTranslator.dispose(), antigravity.dispose()];
    claudeToolSummaries.dispose();
    genui.dispose();
    disposeUsageStats();
    disposePricing();
    disposeDiagnostics();
    disposeDshPlugins();
    for (const cleanup of cleanups) stopped.push(Promise.resolve(cleanup()));
    jobsFeed.dispose();
    goalFeed.dispose();
    teamFeed.dispose();
    await Promise.all(stopped);
  };
}
