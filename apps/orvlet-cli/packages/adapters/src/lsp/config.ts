// LSP server configuration: user/project files, plugin `lspServers`, built-in detection (specs/lsp.md).
// The layer parsing and merge are shared with the Local Host's editor pool (`@orvlet/shared`); only
// the plugin layer, which the editor pool does not use, is read here.

import { isAbsolute, relative, resolve } from "node:path";
import {
  expandLspPluginVariables,
  isJsonRecord,
  parseLspConfigLayer,
  type LspLayerReadResult,
  type LspServerEntry,
} from "@orvlet/shared/language-servers";
import { readJsonObjectFile } from "@orvlet/shared/language-servers-node";

export {
  builtinLayer,
  mergeLspLayers,
  type LspConfigLayer,
  type LspConfigSource,
  type LspLayerReadResult,
  type LspServerSpec,
  type MergedLspConfig,
} from "@orvlet/shared/language-servers";
export { configFileStamp, projectLspConfigPath, readLspConfigFile } from "@orvlet/shared/language-servers-node";

/** An enabled plugin whose manifest may declare `lspServers` (or ship `.lsp.json`). */
export interface LspPluginSource {
  name: string;
  rootPath: string;
  manifestPath: string;
  dataPath?: string;
}

export async function readPluginLspLayer(plugin: LspPluginSource): Promise<LspLayerReadResult> {
  const manifest = await readJsonObjectFile(plugin.manifestPath);
  const declared = manifest.kind === "ok" ? manifest.value.lspServers : undefined;
  let servers: unknown = declared;
  let origin = plugin.manifestPath;
  if (declared === undefined || typeof declared === "string") {
    const relativePath = typeof declared === "string" ? declared : ".lsp.json";
    const filePath = resolve(plugin.rootPath, relativePath);
    const inside = relative(plugin.rootPath, filePath);
    if (inside.startsWith("..") || isAbsolute(inside)) {
      return { warnings: [`Plugin ${plugin.name}: lspServers path leaves the plugin directory`] };
    }
    const file = await readJsonObjectFile(filePath);
    if (file.kind === "missing") {
      return typeof declared === "string"
        ? { warnings: [`Plugin ${plugin.name}: ${relativePath} does not exist`] }
        : { warnings: [] };
    }
    if (file.kind === "invalid") return { warnings: [`${filePath}: ${file.message}`] };
    servers = file.value;
    origin = filePath;
  }
  if (!isJsonRecord(servers)) {
    return { warnings: [`Plugin ${plugin.name}: lspServers must be an object or a file path`] };
  }
  const parsed = parseLspConfigLayer(servers, "plugin", origin);
  if (!parsed.layer) return parsed;
  const variables: Record<string, string> = {
    ORVLET_PLUGIN_ROOT: plugin.rootPath,
    CLAUDE_PLUGIN_ROOT: plugin.rootPath,
    ...(plugin.dataPath
      ? { ORVLET_PLUGIN_DATA: plugin.dataPath, CLAUDE_PLUGIN_DATA: plugin.dataPath }
      : {}),
  };
  const namespaced: Record<string, LspServerEntry> = {};
  for (const [name, entry] of Object.entries(parsed.layer.servers)) {
    namespaced[`plugin:${plugin.name}:${name}`] = expandLspPluginVariables(entry, variables);
  }
  return { layer: { ...parsed.layer, servers: namespaced }, warnings: parsed.warnings };
}
