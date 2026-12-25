// Remove an inline plugin directory from a configuration file's `plugins.dirs` list (row 2693).
import { resolve } from "node:path";
import { readJsonConfigFileOrEmpty, atomicWriteJson } from "./file-config-io.js";
import { isRecord } from "./file-config-patches.js";

/**
 * Remove an inline plugin's directory from `plugins.dirs` when it is uninstalled. Inline plugins
 * (a shared `.orvletplugin`, a synced plugin or a local folder) live under `~/.orvlet/plugins` and are
 * loaded from this list, not from a marketplace cache record.
 */
export async function removePluginDirFromFileConfig(
  filePath: string,
  pluginDir: string,
): Promise<{ path: string; pluginDir: string; removed: boolean }> {
  const resolvedPath = resolve(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const dirs = Array.isArray(plugins.dirs)
    ? plugins.dirs.filter((item): item is string => typeof item === "string")
    : [];
  const target = resolve(pluginDir);
  const nextDirs = dirs.filter((item) => resolve(item) !== target);
  if (nextDirs.length === dirs.length) {
    return { path: resolvedPath, pluginDir: target, removed: false };
  }
  await atomicWriteJson(resolvedPath, {
    ...parsed,
    plugins: {
      ...plugins,
      dirs: nextDirs,
    },
  });
  return { path: resolvedPath, pluginDir: target, removed: true };
}
