/**
 * Integrated Generative UI server contribution for `paseo-dsh`.
 *
 * Architectural guardrails (see `AGENTS.md` and `harness/lifecycle-hook-check.cjs`):
 * - NEVER registers `agent.open.before` or `agent.create.before` (and never uses
 *   deprecated `server.before()` / `server.on()`), so pure-DSH hosts never incur
 *   Paseo's `invalidatePluginSessions()` reloads across plugin restarts.
 * - Exposes `handleTurnAfter` and `handlePermissionBefore` so `index.server.ts`
 *   can dispatch them from its existing audited observation hooks without changing
 *   the hook allowlist, OR opt into `registerLifecycleHooks: true` (using `addHook`
 *   for `agent.turn.after` and `agent.permission.before` only).
 * - Exposes `prepareDshSession` (for `server/provider.ts`) and `applySessionOpen`
 *   (for the already-gated Antigravity `agent.open.before` path) to inject
 *   `BB_THREAD_STORAGE` / `PASEO_THREAD_STORAGE`, GenUI system prompt instructions,
 *   and `render_ui` safely without registering any new `before` hook.
 *
 * @module dsh-paseo/server/genui
 */
import { mkdir } from "node:fs/promises";
import type {
  PluginAgentPermissionDecision,
  PluginHandlerContext,
  PluginHookChecks,
  PluginHookContext,
  PluginHookEvents,
  PluginHookRequests,
  PluginServerContext,
  PluginSessionOpenRequest,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { isAntigravityProvider } from "../../shared/antigravity/contracts";
import { PROVIDER_ID } from "../../shared/provider";
import { checkSpec, renderReplyMarkdown, repairRequest, REPAIR_MARKER } from "../../shared/genui/fallback";
import { buildGenUiInstructions, GENUI_MARKER, type GenUiPromptOptions } from "../../shared/genui/instructions";
import { parsePullRequestTarget } from "../../shared/genui/core/project";
import {
  appendDemoRpc,
  checkUiRpc,
  galleryAudioRpc,
  galleryDataRpc,
  galleryGetRpc,
  galleryImageRpc,
  galleryListRpc,
  genuiInstructionsRpc,
  loadAudioRpc,
  loadDataRpc,
  loadImageRpc,
  fileInfoRpc,
  fileDownloadRpc,
  projectChangesRpc,
  projectCommitsRpc,
  projectEnvironmentRpc,
  projectEnvironmentsRpc,
  projectPatchesRpc,
  projectPullRequestRpc,
  projectThreadsRpc,
  renderMarkdownRpc,
  sketchFontRpc,
  uiExamplesRpc,
  webGeocodeRpc,
  webImageRpc,
  webSearchRpc,
  webTileRpc,
} from "../../shared/genui/rpc";
import { GENUI_BLOCK_KIND } from "../../shared/genui/segment";
import {
  GENUI_SETTINGS_DEFAULTS,
  genuiSettings,
  parseFolders,
  type GenUiSettingsValues,
} from "../../shared/genui/settings";
import {
  agentStorageDir,
  examplesReport,
  listGallery,
  loadAgentAudio,
  statAgentFile,
  downloadAgentFile,
  loadAgentFile,
  loadAgentImage,
  loadGalleryAudio,
  loadGalleryFile,
  loadGalleryImage,
  readGallerySpec,
  setExtraLoadFolders,
  sketchFontDataUrl,
} from "./data-source";
import {
  createProjectReader,
  readProjectChanges,
  readProjectCommits,
  readProjectEnvironment,
  readProjectEnvironments,
  readProjectPatches,
  readProjectPullRequest,
  readProjectThreads,
} from "./project";
import { renderUiTool } from "./render-tool";
import { createWebLookups } from "./web/lookups";

export const DEFAULT_DEMO_SPEC = `$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Estimate", [
  Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]),
  Metric("Total", "$" + fmt(price * $seats), note: $seats + " seats on " + $plan),
  Button("Go with " + $plan, Send("Go with " + $plan + " (" + $seats + " seats)"), variant: "primary")
])`;

const RENDER_UI_PERMISSION_RE = /^(mcp__paseo__|paseo\.)render_ui$/;

/** Put this in an agent's system prompt to keep the GenUI instructions out of it. */
export const GENUI_OFF_MARKER = "[paseo-plugin-genui:off]";
/** Metadata key persisted on opted-out agents so session-open and turn-after hooks honor it. */
export const GENUI_SKIP_METADATA_KEY = "dsh-paseo.genui.skip";
/** paseo-bots opens every bot chat's system prompt with this line (shared/bot.ts promptSections). */
export const PASEO_BOTS_PERSONA = /^You are .+, a personal bot running inside Paseo\./;

const MAX_REPAIRED_TURNS = 500;

export function isRenderUiPermissionName(name: string): boolean {
  return RENDER_UI_PERMISSION_RE.test(name);
}

/**
 * Surfaces that draw replies as plain Markdown (paseo-bots chats) show ```ui blocks as raw code,
 * so their agents must not be told to write them. Any agent can also opt out by placing
 * `GENUI_OFF_MARKER` in its system prompt.
 */
export function shouldSkipGenUiInstructions(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return prompt.includes(GENUI_OFF_MARKER) || PASEO_BOTS_PERSONA.test(prompt);
}

export function settingsToPromptOptions(
  settings: Partial<GenUiSettingsValues>,
): GenUiPromptOptions {
  return {
    profile: settings.promptProfile ?? GENUI_SETTINGS_DEFAULTS.promptProfile,
    webLookups: settings.webLookups ?? GENUI_SETTINGS_DEFAULTS.webLookups,
    extraFolders: parseFolders(settings.extraFolders ?? GENUI_SETTINGS_DEFAULTS.extraFolders),
    includeMedia: settings.includeMedia ?? GENUI_SETTINGS_DEFAULTS.includeMedia,
    includeWidgets: settings.includeWidgets ?? GENUI_SETTINGS_DEFAULTS.includeWidgets,
    includeMultimodalEvidence:
      settings.includeMultimodalEvidence ?? GENUI_SETTINGS_DEFAULTS.includeMultimodalEvidence,
    includeHtmlApp: settings.includeHtmlApp ?? GENUI_SETTINGS_DEFAULTS.includeHtmlApp,
    includeDraft: settings.includeDraft ?? GENUI_SETTINGS_DEFAULTS.includeDraft,
  };
}

/**
 * Pure helper that merges GenUI instructions into a session's system prompt
 * idempotently using `GENUI_MARKER`.
 */
export function appendGenUiInstructionsToPrompt(
  existing: string | undefined,
  settings: Pick<GenUiSettingsValues, "autoInstructions" | "webLookups" | "extraFolders"> &
    Partial<GenUiSettingsValues>,
): string | undefined {
  if (!settings.autoInstructions) return existing;
  const current = existing ?? "";
  if (current.includes(GENUI_MARKER) || shouldSkipGenUiInstructions(current)) return existing;
  return [current, buildGenUiInstructions(settingsToPromptOptions(settings))]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export interface DshGenUiSessionInput {
  readonly agentId?: string;
  readonly systemPrompt?: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface DshGenUiSessionPrepared {
  readonly systemPrompt?: string;
  readonly env: Record<string, string>;
  readonly storageDir: string | null;
}

export interface ContributeGenUiServerOptions {
  /** Optional observer invoked with each RPC/hook handler context (e.g. to capture `PaseoApi`). */
  readonly onContext?: (context: PluginHandlerContext) => void;
  /**
   * When `true`, registers `agent.turn.after` (auto-repair) and
   * `agent.permission.before` (auto-allow `render_ui`) via `server.addHook`.
   * Defaults to `false` so `index.server.ts` can reuse its existing audited
   * observation hooks without expanding the `lifecycle-hook-check.cjs` allowlist.
   *
   * Regardless of this flag, `agent.open.before` and `agent.create.before` are
   * NEVER registered by GenUI.
   */
  readonly registerLifecycleHooks?: boolean;
}

export interface GenUiServerHandle {
  readonly settings: PluginSettings<typeof genuiSettings.schema>;
  readonly getSettings: () => Promise<GenUiSettingsValues>;
  /**
   * Dispatch from an existing `agent.turn.before` hook to advance per-agent turn
   * epochs so any in-flight auto-repair from an older turn immediately aborts.
   */
  readonly handleTurnBefore: (
    event: PluginHookEvents["agent.turn.before"],
    context: PluginHookContext | PluginHandlerContext,
  ) => void;
  /**
   * Dispatch from an existing `agent.turn.after` hook to trigger one-shot repair
   * of broken ```` ```ui ```` blocks in completed top-level agent replies.
   */
  readonly handleTurnAfter: (
    event: PluginHookEvents["agent.turn.after"],
    context: PluginHookContext | PluginHandlerContext,
  ) => Promise<void>;
  /**
   * Dispatch from an existing `agent.permission.before` hook to auto-allow
   * `render_ui` tool permission prompts.
   */
  readonly handlePermissionBefore: (
    event: PluginHookChecks["agent.permission.before"]["payload"],
    context: PluginHookContext | PluginHandlerContext,
  ) => Promise<PluginAgentPermissionDecision>;
  /**
   * Safe zero-hook session preparation for DSH provider sessions (`server/provider.ts`):
   * creates `$BB_THREAD_STORAGE` / `$PASEO_THREAD_STORAGE` and merges GenUI instructions
   * into `systemPrompt` without registering `agent.open.before` or `agent.create.before`.
   */
  readonly prepareDshSession: (input: DshGenUiSessionInput) => Promise<DshGenUiSessionPrepared>;
  /**
   * Optional transformer invoked inside the existing `agent.create.before` hook:
   * - Persists `dsh-paseo.genui.skip: true` on agents opted out via `GENUI_OFF_MARKER` or
   *   `PASEO_BOTS_PERSONA` (so `applySessionOpen` and `handleTurnAfter` honor opt-out too).
   * - Appends GenUI instructions to non-DSH, non-Antigravity providers (e.g. Codex, Claude)
   *   when `autoInstructions` is enabled, without registering any new lifecycle hook.
   */
  readonly applyAgentCreate: (
    request: PluginHookRequests["agent.create.before"],
  ) => Promise<PluginHookRequests["agent.create.before"] | undefined>;
  /**
   * Optional helper for an ALREADY-gated `agent.open.before` hook (such as Antigravity's
   * conditional hook): injects `BB_THREAD_STORAGE` / `PASEO_THREAD_STORAGE`,
   * `appendSystemPrompt` (when supported by `request.capabilities`), and `renderUiTool`
   * (when supported by `request.capabilities`).
   */
  readonly applySessionOpen: (request: PluginSessionOpenRequest) => Promise<PluginSessionOpenRequest>;
  readonly dispose: () => void;
}

export function contributeGenUiServer(
  server: PluginServerContext,
  options: ContributeGenUiServerOptions = {},
): GenUiServerHandle {
  const settings = server.registerSettings(genuiSettings);
  let cachedSettings: GenUiSettingsValues = { ...GENUI_SETTINGS_DEFAULTS };

  const applySettingsValues = (values: GenUiSettingsValues): void => {
    cachedSettings = values;
    setExtraLoadFolders(parseFolders(values.extraFolders));
  };

  const readSettingsValues = async (): Promise<GenUiSettingsValues> => {
    try {
      const state = await settings.read();
      if (state.status === "ready") {
        applySettingsValues(state.values);
        return state.values;
      }
    } catch {
      // Fall back to cached/default settings when host store is unavailable.
    }
    return cachedSettings;
  };

  void readSettingsValues();
  const unsubscribeSettings =
    typeof settings?.subscribe === "function"
      ? settings.subscribe((state) => {
          if (state.status === "ready") applySettingsValues(state.values);
        })
      : () => {};

  const web = createWebLookups(
    async () => (await readSettingsValues()).webLookups,
    () => cachedSettings.webLookups,
  );

  const findImage = async (query: string) => {
    const found = await web.search(query);
    return found.ok ? found.image : null;
  };

  const repairedTurns = new Map<string, "checking" | "sent">();
  const turnEpochByAgent = new Map<string, number>();
  let turnEpochSeq = 0;

  const rememberTurnState = (key: string, state: "checking" | "sent"): void => {
    repairedTurns.delete(key);
    repairedTurns.set(key, state);
    if (repairedTurns.size > MAX_REPAIRED_TURNS) {
      for (const [candidate, status] of repairedTurns.entries()) {
        if (status !== "checking") {
          repairedTurns.delete(candidate);
          break;
        }
      }
      if (repairedTurns.size > MAX_REPAIRED_TURNS) {
        const oldest = repairedTurns.keys().next().value;
        if (oldest !== undefined) repairedTurns.delete(oldest);
      }
    }
  };

  type TailEntry = {
    readonly turnId?: string | null;
    readonly item: { readonly type: string; readonly text?: string };
  };

  const selectStrictTurnEntries = (entries: readonly TailEntry[], turnId: string): readonly TailEntry[] =>
    entries.filter((entry) => entry.turnId === turnId);

  const hasRepairMarkerInTail = (entries: readonly TailEntry[], turnId: string): boolean => {
    for (const entry of entries) {
      if (
        entry.item.type === "user_message" &&
        typeof entry.item.text === "string" &&
        entry.item.text.startsWith(REPAIR_MARKER) &&
        (entry.turnId === turnId || entry.turnId == null || entry.turnId === "")
      ) {
        return true;
      }
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (entry.item.type === "user_message") {
        return typeof entry.item.text === "string" && entry.item.text.startsWith(REPAIR_MARKER);
      }
    }
    return false;
  };

  const handleTurnBefore: GenUiServerHandle["handleTurnBefore"] = (event, context) => {
    options.onContext?.(context);
    const agentId = event?.agent?.id;
    if (typeof agentId !== "string" || agentId === "") return;
    turnEpochByAgent.delete(agentId);
    turnEpochByAgent.set(agentId, ++turnEpochSeq);
    if (turnEpochByAgent.size > 1000) {
      const oldest = turnEpochByAgent.keys().next().value;
      if (oldest !== undefined) turnEpochByAgent.delete(oldest);
    }
  };

  const handleTurnAfter: GenUiServerHandle["handleTurnAfter"] = async (event, context) => {
    options.onContext?.(context);
    if (!event?.outcome || event.outcome.kind !== "completed" || event.agent?.parentAgentId) return;
    const turnId = typeof event.turnId === "string" ? event.turnId.trim() : "";
    if (turnId === "") return;
    if (event.agent?.metadata?.[GENUI_SKIP_METADATA_KEY] === true) return;
    if (typeof context?.paseo?.agents?.ref !== "function") return;

    const startEpoch = turnEpochByAgent.get(event.agent.id) ?? 0;

    const current = await readSettingsValues();
    if (!current.autoInstructions || !current.autoRepair) return;
    if ((turnEpochByAgent.get(event.agent.id) ?? 0) !== startEpoch) return;

    const agent = context.paseo.agents.ref(event.agent.id);
    const currentSnapshot = typeof agent.current === "function" ? agent.current() : undefined;
    if (currentSnapshot?.metadata?.[GENUI_SKIP_METADATA_KEY] === true) return;

    const turnKey = `${event.agent.id}:${turnId}`;
    if (repairedTurns.has(turnKey)) return;
    rememberTurnState(turnKey, "checking");

    try {
      const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      if (page.error || !Array.isArray(page.entries) || page.entries.length === 0) return;
      if ((turnEpochByAgent.get(event.agent.id) ?? 0) !== startEpoch) return;

      const rawEntries = page.entries as readonly TailEntry[];
      // Check REPAIR_MARKER before filtering by turnId so an untagged repair prompt still stops loops.
      if (hasRepairMarkerInTail(rawEntries, turnId)) return;

      // Require confirmed turnId match; never fall back to the whole page when turnIds are missing.
      const entries = selectStrictTurnEntries(rawEntries, turnId);
      if (entries.length === 0) return;

      const items = entries.map((entry) => entry.item);
      const lastUser = items.findLastIndex((item) => item.type === "user_message");
      const reply = items
        .slice(lastUser + 1)
        .flatMap((item) =>
          item.type === "assistant_message" && typeof item.text === "string" ? [item.text] : [],
        );
      if (reply.length === 0) return;

      const request = await repairRequest(reply, (req) =>
        loadAgentFile(context.paseo, event.agent.id, req.path, req),
      );
      if (request === null) return;

      // Re-verify right before sending: refetch first so Paseo updates `agent.current()`,
      // then check live status, turn epoch, opt-out metadata, and latest tail turnId.
      const latestPage = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      if (latestPage.error || !Array.isArray(latestPage.entries) || latestPage.entries.length === 0) return;
      if ((turnEpochByAgent.get(event.agent.id) ?? 0) !== startEpoch) return;

      const liveSnapshot = typeof agent.current === "function" ? agent.current() : undefined;
      if (liveSnapshot?.activeTurn || liveSnapshot?.status === "running") return;
      if (liveSnapshot?.metadata?.[GENUI_SKIP_METADATA_KEY] === true) return;

      const latestEntries = latestPage.entries as readonly TailEntry[];
      if (hasRepairMarkerInTail(latestEntries, turnId)) return;
      const latestTurnEntries = selectStrictTurnEntries(latestEntries, turnId);
      if (latestTurnEntries.length === 0) return;
      const latestTailTurnId = [...latestEntries]
        .reverse()
        .find((entry) => typeof entry.turnId === "string" && entry.turnId.length > 0)?.turnId;
      if (latestTailTurnId !== turnId) return;

      await agent.send(request, { activeTurnBehavior: "queue" });
      rememberTurnState(turnKey, "sent");
    } finally {
      if (repairedTurns.get(turnKey) === "checking") {
        repairedTurns.delete(turnKey);
      }
    }
  };

  const handlePermissionBefore: GenUiServerHandle["handlePermissionBefore"] = async (event, context) => {
    options.onContext?.(context);
    if (typeof event?.request?.name !== "string" || !isRenderUiPermissionName(event.request.name)) {
      return undefined;
    }
    // Paseo v0.23.0 evaluates `agent.permission.before` as a blocking check hook
    // before adding the request to `agent.pendingPermissions`; returning
    // `{ type: "allow" }` approves `render_ui` inline without triggering the
    // fail-closed deny caused by calling `respondToPermission` prematurely.
    return { type: "allow" };
  };

  const prepareDshSession: GenUiServerHandle["prepareDshSession"] = async (input) => {
    const current = await readSettingsValues();
    const env: Record<string, string> = { ...input.env };
    let storageDir: string | null = null;
    const effectiveAgentId = input.agentId?.trim() || env["PASEO_AGENT_ID"]?.trim() || "";
    if (effectiveAgentId !== "") {
      storageDir = env["BB_THREAD_STORAGE"]?.trim() || agentStorageDir(effectiveAgentId);
      await mkdir(storageDir, { recursive: true }).catch(() => undefined);
      if (!env["BB_THREAD_STORAGE"]) env["BB_THREAD_STORAGE"] = storageDir;
      if (!env["PASEO_THREAD_STORAGE"]) env["PASEO_THREAD_STORAGE"] = storageDir;
    }
    const systemPrompt = appendGenUiInstructionsToPrompt(input.systemPrompt, current);
    return { systemPrompt, env, storageDir };
  };

  const applyAgentCreate: GenUiServerHandle["applyAgentCreate"] = async (request) => {
    const metadata = request.metadata ?? {};
    const skip =
      metadata[GENUI_SKIP_METADATA_KEY] === true ||
      shouldSkipGenUiInstructions(request.config.systemPrompt);
    if (skip) {
      if (metadata[GENUI_SKIP_METADATA_KEY] === true) return undefined;
      return {
        ...request,
        metadata: {
          ...metadata,
          [GENUI_SKIP_METADATA_KEY]: true,
        },
      };
    }

    // DSH uses `prepareDshSession` and Antigravity uses `applySessionOpen` so both keep
    // dynamic settings reactivity and avoid double injection. Other providers (e.g. Codex,
    // Claude) receive GenUI instructions at agent creation without adding any `open.before` hook.
    if (request.config.provider === PROVIDER_ID || isAntigravityProvider(request.config.provider)) {
      return undefined;
    }

    const current = await readSettingsValues();
    const nextPrompt = appendGenUiInstructionsToPrompt(request.config.systemPrompt, current);
    if (nextPrompt === request.config.systemPrompt) return undefined;
    return {
      ...request,
      config: {
        ...request.config,
        systemPrompt: nextPrompt,
      },
    };
  };

  const applySessionOpen: GenUiServerHandle["applySessionOpen"] = async (request) => {
    const current = await readSettingsValues();
    const requestEnv = request.env ?? {};
    const storageDir = requestEnv["BB_THREAD_STORAGE"]?.trim() || agentStorageDir(request.agentId);
    await mkdir(storageDir, { recursive: true }).catch(() => undefined);

    const existingPrompt = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
    const baseSystemPrompt =
      typeof (request as { systemPrompt?: unknown }).systemPrompt === "string"
        ? (request as { systemPrompt?: string }).systemPrompt
        : undefined;
    const optOutPrompt =
      request.metadata?.[GENUI_SKIP_METADATA_KEY] === true ||
      shouldSkipGenUiInstructions(baseSystemPrompt) ||
      existingPrompt.some((part) => shouldSkipGenUiInstructions(part));
    const alreadyHasPrompt =
      Boolean(baseSystemPrompt?.includes(GENUI_MARKER)) ||
      existingPrompt.some((part) => part.includes(GENUI_MARKER));
    const shouldAppendPrompt =
      request.purpose !== "history" &&
      current.autoInstructions &&
      Boolean(request.capabilities?.appendSystemPrompt) &&
      !alreadyHasPrompt &&
      !optOutPrompt;
    const appendSystemPrompt = shouldAppendPrompt
      ? [...existingPrompt, buildGenUiInstructions(settingsToPromptOptions(current))]
      : request.appendSystemPrompt;

    const existingTools = Array.isArray(request.tools) ? request.tools : [];
    const alreadyHasRenderTool = existingTools.some((tool) => tool.name === renderUiTool.name);
    const shouldAttachTool =
      request.purpose !== "history" &&
      current.autoInstructions &&
      Boolean(request.capabilities?.tools) &&
      !alreadyHasRenderTool &&
      !optOutPrompt;

    return {
      ...request,
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      ...(Array.isArray(request.tools) || shouldAttachTool
        ? { tools: shouldAttachTool ? [...existingTools, renderUiTool] : existingTools }
        : {}),
      env: {
        ...requestEnv,
        BB_THREAD_STORAGE: storageDir,
        PASEO_THREAD_STORAGE: storageDir,
      },
    };
  };

  const hookCleanups: Array<() => void> = [];
  if (options.registerLifecycleHooks === true) {
    hookCleanups.push(
      server.addHook("agent.turn.before", async (event, ctx) => {
        handleTurnBefore(event, ctx);
      }),
      server.addHook("agent.turn.after", handleTurnAfter),
      server.addHook("agent.permission.before", handlePermissionBefore),
    );
  }

  server.handle(loadDataRpc, ({ agentId, path, raw }, ctx) => {
    options.onContext?.(ctx);
    return loadAgentFile(ctx.paseo, agentId, path, { raw });
  });
  server.handle(loadImageRpc, ({ agentId, path }, ctx) => {
    options.onContext?.(ctx);
    return loadAgentImage(ctx.paseo, agentId, path);
  });
  server.handle(loadAudioRpc, ({ agentId, path }, ctx) => {
    options.onContext?.(ctx);
    return loadAgentAudio(ctx.paseo, agentId, path);
  });

  server.handle(fileInfoRpc, ({ agentId, path }, ctx) => {
    options.onContext?.(ctx);
    return statAgentFile(ctx.paseo, agentId, path);
  });
  server.handle(fileDownloadRpc, ({ agentId, path }, ctx) => {
    options.onContext?.(ctx);
    return downloadAgentFile(ctx.paseo, agentId, path);
  });

  server.handle(renderMarkdownRpc, async ({ agentId, text }, ctx) => {
    options.onContext?.(ctx);
    const markdown = await renderReplyMarkdown(
      text,
      (req) => loadAgentFile(ctx.paseo, agentId, req.path, req),
      findImage,
      createProjectReader(ctx.paseo, agentId),
    );
    return { markdown };
  });

  server.handle(checkUiRpc, ({ agentId, spec }, ctx) => {
    options.onContext?.(ctx);
    return checkSpec(
      spec,
      (req) => loadAgentFile(ctx.paseo, agentId, req.path, req),
      findImage,
      createProjectReader(ctx.paseo, agentId),
    );
  });

  server.handle(uiExamplesRpc, ({ components }, ctx) => {
    options.onContext?.(ctx);
    return examplesReport(components);
  });

  server.handle(galleryListRpc, async (_input, ctx) => {
    options.onContext?.(ctx);
    return { names: await listGallery() };
  });
  server.handle(galleryGetRpc, async ({ name }, ctx) => {
    options.onContext?.(ctx);
    return { source: await readGallerySpec(name) };
  });
  server.handle(galleryDataRpc, ({ path, raw }, ctx) => {
    options.onContext?.(ctx);
    return loadGalleryFile(path, { raw });
  });
  server.handle(galleryImageRpc, ({ path }, ctx) => {
    options.onContext?.(ctx);
    return loadGalleryImage(path);
  });
  server.handle(galleryAudioRpc, ({ path }, ctx) => {
    options.onContext?.(ctx);
    return loadGalleryAudio(path);
  });
  server.handle(sketchFontRpc, async (_input, ctx) => {
    options.onContext?.(ctx);
    return { dataUrl: await sketchFontDataUrl() };
  });

  server.handle(webImageRpc, ({ url }, ctx) => {
    options.onContext?.(ctx);
    return web.image(url);
  });
  server.handle(webSearchRpc, ({ query }, ctx) => {
    options.onContext?.(ctx);
    return web.search(query);
  });
  server.handle(webGeocodeRpc, ({ name, near }, ctx) => {
    options.onContext?.(ctx);
    return web.geocode(name, near);
  });
  server.handle(webTileRpc, ({ z, x, y }, ctx) => {
    options.onContext?.(ctx);
    return web.tile(z, x, y);
  });

  server.handle(projectChangesRpc, ({ agentId, target, paths }, ctx) => {
    options.onContext?.(ctx);
    return readProjectChanges(ctx.paseo, agentId, target, paths);
  });
  server.handle(projectPatchesRpc, ({ agentId, target, paths }, ctx) => {
    options.onContext?.(ctx);
    return readProjectPatches(ctx.paseo, agentId, target, paths);
  });
  server.handle(projectCommitsRpc, ({ agentId }, ctx) => {
    options.onContext?.(ctx);
    return readProjectCommits(ctx.paseo, agentId);
  });
  server.handle(projectPullRequestRpc, ({ agentId, target }, ctx) => {
    options.onContext?.(ctx);
    const parsed = parsePullRequestTarget(target);
    if (!parsed.ok) return { ok: false as const, reason: "invalid" as const, message: parsed.error };
    return readProjectPullRequest(ctx.paseo, agentId, parsed.value);
  });
  server.handle(projectThreadsRpc, ({ agentId, ids }, ctx) => {
    options.onContext?.(ctx);
    return readProjectThreads(ctx.paseo, agentId, ids);
  });
  server.handle(projectEnvironmentsRpc, ({ agentId }, ctx) => {
    options.onContext?.(ctx);
    return readProjectEnvironments(ctx.paseo, agentId, false);
  });
  server.handle(projectEnvironmentRpc, ({ agentId, environmentId }, ctx) => {
    options.onContext?.(ctx);
    return readProjectEnvironment(ctx.paseo, agentId, environmentId);
  });

  let demoSeq = 0;
  server.handle(appendDemoRpc, async ({ agentId, component }, ctx) => {
    options.onContext?.(ctx);
    let code = DEFAULT_DEMO_SPEC;
    let name = "Estimate";
    if (component && component.trim() !== "") {
      try {
        code = await readGallerySpec(component.trim());
        name = component.trim();
      } catch {
        // Fall back to default demo spec if the named gallery file doesn't exist
      }
    }
    const id = `genui-demo-${Date.now()}-${++demoSeq}`;
    await ctx.paseo.agents.ref(agentId).timeline.append({
      type: "plugin",
      id,
      kind: GENUI_BLOCK_KIND,
      version: 1,
      data: {
        language: "ui",
        code,
        complete: true,
        fenceIndex: 0,
        messageId: id,
        phase: "complete",
      },
    });
    return { appended: true, name };
  });

  server.handle(genuiInstructionsRpc, async (_input, ctx) => {
    options.onContext?.(ctx);
    const current = await readSettingsValues();
    return {
      instructions: buildGenUiInstructions(settingsToPromptOptions(current)),
    };
  });

  return {
    settings,
    getSettings: readSettingsValues,
    handleTurnBefore,
    handleTurnAfter,
    handlePermissionBefore,
    prepareDshSession,
    applyAgentCreate,
    applySessionOpen,
    dispose: () => {
      unsubscribeSettings();
      repairedTurns.clear();
      turnEpochByAgent.clear();
      for (const cleanup of hookCleanups) cleanup();
    },
  };
}

export { agentStorageDir, renderUiTool };
