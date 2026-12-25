import type { PluginDiagnostic } from "@orvlet/contracts";
import { isRecord } from "./helpers.js";
import { loadPluginMcpServerDefinitions } from "./mcp.js";
import { enumeratePluginComponents } from "./plugin-components.js";
import { resolveMarketplacePluginPreviewRoot } from "./marketplace.js";
import type { LoadedPlugin } from "./types.js";
import { inspectPluginHooks } from "./plugin-hooks.js";

/** What a plugin would add and run, read from its files on this machine (specs/plugin-manager-tool.md). */
export interface MarketplacePluginPreview {
  /** False when its files are not on this machine (a Git, GitHub or archive source not installed yet). */
  local: boolean;
  origin: string;
  version?: string;
  description?: string;
  skills: string[];
  commands: string[];
  agents: string[];
  hooks: { event: string; matcher?: string; command: string }[];
  mcpServers: { name: string; command?: string; args?: string[]; url?: string }[];
  lspServers: { name: string; command?: string; args?: string[] }[];
  /** Problems reading the files; a preview with errors must not be treated as complete. */
  errors: string[];
}

export function previewServer(name: string, value: unknown): { name: string; command?: string; args?: string[]; url?: string } {
  const record = isRecord(value) ? value : {};
  const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string") : undefined;
  return {
    name,
    ...(typeof record.command === "string" ? { command: record.command } : {}),
    ...(args && args.length ? { args } : {}),
    ...(typeof record.url === "string" ? { url: record.url } : {}),
  };
}

/**
 * Read-only preview of a marketplace plugin: never clones, downloads or refreshes. Hooks and MCP
 * servers come from the loader's own parsers, exactly as declared (variables unexpanded).
 */
export function previewMarketplacePlugin(input: {
  marketplace: string;
  name: string;
  storageRoot: string;
}): MarketplacePluginPreview | null {
  const root = resolveMarketplacePluginPreviewRoot(input);
  if (!root) return null;
  const empty = { skills: [], commands: [], agents: [], hooks: [], mcpServers: [], lspServers: [], errors: [] };
  if (root.kind === "remote") {
    return {
      ...empty,
      local: false,
      origin: root.origin,
      ...(root.entry.version ? { version: root.entry.version } : {}),
      ...(root.entry.description ? { description: root.entry.description } : {}),
    };
  }
  const diagnostics: PluginDiagnostic[] = [];
  const loaded: LoadedPlugin = {
    id: `${input.name}@${input.marketplace}`,
    manifest: root.manifest,
    manifestPath: root.manifestPath,
    marketplace: input.marketplace,
    rootPath: root.rootPath,
    source: "cache",
  };
  const groups = enumeratePluginComponents(root.rootPath, root.manifest, { diagnostics, loaded });
  const names = (kind: string) =>
    groups.filter((group) => group.kind === kind).flatMap((group) => group.items.map((item) => item.name));
  const hooks = inspectPluginHooks({ dataPath: "", diagnostics, loaded, runnable: false }).details.map((detail) => ({
    event: detail.event,
    ...(detail.matcher !== undefined ? { matcher: detail.matcher } : {}),
    command: [detail.command, ...(detail.args ?? [])].join(" "),
  }));
  const mcpServers = Object.entries(loadPluginMcpServerDefinitions({ diagnostics, loaded })).map(([name, value]) =>
    previewServer(name, value),
  );
  const lspSpec = (root.manifest as { lspServers?: unknown }).lspServers;
  const lspServers = isRecord(lspSpec)
    ? Object.entries(lspSpec).map(([name, value]) => {
        const server = previewServer(name, value);
        return { name, ...(server.command ? { command: server.command } : {}), ...(server.args ? { args: server.args } : {}) };
      })
    : [];
  const errors = diagnostics
    .filter((item) => item.severity === "error")
    .map((item) => item.message);
  if (lspSpec !== undefined && !isRecord(lspSpec)) errors.push("Language servers are declared in a form the preview cannot show.");
  const manifestVersion = typeof root.manifest.version === "string" ? root.manifest.version : undefined;
  const version = manifestVersion ?? root.entry?.version;
  const description = typeof root.manifest.description === "string" ? root.manifest.description : root.entry?.description;
  return {
    local: true,
    origin: root.origin,
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    skills: names("skill"),
    commands: names("command"),
    agents: names("agent"),
    hooks,
    mcpServers,
    lspServers,
    errors,
  };
}
