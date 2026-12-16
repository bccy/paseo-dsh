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
  PluginHandlerContext,
  PluginHookContext,
  PluginHookEvents,
  PluginServerContext,
  PluginSessionOpenRequest,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { checkSpec, renderReplyMarkdown, repairRequest, REPAIR_MARKER } from "../../shared/genui/fallback";
import { buildFullInstructions, GENUI_MARKER } from "../../shared/genui/instructions";
import { parsePullRequestTarget } from "../../shared/genui/core/project";
import {
  appendDemoRpc,
  checkUiRpc,
  galleryAudioRpc,
  galleryDataRpc,
  galleryGetRpc,
  galleryImageRpc,
  galleryListRpc,
  loadAudioRpc,
  loadDataRpc,
  loadImageRpc,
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
/** paseo-bots opens every bot chat's system prompt with this line (shared/bot.ts promptSections). */
export const PASEO_BOTS_PERSONA = /^You are .+, a personal bot running inside Paseo\./;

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

/**
 * Pure helper that merges GenUI instructions into a session's system prompt
 * idempotently using `GENUI_MARKER`.
 */
export function appendGenUiInstructionsToPrompt(
  existing: string | undefined,
  settings: Pick<GenUiSettingsValues, "autoInstructions" | "webLookups" | "extraFolders">,
): string | undefined {
  if (!settings.autoInstructions) return existing;
  const current = existing ?? "";
  if (current.includes(GENUI_MARKER) || shouldSkipGenUiInstructions(current)) return existing;
  const extraFolders = parseFolders(settings.extraFolders);
  return [current, buildFullInstructions(settings.webLookups, extraFolders)]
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
    event: PluginHookEvents["agent.permission.before"],
    context: PluginHookContext | PluginHandlerContext,
  ) => Promise<void>;
  /**
   * Safe zero-hook session preparation for DSH provider sessions (`server/provider.ts`):
   * creates `$BB_THREAD_STORAGE` / `$PASEO_THREAD_STORAGE` and merges GenUI instructions
   * into `systemPrompt` without registering `agent.open.before` or `agent.create.before`.
   */
  readonly prepareDshSession: (input: DshGenUiSessionInput) => Promise<DshGenUiSessionPrepared>;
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

  const handleTurnAfter: GenUiServerHandle["handleTurnAfter"] = async (event, context) => {
    options.onContext?.(context);
    if (!event?.outcome || event.outcome.kind !== "completed" || event.agent?.parentAgentId) return;
    if (typeof context?.paseo?.agents?.ref !== "function") return;
    const current = await readSettingsValues();
    if (!current.autoInstructions || !current.autoRepair) return;
    const agent = context.paseo.agents.ref(event.agent.id);
    const page = await agent.timeline.refetch({ direction: "tail", limit: 40 });
    if (page.error) return;
    const items = page.entries.map((entry) => entry.item);
    const lastUser = items.findLastIndex((item) => item.type === "user_message");
    if (
      lastUser >= 0 &&
      items[lastUser]?.type === "user_message" &&
      items[lastUser].text.startsWith(REPAIR_MARKER)
    ) {
      return;
    }
    const reply = items
      .slice(lastUser + 1)
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []));
    const request = await repairRequest(reply, (req) =>
      loadAgentFile(context.paseo, event.agent.id, req.path, req),
    );
    if (request !== null) await agent.send(request);
  };

  const handlePermissionBefore: GenUiServerHandle["handlePermissionBefore"] = async (event, context) => {
    options.onContext?.(context);
    if (typeof event?.request?.name !== "string" || !isRenderUiPermissionName(event.request.name)) return;
    if (typeof context?.paseo?.agents?.ref !== "function") return;
    await context.paseo.agents.ref(event.agent.id).respondToPermission({
      requestId: event.request.id,
      response: { behavior: "allow" },
    });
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
      shouldSkipGenUiInstructions(baseSystemPrompt) ||
      existingPrompt.some((part) => shouldSkipGenUiInstructions(part));
    const alreadyHasPrompt = existingPrompt.some((part) => part.includes(GENUI_MARKER));
    const shouldAppendPrompt =
      request.purpose !== "history" &&
      current.autoInstructions &&
      Boolean(request.capabilities?.appendSystemPrompt) &&
      !alreadyHasPrompt &&
      !optOutPrompt;
    const appendSystemPrompt = shouldAppendPrompt
      ? [...existingPrompt, buildFullInstructions(current.webLookups, parseFolders(current.extraFolders))]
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

  return {
    settings,
    getSettings: readSettingsValues,
    handleTurnAfter,
    handlePermissionBefore,
    prepareDshSession,
    applySessionOpen,
    dispose: () => {
      unsubscribeSettings();
      for (const cleanup of hookCleanups) cleanup();
    },
  };
}

export { agentStorageDir, renderUiTool };
