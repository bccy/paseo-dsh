/**
 * Custom pure-black OLED theme variants contributed via `client.addTheme`.
 *
 * Combines Paseo's built-in `pureBlack` surfaces (`#000000` / `#0a0a0a` /
 * `#181818`) with non-green accents so users can try them immediately via
 * plugin reload without rebuilding the iOS app.
 */
import type { PluginThemeContribution } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { guardCleanup } from "./dsh-plugins-guard";

export const CUSTOM_THEME_CONTRIBUTIONS: readonly PluginThemeContribution[] = [
  {
    id: "pure-black-gold",
    name: "纯黑暖金",
    appearance: "dark",
    colors: {
      background: "#000000",
      sidebar: "#000000",
      raised: "#0a0a0a",
      control: "#181818",
      surface3: "#303030",
      surface4: "#454545",
      border: "#262523",
      foreground: "#dad7cb",
      mutedForeground: "#9b968c",
      foregroundExtraMuted: "#75716a",
      accent: "#e1cd81",
      ring: "#e1cd81",
    },
  },
  {
    id: "pure-black-blue",
    name: "纯黑雾蓝",
    appearance: "dark",
    colors: {
      background: "#000000",
      sidebar: "#000000",
      raised: "#0a0a0a",
      control: "#181818",
      surface3: "#303030",
      surface4: "#454545",
      border: "#27272a",
      foreground: "#fafafa",
      mutedForeground: "#a1a1aa",
      foregroundExtraMuted: "#71717a",
      accent: "#7eaaeb",
      ring: "#7eaaeb",
    },
  },
];

export function contributeCustomThemes(client: PluginClientContext): () => void {
  if (typeof client.addTheme !== "function") {
    return () => {};
  }
  return guardCleanup("custom-themes", () => {
    const cleanups: Array<() => void | Promise<void>> = [];
    for (const theme of CUSTOM_THEME_CONTRIBUTIONS) {
      cleanups.push(client.addTheme(theme));
    }
    return () => {
      for (const cleanup of cleanups) {
        void cleanup();
      }
    };
  });
}
