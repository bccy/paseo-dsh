/**
 * Integrated Generative UI client contribution for `paseo-dsh`.
 *
 * Registers:
 * - `genui-block` & `genui-text` timeline renderers (both valid `^[a-z][a-z0-9-]*$`
 *   kinds matching the payload schema of `paseo-plugin-genui`; standard ```` ```ui ```` /
 *   ```` ```app ```` Markdown fences replay seamlessly, while historic persisted `render_ui`
 *   plugin items remain bound to their original `pluginId` by the Paseo host).
 * - Reply-queue composer pills.
 * - Slash commands (`/genui`, `/genui-demo`, `/genui-gallery`) and Command Center
 *   shortcuts that open directly inside the unified DSH Console `GenUI` tab (no
 *   standalone gallery screen, workspace panel, sidebar item, or duplicate settings screen).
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
import { buildGenUiInstructions } from "../../shared/genui/instructions";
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
} from "../../shared/genui/settings";
import { requestGenUiSection } from "./console-tab-copy";
import { GenUiConsoleTab } from "./gallery";
import { GenUiBuildingRow, LiveUi, SpecBlockView, TimelineBlockItem, TimelineTextItem } from "./live-ui";
import { registerQueuePills } from "./queue-pill";
import { GenUiSettingsContent } from "./settings";
import type { WorkspaceLayout } from "./web";

export { GENUI_GALLERY_PANEL_ID, GENUI_GALLERY_SCREEN_ID };

export function createGenUiPlayAudio(client: PluginClientContext): (dataUrl: string) => Promise<void> {
  return async (dataUrl: string) => {
    const comma = dataUrl.indexOf(",");
    if (comma === -1) return;
    const header = dataUrl.slice(0, comma);
    const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
    const mimeType = mimeMatch?.[1] ?? "audio/wav";
    const base64 = dataUrl.slice(comma + 1);
    await client.playAudio({ base64, mimeType });
  };
}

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
  const playAudio = createGenUiPlayAudio(client);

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
      client.addSlashCommand({
        name: "genui",
        description: "为当前会话启用 GenUI 交互组件指令",
        argumentHint: "[prompt]",
        context: "agent",
        async onSubmit({ args, paseo, rpc, agent }) {
          let instructions: string;
          try {
            const response = await rpc(genuiInstructionsRpc, {});
            instructions = response.instructions;
          } catch {
            instructions = buildGenUiInstructions({ profile: "compact", webLookups: false });
          }
          const prompt = args.trim()
            ? `${instructions}\n\n${args.trim()}`
            : `${instructions}\n\nAcknowledge briefly and use \`\`\`ui blocks in your replies from now on.`;
          await paseo.agents.ref(agent.id).send(prompt);
        },
      }),
      client.addSlashCommand({
        name: "genui-demo",
        description: "在当前会话插入一张 GenUI 交互演示卡片",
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
        description: "打开控制台内的 GenUI 组件画廊与在线调试台",
        argumentHint: "",
        context: "workspace",
        onSubmit({ openScreen }) {
          requestGenUiSection("gallery");
          requestConsoleTab("genui");
          openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: "genui", section: "gallery" } });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-open-gallery",
        title: "GenUI：打开组件画廊与调试台",
        icon: "LayoutGrid",
        keywords: ["genui", "gallery", "playground", "charts", "diagrams", "ui", "画廊", "组件"],
        context: "global",
        onSelect({ openScreen }) {
          requestGenUiSection("gallery");
          requestConsoleTab("genui");
          openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: "genui", section: "gallery" } });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-insert-demo",
        title: "GenUI：插入交互演示卡片",
        icon: "Sparkles",
        keywords: ["genui", "demo", "ui", "演示"],
        context: "agent",
        async onSelect({ rpc, agent }) {
          await rpc(appendDemoRpc, { agentId: agent.id });
        },
      }),
      client.addCommandCenterItem({
        id: "genui-open-settings",
        title: "GenUI：打开设置与组件画廊",
        icon: "Settings",
        keywords: ["genui", "settings", "web lookups", "设置", "画廊"],
        context: "global",
        onSelect({ openScreen }) {
          requestGenUiSection("settings");
          requestConsoleTab("genui");
          openScreen({ screenId: CONSOLE_SCREEN_ID, params: { tab: "genui", section: "settings" } });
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
  GenUiConsoleTab,
  GenUiSettingsContent,
  LiveUi,
  SpecBlockView,
  TimelineBlockItem,
  TimelineTextItem,
  hasGenUiFenceCandidate,
  requestGenUiSection,
  splitAssistantGenUiSegments,
  splitAssistantGenUiTimeline,
  splitTimelineMessage,
  type AssistantGenUiSegment,
  type SplitAssistantGenUiOptions,
};
