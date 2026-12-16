import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const GENUI_SETTINGS_ID = "genui-preferences";
export const GENUI_GALLERY_SCREEN_ID = "genui-gallery";
export const GENUI_GALLERY_PANEL_ID = "genui-gallery";

export const genuiSettings = defineSettings({
  id: GENUI_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    autoInstructions: z.boolean().default(true),
    autoRepair: z.boolean().default(true),
    webLookups: z.boolean().default(true),
    extraFolders: z.string().default(""),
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
  sidebarItem: false,
};

export function parseFolders(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((folder) => folder.trim())
    .filter((folder) => folder !== "");
}
