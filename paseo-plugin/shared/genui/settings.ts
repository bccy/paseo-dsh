import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const GENUI_SETTINGS_ID = "genui-preferences";
export const GENUI_GALLERY_SCREEN_ID = "genui-gallery";
export const GENUI_GALLERY_PANEL_ID = "genui-gallery";

export const GENUI_PROMPT_PROFILES = ["compact", "minimal", "full"] as const;
export type GenUiPromptProfile = (typeof GENUI_PROMPT_PROFILES)[number];

export const genuiSettings = defineSettings({
  id: GENUI_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    autoInstructions: z.boolean().default(true),
    autoRepair: z.boolean().default(true),
    webLookups: z.boolean().default(true),
    extraFolders: z.string().default(""),
    /** Prompt verbosity preset: compact (default, ~4 KB), minimal (~2 KB), or full (~18 KB upstream). */
    promptProfile: z.enum(GENUI_PROMPT_PROFILES).default("compact"),
    /** Include Map / ImageSearch / Gallery / Hotspots in injected instructions (renderers always stay enabled). */
    includeMedia: z.boolean().default(false),
    /** Include Timer / Quiz / Flashcards / Walkthrough in injected instructions. */
    includeWidgets: z.boolean().default(false),
    /** Include Transcript / Compare / Provenance in injected instructions (Acceptance stays included). */
    includeMultimodalEvidence: z.boolean().default(false),
    /** Include ```app HTML sandbox guidance in injected instructions. */
    includeHtmlApp: z.boolean().default(false),
    /** Include Draft inline-editing component in injected instructions. */
    includeDraft: z.boolean().default(false),
    /** Legacy persisted key kept for backward compatibility; gallery sidebar entry is retired. */
    sidebarItem: z.boolean().default(false),
  }),
});

export type GenUiSettingsValues = z.output<typeof genuiSettings.schema>;

export const GENUI_SETTINGS_DEFAULTS: GenUiSettingsValues = {
  autoInstructions: true,
  autoRepair: true,
  webLookups: true,
  extraFolders: "",
  promptProfile: "compact",
  includeMedia: false,
  includeWidgets: false,
  includeMultimodalEvidence: false,
  includeHtmlApp: false,
  includeDraft: false,
  sidebarItem: false,
};

export function parseFolders(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((folder) => folder.trim())
    .filter((folder) => folder !== "");
}
