/**
 * Client-side contributions for the DeepSeek Harness provider.
 *
 * Paseo's stock timeline draws reasoning as a collapsed tool-like row labelled
 * "Thinking". dsh web instead shows a thought as one line that keeps scrolling
 * while the model thinks and expands only when clicked; this entry point
 * replaces that row.
 *
 * Tool calls keep Paseo's own icon and single-line shape, but get a formatted
 * expanded view: a code block for output and coloured lines for an edit diff.
 * Without this, expanding an edit showed a flat block with no structure.
 *
 * The plugin's server half still owns the provider; this half only changes how
 * the already-delivered timeline items are drawn.
 *
 * @module dsh-paseo/index.client
 */
import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginGlobalCommandContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { contributeAntigravityClient } from "./client/antigravity";
import { contributeCustomThemes } from "./client/custom-themes";
import { contributeDocumentPreview } from "./client/document-preview";
import { ConsoleDiagnosticsSection } from "./client/console-diagnostics";
import {
  CONSOLE_SCREEN_ID,
  DshConsoleScreen,
  defaultConsoleTab,
  requestConsoleTab,
  requestUsageConversationFocus,
  type ConsoleTabRenderContext,
} from "./client/console-screen";
import { PASEO_MARK_SVG } from "./client/paseo-mark-svg";
import { guardCleanup, installFatalGuard, report } from "./client/dsh-plugins-guard";
import { startAgentActivityMonitor } from "./client/agent-activity-monitor";
import { isAppActiveNow, subscribeAppActive } from "./client/app-active";
import {
  createCombinedAgentVisibilityBridge,
  registerAgentVisibilityHost,
} from "./client/agent-visibility";
import { StreamingAssistantMessage } from "./client/assistant-stream";
import {
  createLiveStreamTracker,
  shouldStreamAssistantMessage,
} from "./client/assistant-stream-blocks";
import {
  contributeGenUiClient,
  createGenUiPlayAudio,
  GENUI_BLOCK_KIND,
  GenUiConsoleTab,
  splitAssistantGenUiTimeline,
} from "./client/genui";
import { contributeGoalPill } from "./client/goal-pill";
import { InlineThinking } from "./client/inline-thinking";
import { yieldRowPulse } from "./client/newest";
import { markAgentLiveActivity } from "./client/row-cascade";
import { registerAntigravityBackgroundTasksReader } from "./client/antigravity/background-tasks";
import { registerAntigravityToolSummariesReader } from "./client/antigravity/tool-summaries";
import { registerClaudeToolSummariesReader } from "./client/claude-tool-summaries";
import { registerCommandSummaryTranslator } from "./client/command-summary-translate";
import { registerErrorTranslator } from "./client/error-translate";
import { ErrorNotice } from "./client/error-notice";
import {
  assistantErrorNotice,
  notificationErrorNotice,
  timelineErrorNotice,
} from "./client/error-timeline";
import { registerMcpLabelTranslator } from "./client/mcp-label-translate";
import {
  registerThinkingCacheLookup,
  registerThinkingTranslator,
} from "./client/thinking-translate";
import { backgroundTasksRpc, toolSummariesRpc } from "./shared/antigravity/contracts";
import { claudeToolSummariesRpc } from "./shared/claude-tool-summaries";
import {
  lookupThinkingCacheRpc,
  translateCommandSummaryRpc,
  translateErrorRpc,
  translateThinkingRpc,
  translateToolLabelRpc,
} from "./shared/translate";
import { contributeJobsPill } from "./client/jobs-pill";
import {
  DISPLAY_SETTINGS_ID,
  contributeDisplaySettingsCommand,
  contributeTimelineSettings,
  registerWithLiveTitle,
} from "./client/settings-screen";
import { contributeStreamStats } from "./client/stream-stats";
import { contributeTeamPill } from "./client/team-pill";
import { TodoTimelineRow } from "./client/todo-timeline";
import {
  TODO_TIMELINE_KIND,
  createTodoBatchDeduplicator,
  normalizeTodoItems,
  todoTimelineCardSchema,
} from "./client/todo-timeline-data";
import { useLocaleText } from "./client/use-locale";
import { createWorkspaceStatusStore } from "./client/workspace-status";
import { contributeWorkspaceBadges } from "./client/workspace-badges";
import {
  adoptHostLocale,
  localeFromMetadata,
  localeText,
  setLanguageOverride,
  setLocale,
} from "./client/locale";
import { RewindNotice } from "./client/rewind-notice";
import {
  isLegacyRewindNotice,
  rewindNoticeSchema,
} from "./client/rewind-notice-data";
import { startRewindLiveMonitor } from "./client/rewind-notice-live";
import { retainRowEntranceObservers } from "./client/row-entrance";
import { bindSubagentLiveClient } from "./client/subagent-live";
import { publishTimelineStyle } from "./client/timeline-style-store";
import { InlineToolCall } from "./client/tool-call";
import { toolCallData } from "./client/tool-call-data";
import {
  capabilitiesGetRpc,
  capabilitiesSnapshotSchema,
  type CapabilitiesSnapshot,
} from "./shared/capabilities";
import {
  REWIND_NOTICE_KIND,
  REWIND_NOTICE_VERSION,
  rewindNoticeArm,
} from "./shared/rewind-notice";
import { languageSettings, timelineStyleSettings } from "./shared/settings";

/**
 * The sidebar header row that opens the unified Console on its default tab
 * (`usage` when DSH or Antigravity is detected; `settings` when neither CLI is installed).
 *
 * Uses host 0.16+'s `addSidebarHeaderItem` + `SidebarRow` with Paseo's
 * mark and a live-localized label from `useLocaleText()`.
 */
function createConsoleSidebarItem(
  subscribeCapabilities: (listener: () => void) => () => void,
  getCapabilities: () => CapabilitiesSnapshot | undefined,
) {
  return function ConsoleSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
    const title = useLocaleText().console.title;
    const caps = useSyncExternalStore(subscribeCapabilities, getCapabilities);
    const targetTab = defaultConsoleTab(caps);
    return (
      <SidebarRow
        icon={{ svg: PASEO_MARK_SVG }}
        label={title}
        active={currentScreen?.screenId === CONSOLE_SCREEN_ID}
        onPress={() => {
          if (currentScreen?.screenId !== CONSOLE_SCREEN_ID) {
            requestConsoleTab(targetTab);
          }
          openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: targetTab } });
        }}
      />
    );
  };
}

export default function contribute(client: PluginClientContext) {
  // A fatal error raised while the host draws one of this plugin's
  // contributions (the sidebar row above all) reaches RN's fatal handler, and a
  // release build aborts the whole app. The guard swallows only errors that name
  // this plugin.
  //
  // Deliberately NOT wrapped in a try/catch: the existing timeline contributions
  // below have always let a refused registration fail the client entry loudly,
  // and swallowing that here would turn any of them into a silently missing row
  // (a parked test, `harness/timeline-kind-check.cjs`, pins exactly this: an
  // invalid kind must still throw). The new page's own registrations are guarded
  // individually in `buildContributions`.
  installFatalGuard();
  return buildContributions(client);
}

/**
 * Read the host's persisted language choice once at plugin load.
 *
 * Failures degrade silently to `"auto"` (relayed/host locale or client default)
 * so an older host or transient RPC failure never blocks client startup.
 */
function bootstrapLanguage(client: PluginClientContext): void {
  void Promise.resolve()
    .then(() => client.rpc(settingsRpc(languageSettings.id).read, {}))
    .then((state) => {
      if (state.status !== "ready") return;
      const parsed = languageSettings.schema.safeParse(state.values);
      if (parsed.success) setLanguageOverride(parsed.data.language);
    })
    .catch((error) => {
      report("language settings", error);
    });
}

/**
 * Eagerly seed the shared timeline style store at plugin load so customized
 * spacing settles before (or alongside) the first timeline row mounts, instead
 * of waiting for a mounted leader row's `useEffect` + `useSettings` round-trip.
 */
function bootstrapTimelineStyle(
  client: PluginClientContext,
  isDisposed: () => boolean,
): void {
  void Promise.resolve()
    .then(() => client.rpc(settingsRpc(timelineStyleSettings.id).read, {}))
    .then((state) => {
      if (isDisposed() || state.status !== "ready") return;
      const parsed = timelineStyleSettings.schema.safeParse(state.values);
      if (parsed.success) publishTimelineStyle(parsed.data);
    })
    .catch((error) => {
      report("timeline style settings", error);
    });
}

function buildContributions(client: PluginClientContext): () => void {
  // Sync Paseo's active UI locale immediately on startup (guarded with optional
  // chaining for Paseo 0.16 / headless mocks) so the console and first rows
  // match the host language before the first tool call arrives.
  adoptHostLocale(client.i18n?.locale);

  // Reactive host capabilities store populated from `capabilitiesGetRpc` on
  // startup. Defaults safely to `undefined` (DSH-only console baseline, quota
  // footer hidden) until resolved so nothing flashes broken.
  const CAPABILITIES_MAX_RETRIES = 3;
  const CAPABILITIES_RETRY_BASE_MS = 800;
  let capabilities: CapabilitiesSnapshot | undefined;
  let disposed = false;
  let capabilitiesFetchInflight: Promise<void> | null = null;
  let capabilitiesRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let unregisterAgToolSummaries: (() => void) | null = null;
  let unregisterAgBackgroundTasks: (() => void) | null = null;
  const capabilitiesListeners = new Set<() => void>();
  const getCapabilities = () => capabilities;
  const subscribeCapabilities = (listener: () => void) => {
    capabilitiesListeners.add(listener);
    return () => {
      capabilitiesListeners.delete(listener);
    };
  };
  const notifyCapabilities = () => {
    for (const listener of Array.from(capabilitiesListeners)) listener();
  };
  const unregisterAgentVisibilityHost =
    typeof client.workspaceLayout === "function"
      ? registerAgentVisibilityHost({
          getWorkspaceLayout: (workspaceId) => client.workspaceLayout(workspaceId),
        })
      : () => {};
  const agentVisibilityBridge = createCombinedAgentVisibilityBridge({
    isAppActiveNow,
    subscribeAppActive,
  });
  const syncAgToolSummariesReader = (visible: boolean) => {
    if (visible && !disposed) {
      if (unregisterAgToolSummaries === null) {
        unregisterAgToolSummaries = registerAntigravityToolSummariesReader(
          (agentId) => client.rpc(toolSummariesRpc, { agentId }),
          agentVisibilityBridge,
        );
      }
      if (unregisterAgBackgroundTasks === null) {
        unregisterAgBackgroundTasks = registerAntigravityBackgroundTasksReader(
          (agentId) => client.rpc(backgroundTasksRpc, { agentId }),
          agentVisibilityBridge,
        );
      }
      return;
    }
    if (unregisterAgToolSummaries !== null) {
      const cleanup = unregisterAgToolSummaries;
      unregisterAgToolSummaries = null;
      cleanup();
    }
    if (unregisterAgBackgroundTasks !== null) {
      const cleanup = unregisterAgBackgroundTasks;
      unregisterAgBackgroundTasks = null;
      cleanup();
    }
  };

  const antigravity = contributeAntigravityClient(client, {
    consoleScreenId: CONSOLE_SCREEN_ID,
    onOpenAntigravityTab: () => requestConsoleTab("antigravity"),
    onOpenUsageConversation: (conversationId) => {
      requestUsageConversationFocus(conversationId);
      requestConsoleTab("usage");
    },
    initialVisible: false,
    isVisible: () => capabilities?.antigravityVisible ?? false,
    subscribeVisibility: subscribeCapabilities,
  });

  const clearCapabilitiesRetryTimer = () => {
    if (capabilitiesRetryTimer !== null) {
      if (typeof clearTimeout === "function") {
        clearTimeout(capabilitiesRetryTimer);
      }
      capabilitiesRetryTimer = null;
    }
  };

  const refreshCapabilities = (attempt = 0): void => {
    if (disposed || capabilities !== undefined || capabilitiesFetchInflight !== null) return;
    capabilitiesFetchInflight = Promise.resolve()
      .then(() => client.rpc(capabilitiesGetRpc, {}))
      .then((raw) => {
        if (disposed) return;
        const parsed = capabilitiesSnapshotSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error("Invalid capabilities snapshot");
        }
        clearCapabilitiesRetryTimer();
        capabilities = parsed.data;
        antigravity.setVisible(parsed.data.antigravityVisible);
        syncAgToolSummariesReader(parsed.data.antigravityVisible);
        notifyCapabilities();
      })
      .catch((error) => {
        report("capabilities get", error);
        if (
          !disposed &&
          capabilities === undefined &&
          attempt < CAPABILITIES_MAX_RETRIES &&
          typeof setTimeout === "function"
        ) {
          clearCapabilitiesRetryTimer();
          const delayMs = CAPABILITIES_RETRY_BASE_MS * (attempt + 1);
          capabilitiesRetryTimer = setTimeout(() => {
            capabilitiesRetryTimer = null;
            refreshCapabilities(attempt + 1);
          }, delayMs);
        }
      })
      .finally(() => {
        capabilitiesFetchInflight = null;
      });
  };

  const ensureCapabilities = () => {
    if (disposed || capabilities !== undefined) return;
    clearCapabilitiesRetryTimer();
    refreshCapabilities(0);
  };

  const todoBatchDedup = createTodoBatchDeduplicator();

  client.addTimelineTransformer({
    id: "dsh-inline-thinking",
    query: { itemType: "reasoning" },
    transform: ({ item, phase }) => {
      todoBatchDedup.reset();
      return {
        items: [
          {
            type: "plugin",
            kind: "dsh-thinking",
            version: 1,
            data: { text: item.text, phase },
          },
        ],
      };
    },
  });

  client.addTimelineRenderer({
    kind: "dsh-thinking",
    version: 1,
    schema: z.object({ text: z.string(), phase: z.enum(["streaming", "complete"]) }),
    Component: InlineThinking,
  });

  // Observe streaming assistant replies so pulsing thinking/tool rows above
  // yield immediately and live activity stays warm (always returns `undefined`).
  const unregisterReplyActivity = client.addTimelineTransformer({
    id: "dsh-assistant-activity",
    query: { itemType: "assistant_message" },
    transform: (ctx) => {
      todoBatchDedup.reset();
      if (ctx.phase === "streaming") {
        const rawCtxAgent = (ctx as { agentId?: unknown }).agentId;
        const rawItemAgent = (ctx.item as { agentId?: unknown }).agentId;
        const ctxAgentId =
          typeof rawCtxAgent === "string"
            ? rawCtxAgent
            : typeof rawItemAgent === "string"
              ? rawItemAgent
              : undefined;
        markAgentLiveActivity(ctxAgentId);
        yieldRowPulse(ctxAgentId);
      }
      return undefined;
    },
  });

  // Failed turns arrive as an `assistant_message` starting with `[System Error]`
  // (Claude, Codex, Antigravity and Paseo's own manager), and some providers
  // release an API-error reply as plain assistant text. Intercept both BEFORE
  // the streaming renderer so the unified error notice can show Chinese with
  // the raw diagnostic behind a toggle. Non-prefixed messages are only
  // intercepted once complete and only when the whole message is a standalone
  // English error — ordinary English prose and code blocks stay untouched.
  const unregisterErrorMessageTransformer = client.addTimelineTransformer({
    id: "dsh-error-message",
    query: { itemType: "assistant_message" },
    transform: ({ item, phase }) => {
      const data = assistantErrorNotice(item.text, phase);
      if (data === undefined) return undefined;
      return {
        items: [
          {
            type: "plugin",
            kind: "dsh-error-notice",
            version: 1,
            data,
          },
        ],
      };
    },
  });

  // Live-streamed assistant ink bloom + integrated GenUI segmented co-rendering:
  // - Messages containing top-level ```ui / ```app fences (both live streaming
  //   and complete history) split seamlessly into `dsh-assistant-stream` prose
  //   segments (15px ink bloom, tightened edge padding against adjacent cards)
  //   and `genui-block` cards (single shimmer row while unclosed, native fade-in
  //   once closed).
  // - Pure-text messages observed during `phase === "streaming"` stay mounted
  //   across `streaming -> complete` so the final tail bloom finishes cleanly.
  // - Pure-text historical/replayed messages and standalone images continue to
  //   return `undefined` and pass straight through to Paseo's native renderer.
  const GENUI_ADJACENT_PROSE_PADDING = 4;
  const liveAssistantStreams = createLiveStreamTracker();
  const unregisterAssistantStreamTransformer = client.addTimelineTransformer({
    id: "dsh-assistant-stream",
    query: { itemType: "assistant_message" },
    transform: ({ item, phase }) => {
      const messageId =
        typeof (item as { messageId?: unknown }).messageId === "string"
          ? (item as { messageId: string }).messageId
          : undefined;
      const genuiSplit = splitAssistantGenUiTimeline(item.text, phase, { messageId });
      if (genuiSplit !== undefined) {
        if (phase === "streaming") {
          liveAssistantStreams.remember(messageId, item.text);
        }
        const rawItems = genuiSplit.items;
        const items = rawItems.map((entry, idx) => {
          if (entry.type !== "plugin" || entry.kind !== "dsh-assistant-stream") return entry;
          const prev = idx > 0 ? rawItems[idx - 1] : undefined;
          const next = idx + 1 < rawItems.length ? rawItems[idx + 1] : undefined;
          const adjacentAboveBlock = prev?.type === "plugin" && prev.kind === GENUI_BLOCK_KIND;
          const adjacentBelowBlock = next?.type === "plugin" && next.kind === GENUI_BLOCK_KIND;
          if (!adjacentAboveBlock && !adjacentBelowBlock) return entry;
          const rawData =
            entry.data !== null && typeof entry.data === "object"
              ? (entry.data as Record<string, unknown>)
              : {};
          return {
            ...entry,
            data: {
              ...rawData,
              ...(adjacentAboveBlock ? { paddingTop: GENUI_ADJACENT_PROSE_PADDING } : {}),
              ...(adjacentBelowBlock ? { paddingBottom: GENUI_ADJACENT_PROSE_PADDING } : {}),
            },
          };
        });
        return { items };
      }
      if (phase === "streaming" && shouldStreamAssistantMessage(item.text, "streaming")) {
        liveAssistantStreams.remember(messageId, item.text);
      }
      const wasLive = phase === "complete" && liveAssistantStreams.has(messageId, item.text);
      if (!shouldStreamAssistantMessage(item.text, phase, wasLive)) return undefined;
      return {
        items: [
          {
            type: "plugin",
            kind: "dsh-assistant-stream",
            version: 1,
            data: {
              text: item.text,
              phase,
              ...(messageId !== undefined ? { messageId } : {}),
            },
          },
        ],
      };
    },
  });

  const assistantStreamDataSchema = z.object({
    text: z.string(),
    phase: z.enum(["streaming", "complete"]),
    messageId: z.string().optional(),
    paddingVertical: z.number().optional(),
    paddingTop: z.number().optional(),
    paddingBottom: z.number().optional(),
  });
  const unregisterAssistantStreamRenderer = client.addTimelineRenderer({
    kind: "dsh-assistant-stream",
    version: 1,
    schema: assistantStreamDataSchema,
    Component: (props) => (
      <StreamingAssistantMessage
        {...props}
        paddingVertical={props.item.data.paddingVertical}
        paddingTop={props.item.data.paddingTop}
        paddingBottom={props.item.data.paddingBottom}
      />
    ),
  });

  const disposeGenUi = contributeGenUiClient(client);

  // Render Paseo's native `todo` items (from Antigravity `update_steps`, DSH
  // `todo_write`, Claude/Codex todos, etc.) with our compact frameless checklist row,
  // while leaving Paseo's native composer task pill untouched.
  // - Empty todo arrays reset the batch dedup key and return `undefined` so the host
  //   clears active todo state.
  // - Multi-step updates split by Paseo's `appendTodoList` into N adjacent identical
  //   snapshots are collapsed in-pass via `{ items: [] }` so Paseo never mounts an
  //   empty outer plugin row wrapper (which would add a dead 16px SPACING[4] gap).
  //   `TodoTimelineRow` keeps its render-slot dedup as a second safety net.
  client.addTimelineTransformer({
    id: "dsh-inline-todo",
    query: { itemType: "todo" },
    transform: ({ item }) => {
      const normalized = normalizeTodoItems(item.items);
      if (normalized.length === 0) {
        todoBatchDedup.reset();
        return undefined;
      }
      if (todoBatchDedup.isDuplicateInBatch(normalized)) {
        return { items: [] };
      }
      return {
        items: [
          {
            type: "plugin",
            kind: TODO_TIMELINE_KIND,
            version: 1,
            data: { items: normalized },
          },
        ],
      };
    },
  });

  client.addTimelineRenderer({
    kind: TODO_TIMELINE_KIND,
    version: 1,
    schema: todoTimelineCardSchema,
    Component: TodoTimelineRow,
  });

  client.addTimelineTransformer({
    id: "dsh-inline-tool",
    query: { itemType: "tool_call" },
    transform: ({ item, phase }) => {
      todoBatchDedup.reset();
      // Deterministic `tool_call` precedence: Antigravity swarm and compact
      // tool cards run FIRST; ordinary subagents, tasks, and all other tool
      // calls fall through to DSH's `dsh-tool` mapper below.
      const antigravityResult = antigravity.transformToolCall(item);
      if (antigravityResult !== undefined) return antigravityResult;

      // The server half resolved the daemon's locale and put it on this item's
      // `metadata` (`server/timeline.ts`: every tool-call item carries it, not
      // just the first — React never re-renders a row that already transformed,
      // so a hint on one row only would be a hint nobody sees). Adopt it here,
      // before mapping, because every lookup below reads the locale at call
      // time.
      //
      // Only a tool-call item can carry this hint: `metadata` is the protocol's
      // one free-form passthrough, and the reasoning and assistant schemas are
      // `.strip()`ed with no such field. So a session that opens with thinking
      // text or an assistant message renders those rows in the client's default
      // (`zh-CN`) until the first tool call arrives, and rows already on screen
      // keep the locale they were built with. That is a protocol limit, not a
      // bug — there is nowhere on those items to put the hint.
      setLocale(localeFromMetadata(item.metadata));
      // Since Paseo 0.16 the app forwards `agentMessage` to plugin transformers:
      // `sourceToolCallTimelineItem` in `packages/app/src/plugins/timeline/
      // projection.ts` copies it beside `callId`/`name`/`detail`/`metadata`
      // (upstream PR #8492), and its shape is the protocol's own — `{event,
      // sender: {id, title?}, text}`. Before that the field was dropped on this
      // way, which is why this transformer used to hand `agent_message` rows back
      // to Paseo's renderer (`return undefined`) instead of printing the wire
      // name over the `plain_text` echo. That branch is gone: a 0.16 host always
      // supplies the field, so every tool call is mapped here, and
      // `harness/agent-message-check.cjs` pins that no such guard comes back.
      return {
        items: [
          {
            type: "plugin",
            kind: "dsh-tool",
            version: 1,
            // The item is forwarded whole, never field-picked: 0.12 projects an
            // agent-to-agent message as a tool call whose meaning lives on
            // `item.agentMessage` (the `plain_text` detail beside it is only an
            // echo), and `toolCallData` reads it from there. Picking `name` /
            // `detail` / `metadata` here would drop that half silently.
            data: { ...toolCallData(item, phase) },
          },
        ],
      };
    },
  });

  client.addTimelineRenderer({
    kind: "dsh-tool",
    version: 1,
    // The schema's top-level key set is asserted against `ToolCallData` by
    // `harness/tool-call-check.cjs`: Paseo strips a key the schema does not
    // declare, and the component then silently loses a block.
    schema: z.object({
      callId: z.string(),
      name: z.string(),
      label: z.string(),
      icon: z.string(),
      // Paseo's own mark instead of the Lucide glyph (see `ToolCallData`).
      paseoMark: z.boolean(),
      status: z.enum(["running", "completed", "failed", "canceled"]),
      summary: z.string(),
      headline: z.string(),
      body: z.string(),
      bodyLabel: z.string(),
      diff: z.boolean(),
      code: z.boolean(),
      failed: z.boolean(),
      // Why the call failed; empty on a successful row (see `ToolCallData`).
      error: z.string(),
      titled: z.boolean(),
      hasDetail: z.boolean(),
      // DSH's block dispatch: terminal/diff/read/image/search/web/details. The
      // image block is a later phase; `read_image` lands in `generic` for now.
      kind: z.enum(["terminal", "diff", "read", "search", "web", "generic"]),
      search: z
        .object({
          shape: z.enum(["matches", "paths"]),
          files: z.array(
            z.object({
              path: z.string(),
              matches: z.array(z.object({ lineNumber: z.number(), line: z.string() })),
              count: z.number(),
            }),
          ),
          paths: z.array(z.string()),
          shown: z.number(),
          total: z.number(),
          truncated: z.boolean(),
          text: z.string(),
        })
        .nullable(),
      read: z
        .object({
          path: z.string(),
          lang: z.string(),
          lines: z.array(z.object({ number: z.number(), text: z.string() })),
          totalLines: z.number(),
          text: z.string(),
        })
        .nullable(),
      diffBlock: z
        .object({
          rows: z.array(
            z.object({
              kind: z.enum(["path", "hunk", "gap", "add", "del", "context"]),
              text: z.string(),
            }),
          ),
          body: z.string(),
          copyText: z.string().optional(),
          operation: z.enum(["create", "update", ""]),
          path: z.string(),
        })
        .nullable(),
      web: z
        .object({
          shape: z.enum(["search", "fetch"]),
          sources: z.array(
            z.object({
              url: z.string(),
              title: z.string(),
              label: z.string(),
              snippet: z.string(),
              publishedAt: z.string(),
            }),
          ),
          answer: z.string(),
          url: z.string(),
          statusCode: z.number().nullable(),
          truncated: z.boolean(),
        })
        .nullable(),
      // The goal tools' result card (DSH's `goalDetail`); null keeps the raw body.
      goal: z
        .object({
          objective: z.string(),
          fields: z.array(z.object({ label: z.string(), value: z.string() })),
          empty: z.boolean(),
        })
        .nullable(),
      // The team task tools' card (T3); null keeps the raw JSON body. Declared
      // in full: an undeclared key is stripped on the way to the row.
      team: z
        .object({
          kind: z.enum(["task", "list"]),
          tasks: z.array(
            z.object({
              id: z.string(),
              subject: z.string(),
              mark: z.enum(["doing", "ready", "blocked", "done"]),
              fields: z.array(z.object({ label: z.string(), value: z.string(), tone: z.literal("warning").optional() })),
              description: z.string(),
            }),
          ),
          caption: z.string(),
          more: z.boolean(),
        })
        .nullable(),
      // The generic card for a row with no detail shape (every MCP call): the
      // arguments and a structured result split into readable entries, plus the
      // complete result JSON for the copy control. Declared in full for the same
      // reason as `team` — an undeclared key is stripped on the way to the row.
      fields: z
        .object({
          args: z.array(
            z.object({
              kind: z.enum(["fact", "text", "json", "code"]),
              label: z.string(),
              value: z.string(),
            }),
          ),
          result: z.array(
            z.object({
              kind: z.enum(["fact", "text", "json", "code"]),
              label: z.string(),
              value: z.string(),
            }),
          ),
          // L2's one-line compression of the result (「已发送」/「超时」), or "".
          receipt: z.string(),
          copyText: z.string(),
          // The skill card's 「结果」caption opt-out (see `ToolFieldsData`).
          hideResultCaption: z.boolean().optional(),
        })
        .nullable(),
      // Lightweight expandable card metadata for subagent / subagent_fork;
      // null for every other tool.
      subagent: z
        .object({
          kind: z.enum(["subagent", "subagent_fork"]),
          status: z.enum(["running", "completed", "failed", "canceled"]),
          role: z.string().optional(),
          title: z.string().optional(),
          task: z.string().optional(),
          report: z.string().optional(),
          childSessionId: z.string().optional(),
          mode: z.enum(["continuable", "one-shot"]).optional(),
          preset: z.string().optional(),
          model: z.string().optional(),
          steps: z.number().optional(),
          durationMs: z.number().optional(),
          outputTokens: z.number().optional(),
        })
        .nullable(),
      // Single-line status-chip summary for list_agents / archive_subagents;
      // null for every other tool or unrecognized/failed output.
      subagentChips: z
        .discriminatedUnion("kind", [
          z.object({
            kind: z.literal("list_agents"),
            list: z.object({
              format: z.enum(["text", "tree-json", "roster-json", "empty"]),
              counts: z.object({
                total: z.number(),
                running: z.number(),
                inactive: z.number(),
                completed: z.number(),
                failed: z.number(),
                canceled: z.number(),
                archived: z.number(),
                diagnostic: z.number(),
                other: z.number(),
              }),
              leadOnly: z.boolean(),
              leadStatus: z.string().optional(),
              capacity: z
                .object({
                  running: z.number(),
                  limit: z.number(),
                })
                .optional(),
            }),
          }),
          z.object({
            kind: z.literal("archive_subagents"),
            archive: z.object({
              scope: z.enum(["session", "all"]),
              dryRun: z.boolean(),
              total: z.number(),
              archived: z.number(),
              alreadyArchived: z.number(),
              running: z.number(),
              failed: z.number(),
            }),
          }),
        ])
        .nullable(),
      // DSH's failure code, error class, and words drawn for a known code.
      errorCode: z.string(),
      errorName: z.string().optional(),
      errorShort: z.string(),
      errorHint: z.string(),
    }),
    Component: InlineToolCall,
  });

  // The rewind report is a plugin timeline row appended by the server half (see
  // `server/rewind-notice-append`), so it needs no transform — only a renderer.
  //
  // This transformer exists for the **old** delivery path: notices the previous
  // implementation wrote into the provider history are rebuilt into the
  // timeline by every conversation rewind and used to stack up there. The
  // report is recognised from the shared copy table and removed; every other
  // notification is either routed through the plugin's error notice (English
  // errors and warnings, so all four providers translate uniformly) or left to
  // the host's own renderer (already-Chinese info/warning notices such as the
  // `撤回已生效` canary).
  const unregisterRewindNoticeTransformer = client.addTimelineTransformer({
    id: "dsh-rewind-notice",
    query: { itemType: "notification" },
    transform: ({ item }) => {
      if (isLegacyRewindNotice(item.message)) return { items: [] };
      const data = notificationErrorNotice(item.level, item.message);
      if (data === undefined) return undefined;
      return {
        items: [
          {
            type: "plugin",
            kind: "dsh-error-notice",
            version: 1,
            data,
          },
        ],
      };
    },
  });

  // Host `error` timeline items (DSH turn failures, Paseo's own stream errors,
  // provider error notices) all share one shape: `{ type: "error", message }`.
  const unregisterErrorTimelineTransformer = client.addTimelineTransformer({
    id: "dsh-error-timeline",
    query: { itemType: "error" },
    transform: ({ item }) => ({
      items: [
        {
          type: "plugin",
          kind: "dsh-error-notice",
          version: 1,
          data: timelineErrorNotice(item.message),
        },
      ],
    }),
  });

  client.addTimelineRenderer({
    kind: REWIND_NOTICE_KIND,
    version: REWIND_NOTICE_VERSION,
    schema: rewindNoticeSchema,
    Component: RewindNotice,
  });

  const unregisterErrorNoticeRenderer = client.addTimelineRenderer({
    kind: "dsh-error-notice",
    version: 1,
    schema: z.object({
      level: z.enum(["info", "warning", "error"]),
      message: z.string(),
      origin: z.enum(["error", "notification", "system"]),
    }),
    Component: ErrorNotice,
  });

  // The stats row under an answer. Upstream's own contribution, kept whole: it
  // only registers a renderer, so it composes with the renderers above instead
  // of competing with them.
  //
  // Both contributions return a cleanup, and **both are kept**. `stream-stats`
  // returns an empty one today, which made discarding it look harmless — but
  // that is an assumption about another module's internals, and the day it grows
  // a real teardown (a timer, a subscription) this line would drop it silently.
  // Composing them costs a line and turns the assumption into code.
  //
  // The goal pill is a second composer pill beside the jobs one: the jobs pill is
  // a live counter that hides when nothing runs, while a goal has to stay visible
  // (and controllable) exactly when it is *not* running — paused, blocked, or
  // active but disarmed after a reopen. One button cannot carry both meanings.
  // The team pill is the third. The composer track scrolls horizontally
  // (host v0.15.3), so all three may be visible together and each decides its
  // own visibility — no cross-pill coordination.
  const workspaceStatus = createWorkspaceStatusStore();
  // Unified 4-tab Console (Usage / Antigravity / Plugins / Settings).
  // Sidebar top entry opens the default visible tab (`usage` or `settings` if
  // neither CLI is installed); Paseo Settings & Command Center open directly
  // on `settings`; Antigravity quota footer / account pills open `antigravity`.
  // Titles are registered as resolved strings via `registerWithLiveTitle` so
  // native hosts render them safely and refresh them when language changes.
  const ConsoleSidebarItem = createConsoleSidebarItem(subscribeCapabilities, getCapabilities);
  const renderEnvironment = ({
    colors,
    compact,
  }: {
    colors: PluginScreenProps["theme"]["colors"];
    compact: boolean;
  }) => <ConsoleDiagnosticsSection client={client} colors={colors} compact={compact} />;
  const renderAntigravity = ({
    theme,
    layout,
    host,
    navigation,
    width,
    compact,
  }: ConsoleTabRenderContext) => {
    const AntigravityTab = antigravity.AntigravityTab;
    return (
      <AntigravityTab
        theme={theme}
        layout={layout}
        host={host}
        navigation={navigation}
        width={width}
        compact={compact}
      />
    );
  };
  const genuiPlayAudio = createGenUiPlayAudio(client);
  const renderGenUi = ({
    theme,
    layout,
    compact,
    params,
    subscribeTabRequests,
  }: ConsoleTabRenderContext) => (
    <GenUiConsoleTab
      theme={theme}
      compact={compact}
      platform={layout.platform}
      playAudio={genuiPlayAudio}
      paramsSection={params?.section}
      subscribeSectionRequests={subscribeTabRequests}
    />
  );
  const ConsoleScreen = (props: PluginScreenProps) => {
    const caps = useSyncExternalStore(subscribeCapabilities, getCapabilities);
    return (
      <DshConsoleScreen
        {...props}
        client={client}
        capabilities={caps}
        onEnsureCapabilities={ensureCapabilities}
        renderAntigravity={renderAntigravity}
        renderGenUi={renderGenUi}
        renderEnvironment={renderEnvironment}
      />
    );
  };
  const ConsoleSettingsEntry = (props: PluginSurfaceProps) => {
    const caps = useSyncExternalStore(subscribeCapabilities, getCapabilities);
    return (
      <DshConsoleScreen
        {...props}
        client={client}
        capabilities={caps}
        onEnsureCapabilities={ensureCapabilities}
        initialTab="settings"
        subscribeTabRequests={false}
        renderAntigravity={renderAntigravity}
        renderGenUi={renderGenUi}
        renderEnvironment={renderEnvironment}
      />
    );
  };
  const openConsoleSettings = (command: PluginGlobalCommandContext) => {
    requestConsoleTab("settings");
    if (typeof command.openScreen === "function") {
      command.openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: "settings" } });
      return;
    }
    command.openSettings(DISPLAY_SETTINGS_ID);
  };
  const unregisterThinkingTranslator = registerThinkingTranslator(async (text, target, options) => {
    const input = options?.contextHint
      ? { text, target, contextHint: options.contextHint }
      : { text, target };
    const res = await client.rpc(translateThinkingRpc, input);
    return res.translated;
  });
  const unregisterThinkingCacheLookup = registerThinkingCacheLookup(
    async (texts, target, contextHints) => {
      const input = contextHints
        ? { texts, target, contextHints }
        : { texts, target };
      const res = await client.rpc(lookupThinkingCacheRpc, input);
      return res.results;
    },
  );
  const unregisterMcpLabelTranslator = registerMcpLabelTranslator(async (request) => {
    const res = await client.rpc(translateToolLabelRpc, request);
    return res.translated;
  });
  const unregisterCommandSummaryTranslator = registerCommandSummaryTranslator(async (request) => {
    const res = await client.rpc(translateCommandSummaryRpc, request);
    return res.translated;
  });
  const unregisterErrorTranslator = registerErrorTranslator(async (request) => {
    const res = await client.rpc(translateErrorRpc, request);
    return res.translated;
  });
  const unregisterClaudeToolSummaries = registerClaudeToolSummariesReader(
    (agentId) => client.rpc(claudeToolSummariesRpc, { agentId }),
    agentVisibilityBridge,
  );

  const cleanups = [
    unregisterReplyActivity,
    unregisterErrorMessageTransformer,
    unregisterAssistantStreamTransformer,
    unregisterAssistantStreamRenderer,
    unregisterRewindNoticeTransformer,
    unregisterErrorTimelineTransformer,
    unregisterErrorNoticeRenderer,
    disposeGenUi,
    () => liveAssistantStreams.clear(),
    unregisterThinkingTranslator,
    unregisterThinkingCacheLookup,
    unregisterMcpLabelTranslator,
    unregisterCommandSummaryTranslator,
    unregisterErrorTranslator,
    unregisterClaudeToolSummaries,
    () => {
      disposed = true;
      clearCapabilitiesRetryTimer();
      syncAgToolSummariesReader(false);
      capabilitiesListeners.clear();
    },
    unregisterAgentVisibilityHost,
    () => antigravity.dispose(),
    contributeStreamStats(client),
    contributeJobsPill(client, workspaceStatus.observer("jobs")),
    contributeGoalPill(client, workspaceStatus.observer("goal")),
    contributeTeamPill(client, workspaceStatus.observer("team")),
    contributeWorkspaceBadges(client, workspaceStatus),
    contributeCustomThemes(client),
    guardCleanup("document preview", () => contributeDocumentPreview(client)),
    guardCleanup("timeline settings", () =>
      contributeTimelineSettings(client, ConsoleSettingsEntry)),
    guardCleanup("display settings command", () =>
      contributeDisplaySettingsCommand(client, openConsoleSettings)),
    guardCleanup("console screen", () =>
      registerWithLiveTitle(
        "console screen title refresh",
        () => localeText().console.title,
        (title) =>
          client.addScreen({
            id: CONSOLE_SCREEN_ID,
            title,
            Component: ConsoleScreen,
          }),
      )),
    guardCleanup("console sidebar", () =>
      registerWithLiveTitle(
        "console sidebar title refresh",
        () => localeText().console.title,
        (title) =>
          client.addSidebarHeaderItem({
            id: CONSOLE_SCREEN_ID,
            title,
            Component: ConsoleSidebarItem,
          }),
      )),
    () => workspaceStatus.dispose(),
    bindSubagentLiveClient(client),
    retainRowEntranceObservers(),
    ...(typeof client.onNotificationOpen === "function"
      ? [
          client.onNotificationOpen((context) => {
            const data = context.event.data;
            if (!data || typeof data !== "object") return;
            const kind = typeof data["kind"] === "string" ? data["kind"] : "";
            if (kind === "account-signed-out") {
              requestConsoleTab("antigravity");
              context.openScreen({
                screenId: CONSOLE_SCREEN_ID,
                params: { tab: "antigravity" },
              });
              return;
            }
            if (kind === "dsh-plugin-job") {
              requestConsoleTab("plugins");
              context.openScreen({
                screenId: CONSOLE_SCREEN_ID,
                params: { tab: "plugins" },
              });
              return;
            }
            const agentId = typeof data["agentId"] === "string" ? data["agentId"] : "";
            if (agentId && (kind === "fallback-switch" || kind === "fallback-exhausted" || kind === "dsh-goal")) {
              context.navigation.openAgent({ agentId });
            }
          }),
        ]
      : []),
  ];

  // Real-time agent lifecycle & running-agent timeline witness for `client/newest`:
  // keeps the latest live row shimmering continuously while the agent runs (no
  // 6s cutoff), yields immediately when a live assistant reply or other row
  // arrives below it, and stops the instant the turn finishes.
  cleanups.push(
    startAgentActivityMonitor(client.paseo, {
      onError: (message, error) => {
        console.error(
          `[dsh-paseo] ${message}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    }),
  );

  // The live witness behind the capsule: a per-agent timeline subscription
  // records which report rows arrived live, so a replayed or refetched row is
  // never toasted (see `client/rewind-notice-live`). The arm RPC is sent now so
  // the server half captures the Paseo API handle before the first rewind — a
  // daemon restart leaves it without one until a hook or RPC fires.
  cleanups.push(
    startRewindLiveMonitor(client.paseo, {
      arm: () => client.rpc(rewindNoticeArm, {}),
      onError: (message, error) => {
        console.error(
          `[dsh-paseo] ${message}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    }),
  );

  // Start asynchronous startup RPCs only after every synchronous contribution
  // registration has succeeded, so a failed initialization never leaks
  // background requests or retry timers.
  bootstrapLanguage(client);
  bootstrapTimelineStyle(client, () => disposed);
  refreshCapabilities(0);

  // The jobs pill registers one pill and one poll timer per agent, so its
  // cleanup is the one that actually does work today; running them in order
  // keeps the renderer teardown ahead of it if that ever starts to matter.
  return () => {
    todoBatchDedup.reset();
    for (const cleanup of cleanups) cleanup();
  };
}
