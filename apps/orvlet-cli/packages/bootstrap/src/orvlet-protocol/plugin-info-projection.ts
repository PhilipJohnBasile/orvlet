import type { OrvletPluginDiagnostic, OrvletPluginInfo } from "@orvlet/shared";
import type { PluginDiagnostic, PluginMetadata } from "@orvlet/contracts";
import { resolveOfficialPluginHostMcpServerNames } from "../app/official-plugin-definitions.js";
import {
  createConfig,
  resolvePath,
  type ConfigResult,
} from "@orvlet/adapters/config";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

export function toPluginInfo(plugin: PluginMetadata, configResult?: ConfigResult): OrvletPluginInfo {
  const hostMcpServerNames = resolveOfficialPluginHostMcpServerNames(plugin.id);
  const configuredOptions = Object.fromEntries(
    Object.entries(plugin.configuredOptions ?? {}).filter(
      ([key]) => plugin.userConfig?.[key]?.sensitive !== true,
    ),
  );
  const enabledSource = configResult?.sources.plugins.enabled[plugin.id];
  const optionSources = configResult?.sources.plugins.options[plugin.id];
  const rootSource =
    plugin.source === "inline" && configResult
      ? resolveInlinePluginRootSource(plugin.rootPath, configResult)
      : undefined;
  return {
    id: plugin.id,
    name: plugin.name,
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    enabled: plugin.enabled,
    ...(plugin.managedBlockReason ? { managedBlockReason: plugin.managedBlockReason } : {}),
    source: plugin.source,
    marketplace: plugin.marketplace,
    // manifest author/homepage return fields (Store listing takes priority).
    ...(plugin.author !== undefined ? { author: plugin.author } : {}),
    ...(plugin.authorUrl !== undefined ? { authorUrl: plugin.authorUrl } : {}),
    ...(plugin.homepage !== undefined ? { homepage: plugin.homepage } : {}),
    // Starter prompts (specs/plugin-starter-prompts.md); the page shows them only when enabled.
    ...(plugin.starterPrompts?.length ? { starterPrompts: [...plugin.starterPrompts] } : {}),
    skillCount: plugin.skillCount,
    skillRootCount: plugin.skillRootCount,
    commandRootCount: plugin.commandRootCount,
    // The authority component list is below; Name+description come from the loader and are unrelated to the (detail) UI, which displays them directly.
    components: plugin.components.map((group) => ({
      kind: group.kind,
      items: group.items.map((item) => ({
        name: item.name,
        ...(item.description ? { description: item.description } : {}),
      })),
    })),
    declaredMcpServerNames: plugin.declaredMcpServerNames,
    mcpServerNames: plugin.mcpServerNames,
    ...(hostMcpServerNames.length > 0 ? { hostMcpServerNames } : {}),
    hookDetails: plugin.hookDetails,
    rootPath: plugin.rootPath,
    ...(plugin.userConfig ? { userConfig: plugin.userConfig } : {}),
    ...(Object.keys(configuredOptions).length > 0 ? { configuredOptions } : {}),
    ...(rootSource ? { rootSource } : {}),
    ...(enabledSource ? { enabledSource } : {}),
    ...(optionSources && Object.keys(optionSources).length > 0 ? { optionSources } : {}),
  };
}

function resolveInlinePluginRootSource(
  pluginRootPath: string,
  configResult: ConfigResult,
): "user" | "workspace" | undefined {
  const resolvedPluginRoot = normalizePluginRootForComparison(pluginRootPath);
  // Workspace priority: when the same path appears in both configuration layers, the project declaration is evidence of higher-priority attribution.
  if (
    configResult.sources.plugins.dirs.workspace.some(
      (rootPath) => normalizePluginRootForComparison(rootPath) === resolvedPluginRoot,
    )
  ) {
    return "workspace";
  }
  if (
    configResult.sources.plugins.dirs.user.some(
      (rootPath) => normalizePluginRootForComparison(rootPath) === resolvedPluginRoot,
    )
  ) {
    return "user";
  }
  return undefined;
}

export function createPluginConfigView(
  context: OrvletProtocolAgentServerContext,
  workspacePath: string,
  configScope: "user" | "workspace" | undefined,
): ConfigResult {
  // User and Workspace settings now share the same pair of Host Plugin configuration views.
  // The User view continues to load the project config; the Workspace override is projected onto the User's current value;
  // When workingDirectory is not passed, the User/default can be retained while the caller decides via workspacePath.
  // package storage and relative implementation.
  return createConfig({
    env: context.deps?.env,
    ...(configScope === "user" ? {} : { workingDirectory: workspacePath }),
  });
}

export function createMissingConfiguredPluginInfos(
  configResult: ConfigResult,
  discoveredPluginIds: ReadonlySet<string>,
): OrvletPluginInfo[] {
  const configuredPluginIds = new Set([
    ...Object.keys(configResult.config.plugins.enabledPlugins),
    ...Object.keys(configResult.config.plugins.options),
  ]);
  return [...configuredPluginIds].flatMap((pluginId) => {
    if (discoveredPluginIds.has(pluginId)) return [];
    const separatorIndex = pluginId.lastIndexOf("@");
    if (separatorIndex <= 0 || separatorIndex === pluginId.length - 1) {
      return [];
    }
    const enabledSource = configResult.sources.plugins.enabled[pluginId];
    const optionSources = configResult.sources.plugins.options[pluginId];
    return [
      {
        id: pluginId,
        name: pluginId.slice(0, separatorIndex),
        enabled: configResult.config.plugins.enabledPlugins[pluginId] ?? false,
        source: "missing",
        marketplace: pluginId.slice(separatorIndex + 1),
        skillCount: 0,
        skillRootCount: 0,
        commandRootCount: 0,
        components: [],
        declaredMcpServerNames: [],
        mcpServerNames: [],
        rootPath: "",
        packageStatus: "missing",
        ...(enabledSource ? { enabledSource } : {}),
        ...(optionSources && Object.keys(optionSources).length > 0 ? { optionSources } : {}),
      },
    ];
  });
}

function normalizePluginRootForComparison(rootPath: string): string {
  return resolvePath(rootPath);
}

export function toPluginDiagnostic(diagnostic: PluginDiagnostic): OrvletPluginDiagnostic {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    severity: diagnostic.severity,
    ...(diagnostic.pluginId !== undefined ? { pluginId: diagnostic.pluginId } : {}),
    // Only the plugin folder's own name, never the absolute path (specs/plugin-load-failure-notice.md).
    ...(diagnostic.pluginId === undefined && diagnostic.path ? { pluginName: pluginFolderName(diagnostic.path) } : {}),
  };
}

function pluginFolderName(path: string): string {
  const parts = path.split(/[\\/]+/u).filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (/^plugin\.json$/u.test(last) && parts.length >= 3) return parts.at(-3) ?? last;
  return last;
}
