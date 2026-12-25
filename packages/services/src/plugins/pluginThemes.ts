// Color themes shipped by enabled plugins (specs/plugin-sources.md, "Plugin color themes"). Themes are
// data validated with the user theme schema; the folder and every file must stay inside the plugin.
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseUserThemeFile, USER_THEME_MAX_BYTES, type UserColorTheme } from "@orvlet/shared/color-themes";
import { resolvePluginContainedPath } from "./pluginPathContainment.js";

export const MAX_PLUGIN_THEME_FILES = 16;

export interface PluginThemeEntry {
  pluginId: string;
  pluginName: string;
  file: string;
  theme?: UserColorTheme;
  error?: string;
}

export async function readPluginThemes(plugin: { id: string; name: string; rootPath: string }): Promise<PluginThemeEntry[]> {
  const folder = await resolvePluginContainedPath(plugin.rootPath, "themes");
  if (!folder.ok) return [];
  const names = await readdir(folder.path).catch(() => [] as string[]);
  const entries: PluginThemeEntry[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort().slice(0, MAX_PLUGIN_THEME_FILES)) {
    const base = { pluginId: plugin.id, pluginName: plugin.name, file: `themes/${name}` };
    const contained = await resolvePluginContainedPath(plugin.rootPath, join("themes", name));
    if (!contained.ok) {
      entries.push({ ...base, error: "The theme file leaves the plugin folder." });
      continue;
    }
    const info = await lstat(contained.path).catch(() => null);
    if (!info || (!info.isFile() && !info.isSymbolicLink())) continue;
    if (info.size > USER_THEME_MAX_BYTES) {
      entries.push({ ...base, error: "The theme file is larger than 64 KiB." });
      continue;
    }
    try {
      const text = await readFile(contained.path, "utf8");
      if (Buffer.byteLength(text) > USER_THEME_MAX_BYTES) {
        entries.push({ ...base, error: "The theme file is larger than 64 KiB." });
        continue;
      }
      const parsed = parseUserThemeFile(text);
      entries.push(parsed.ok ? { ...base, theme: parsed.theme } : { ...base, error: parsed.error });
    } catch (error) {
      entries.push({ ...base, error: `The theme file could not be read (${error instanceof Error ? error.message : String(error)}).` });
    }
  }
  return entries;
}
