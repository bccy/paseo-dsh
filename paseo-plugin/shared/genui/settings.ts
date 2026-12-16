import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const GENUI_SETTINGS_ID = "genui-preferences";

export const genuiSettings = defineSettings({
  id: GENUI_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    autoInstructions: z.boolean().default(true),
    autoRepair: z.boolean().default(true),
    webLookups: z.boolean().default(true),
    extraFolders: z.string().default(""),
    sidebarItem: z.boolean().default(true),
  }),
});

export type GenUiSettingsValues = z.output<typeof genuiSettings.schema>;

export const GENUI_SETTINGS_DEFAULTS: GenUiSettingsValues = {
  autoInstructions: true,
  autoRepair: true,
  webLookups: true,
  extraFolders: "",
  sidebarItem: true,
};

export function parseFolders(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((folder) => folder.trim())
    .filter((folder) => folder !== "");
}
