import type { OrvletPluginReferenceCatalogEntry, OrvletPluginsListResult } from "@orvlet/shared";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import { buildPluginMentionMarkdown } from "@/mentions/mentionMarkdown.js";

export interface WorkbenchToolSettingsTarget {
  section: "plugins" | "mcp";
  pluginId?: string;
}

export interface WorkbenchInstalledTool {
  id: string;
  label: string;
  detail: string;
  target: WorkbenchToolSettingsTarget;
  pluginUseBlockedReason?: string;
}

function displayText(value: string): string {
  return value.replace(/\p{Cc}/gu, " ").trim().slice(0, 120);
}

function formatPluginLabel(value: string): string {
  const clean = displayText(value);
  if (!clean) return "Unnamed plugin";
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(clean)) {
    const trimmed = clean.replace(/-plugin$/u, "");
    return trimmed
      .split("-")
      .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
      .join(" ");
  }
  return clean;
}

/** Only installed packages and configured server names; catalog suggestions are not capabilities. */
export function workbenchInstalledTools(result: OrvletPluginsListResult): WorkbenchInstalledTool[] {
  const plugins = result.plugins.filter((plugin) => plugin.packageStatus !== "missing");
  const entries: WorkbenchInstalledTool[] = plugins.map((plugin) => ({
    id: `plugin:${plugin.id}`,
    label: formatPluginLabel(plugin.name),
    detail: plugin.enabled ? "Plugin" : "Plugin · Disabled",
    target: { section: "plugins", pluginId: plugin.id },
    ...(!plugin.enabled || plugin.managedBlockReason ? { pluginUseBlockedReason: plugin.managedBlockReason ? "Disabled by administrator policy" : "This plugin is disabled" } : {}),
  }));
  const serverNames = new Set([
    ...(result.nonPluginMcpServerNames ?? []),
    ...plugins.filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.mcpServerNames),
  ]);
  for (const name of serverNames) {
    const label = displayText(name);
    if (label) entries.push({ id: `mcp:${name}`, label, detail: "Configured MCP server", target: { section: "mcp" } });
  }
  return entries.sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
}

/** The session catalog, not display metadata or a same-name match, authorizes a mention. */
export function workbenchPluginMention(tool: WorkbenchInstalledTool, entry: OrvletPluginReferenceCatalogEntry | undefined): ComposerMentionPrefill | null {
  if (tool.pluginUseBlockedReason || !entry?.enabled || entry.conflictingPluginIds.length || entry.pluginId !== tool.target.pluginId) return null;
  return {
    id: `plugin:${entry.pluginId}`, category: "plugins", label: entry.name, value: entry.pluginId,
    markdown: buildPluginMentionMarkdown(entry.name, entry.pluginId),
    data: { pluginId: entry.pluginId, ...(entry.icon ? { icon: entry.icon } : {}) },
  };
}
