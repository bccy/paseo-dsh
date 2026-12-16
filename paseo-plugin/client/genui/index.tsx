/**
 * Integrated Generative UI client contribution for `paseo-dsh`.
 *
 * Registers:
 * - `genui-block` & `genui-text` timeline renderers (both valid `^[a-z][a-z0-9-]*$`
 *   kinds matching the payload schema of `paseo-plugin-genui`; standard ```` ```ui ```` /
 *   ```` ```app ```` Markdown fences replay seamlessly, while historic persisted `render_ui`
 *   plugin items remain bound to their original `pluginId` by the Paseo host).
 * - Reply-queue composer pills.
 * - Optional Gallery screen, sidebar entry, workspace panel, settings screen,
 *   slash commands (`/genui`, `/genui-demo`, `/genui-gallery`), and Command Center entries.
 *
 * Also re-exports `splitAssistantGenUiSegments` & `splitAssistantGenUiTimeline` so
 * `index.client.tsx`'s unified `assistant_message` transformer routes prose segments
 * to `dsh-assistant-stream` (15px ink-bloom) and ```` ```ui ```` / ```` ```app ````
 * fences to `genui-block` without flicker or overhead on pure-text messages.
 *
 * @module dsh-paseo/client/genui
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import React from "react";
import { buildFullInstructions } from "../../shared/genui/instructions";
import {
  appendDemoRpc,
  genuiBlockDataSchema,
  genuiInstructionsRpc,
  genuiTextDataSchema,
} from "../../shared/genui/rpc";
import { CONSOLE_SCREEN_ID, requestConsoleTab } from "../console-screen";
import {
  GENUI_BLOCK_KIND,
  GENUI_TEXT_KIND,
  hasGenUiFenceCandidate,
  splitAssistantGenUiSegments,
  splitAssistantGenUiTimeline,
  splitTimelineMessage,
  type AssistantGenUiSegment,
  type SplitAssistantGenUiOptions,
} from "../../shared/genui/segment";
import {
  GENUI_GALLERY_PANEL_ID,
  GENUI_GALLERY_SCREEN_ID,
  GENUI_SETTINGS_ID,
} from "../../shared/genui/settings";
import {
  GalleryScreen,
  GallerySidebarItem,
  GalleryWorkspacePanel,
} from "./gallery";
import { GenUiBuildingRow, LiveUi, SpecBlockView, TimelineBlockItem, TimelineTextItem } from "./live-ui";
import { registerQueuePills } from "./queue-pill";
import { GenUiSettingsScreen } from "./settings";
import type { WorkspaceLayout } from "./web";

export { GENUI_GALLERY_PANEL_ID, GENUI_GALLERY_SCREEN_ID };

export interface ContributeGenUiClientOptions {
  /**
   * When `true`, also registers a standalone `assistant_message` transformer
   * delegating prose segments to `dsh-assistant-stream` and fences to `genui-block`.
   * Defaults to `false` when `index.client.tsx` calls `splitAssistantGenUiTimeline`
   * inside its unified `dsh-assistant-stream` transformer.
   */
  readonly registerTimelineTransformer?: boolean;
  /** Register Gallery screen, sidebar item, workspace panel, settings & commands (default `true`). */
  readonly registerSurfaces?: boolean;
}

export function contributeGenUiClient(
  client: PluginClientContext,
  options: ContributeGenUiClientOptions = {},
): () => void {
  const cleanups: Array<() => void> = [];
  const playAudio = async (dataUrl: string) => {
    const comma = dataUrl.indexOf(",");
    if (comma === -1) return;
    const header = dataUrl.slice(0, comma);
    const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
    const mimeType = mimeMatch?.[1] ?? "audio/wav";
    const base64 = dataUrl.slice(comma + 1);
    await client.playAudio({ base64, mimeType });
  };

  const host = client as PluginClientContext & { workspaceLayout?: WorkspaceLayout };
  const workspaceLayout =
    typeof host.workspaceLayout === "function" ? host.workspaceLayout.bind(host) : undefined;

  cleanups.push(registerQueuePills(client));

  if (options.registerTimelineTransformer === true) {
    cleanups.push(
      client.addTimelineTransformer({
        id: "genui-assistant",
        query: { itemType: "assistant_message" },
        transform({ item, phase }) {
          const messageId =
            typeof (item as { messageId?: unknown }).messageId === "string"
              ? (item as { messageId: string }).messageId
              : undefined;
          return splitAssistantGenUiTimeline(item.text, phase, { messageId });
        },
      }),
    );
  }

  cleanups.push(
    client.addTimelineRenderer({
      kind: GENUI_BLOCK_KIND,
      version: 1,
      schema: genuiBlockDataSchema,
      Component: (props) => (
        <TimelineBlockItem {...props} playAudio={playAudio} workspaceLayout={workspaceLayout} />
      ),
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: GENUI_TEXT_KIND,
      version: 1,
      schema: genuiTextDataSchema,
      Component: TimelineTextItem,
    }),
  );

  if (options.registerSurfaces !== false) {
    cleanups.push(
      client.addScreen({
        id: GENUI_GALLERY_SCREEN_ID,
        title: "Gen-UI Gallery",
        Component: (props) => <GalleryScreen {...props} playAudio={playAudio} />,
      }),
      client.addSidebarHeaderItem({
        id: GENUI_GALLERY_SCREEN_ID,
        title: "Gen-UI Gallery",
        Component: GallerySidebarItem,
      }),
      client.addWorkspacePanel({
        id: GENUI_GALLERY_PANEL_ID,
        title: "Gen-UI Gallery",
        icon: "LayoutGrid",
        locations: ["workspace", "explorer"],
        Component: (props) => <GalleryWorkspacePanel {...props} playAudio={playAudio} />,
      }),
      client.addSettingsScreen({
        id: GENUI_SETTINGS_ID,
        title: "Generative UI",
        icon: "LayoutGrid",
        Component: GenUiSettingsScreen,
      }),
      client.addSlashCommand({
        name: "genui",
        description: "Enable Generative UI inline components for this agent",
        argumentHint: "[prompt]",
        context: "agent",
        async onSubmit({ args, paseo, rpc, agent }) {
          let instructions: string;
          try {
            const response = await rpc(genuiInstructionsRpc, {});
            instructions = response.instructions;
          } catch {
            instructions = buildFullInstructions(true);
          }
          const prompt = args.trim()
            ? `${instructions}\n\n${args.trim()}`
            : `${instructions}\n\nAcknowledge briefly and use \`\`\`ui blocks in your replies from now on.`;
          await paseo.agents.ref(agent.id).send(prompt);
        },
      }),
      client.addSlashCommand({
        name: "genui-demo",
        description: "Insert a live interactive Gen-UI block into this chat",
        argumentHint: "[ComponentName]",
        context: "agent",
        async onSubmit({ args, rpc, agent }) {
          await rpc(appendDemoRpc, {
            agentId: agent.id,
            ...(args.trim() ? { component: args.trim() } : {}),
          });
        },
      }),
      client.addSlashCommand({
        name: "genui-gallery",
        description: "Open the Gen-UI Component Gallery & Playground",
        argumentHint: "",
        context: "workspace",
        onSubmit({ openScreen }) {
          openScreen({ screenId: GENUI_GALLERY_SCREEN_ID });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-open-gallery",
        title: "Gen-UI: Open Component Gallery",
        icon: "LayoutGrid",
        keywords: ["genui", "gallery", "charts", "diagrams", "ui"],
        context: "global",
        onSelect({ openScreen }) {
          openScreen({ screenId: GENUI_GALLERY_SCREEN_ID });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-open-workspace-gallery",
        title: "Gen-UI: Open Gallery Panel in Workspace",
        icon: "LayoutGrid",
        keywords: ["genui", "panel", "playground"],
        context: "workspace",
        onSelect({ workspaceLayout }) {
          workspaceLayout.open({ panelId: GENUI_GALLERY_PANEL_ID });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-insert-demo",
        title: "Gen-UI: Insert Interactive Demo Block",
        icon: "Sparkles",
        keywords: ["genui", "demo", "ui"],
        context: "agent",
        async onSelect({ rpc, agent }) {
          await rpc(appendDemoRpc, { agentId: agent.id });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-open-settings",
        title: "Gen-UI: Open Settings",
        icon: "Settings",
        keywords: ["genui", "settings", "web lookups"],
        context: "global",
        onSelect({ openScreen, openSettings }) {
          if (typeof openScreen === "function") {
            requestConsoleTab("genui");
            openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: "genui" } });
            return;
          }
          openSettings(GENUI_SETTINGS_ID);
        },
      }),
    );
  }

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]?.();
    }
  };
}

export {
  GENUI_BLOCK_KIND,
  GENUI_TEXT_KIND,
  GenUiBuildingRow,
  GenUiSettingsScreen,
  LiveUi,
  SpecBlockView,
  TimelineBlockItem,
  TimelineTextItem,
  hasGenUiFenceCandidate,
  splitAssistantGenUiSegments,
  splitAssistantGenUiTimeline,
  splitTimelineMessage,
  type AssistantGenUiSegment,
  type SplitAssistantGenUiOptions,
};
