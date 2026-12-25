import {
  orvletPluginsConfigureParamsSchema,
  orvletPluginsResetConfigParamsSchema,
  orvletPluginsListParamsSchema,
  orvletPluginsSetEnabledParamsSchema,
  orvletPluginsValidateParamsSchema,
  orvletPluginsDescribeParamsSchema,
  type OrvletPluginComponentGroup,
  type OrvletPluginsConfigureResult,
  type OrvletPluginsDescribeResult,
  type OrvletPluginsListResult,
  type OrvletPluginsSetEnabledResult,
  type OrvletPluginsValidateResult,
} from "@orvlet/shared";
import {
  configureOrvletPlugin,
  describeOrvletPlugin,
  resolveOrvletPlugins,
  resetOrvletPluginConfig,
  setOrvletPluginEnabled,
  validateOrvletPlugin,
} from "../plugins.js";
import { withPluginStorageLock } from "../lib/plugin-storage-lock.js";
import { createConfig } from "@orvlet/adapters/config";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";
import {
  toPluginInfo,
  createPluginConfigView,
  createMissingConfiguredPluginInfos,
  toPluginDiagnostic,
} from "./plugin-info-projection.js";
import { resolvePluginStorageRoot } from "./plugin-marketplace-operations.js";

// The CLI can project PluginMetadata into the agreed OrvletPluginInfo (keeping only the fields the UI needs).

export async function listPlugins(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsListResult> {
  const params = parseParams(orvletPluginsListParamsSchema, rawParams);
  const configResult = createPluginConfigView(
    context,
    params.workspace.workspacePath,
    params.configScope,
  );
  const outcome = resolveOrvletPlugins({
    configResult,
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  const plugins = outcome.plugins.map((plugin) => toPluginInfo(plugin, configResult));
  // The servers a plugin server name would collide with, from the same loader the runtime uses
  // (the user view does not load project configs, so the workspace is read here in any case).
  const effective =
    params.configScope === "user"
      ? createConfig({ env: context.deps?.env, workingDirectory: params.workspace.workspacePath })
      : configResult;
  const nonPluginMcpServerNames = [
    ...new Set([
      ...Object.keys(effective.config.mcp.servers ?? {}),
      ...effective.sources.user.mcpServerNames,
      ...effective.sources.project.mcpServerNames,
    ]),
  ];
  return {
    plugins: [
      ...plugins,
      ...createMissingConfiguredPluginInfos(
        configResult,
        new Set(plugins.map((plugin) => plugin.id)),
      ),
    ],
    diagnostics: outcome.diagnostics.map(toPluginDiagnostic),
    nonPluginMcpServerNames,
  };
}

export async function setPluginEnabled(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<OrvletPluginsSetEnabledResult> {
  const params = parseParams(orvletPluginsSetEnabledParamsSchema, rawParams);
  abortSignal?.throwIfAborted();
  const result = await setOrvletPluginEnabled({
    enabled: params.enabled,
    logger: context.logger,
    plugin: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  // Activating the config write cannot be rolled back once in progress; if IO cancellation arrives, only block subsequent response and UI writes.
  abortSignal?.throwIfAborted();
  return {
    plugin: {
      ...toPluginInfo(result.plugin),
      enabledSource: params.scope ?? "user",
    },
    enabled: result.enabled,
  };
}

export async function configurePlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsConfigureResult> {
  const params = parseParams(orvletPluginsConfigureParamsSchema, rawParams);
  await configureOrvletPlugin({
    clearOptionKeys: params.clearOptionKeys,
    dryRun: params.dryRun,
    logger: context.logger,
    options: params.options,
    pluginId: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  return { pluginId: params.pluginId, diagnostics: [] };
}

export async function resetPluginConfig(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsConfigureResult> {
  const params = parseParams(orvletPluginsResetConfigParamsSchema, rawParams);
  await resetOrvletPluginConfig({
    logger: context.logger,
    pluginId: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  return { pluginId: params.pluginId, diagnostics: [] };
}

export async function validatePlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsValidateResult> {
  const params = parseParams(orvletPluginsValidateParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const diagnostics = await withPluginStorageLock(pluginStorageRoot, async () =>
    validateOrvletPlugin({
      logger: context.logger,
      marketplace: params.marketplace,
      pluginName: params.pluginName,
      source: params.source,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return {
    ok: diagnostics.every((diagnostic) => diagnostic.severity !== "error"),
    diagnostics: diagnostics.map(toPluginDiagnostic),
    compatibility: {
      runnable: ["skills", "commands", "hooks", "mcpServers", "lspServers", "userConfig"],
      diagnosticOnly: ["agents", "outputStyles", "channels", "settings"],
      unsupported: ["mcpb", "dxt", "npm", "hostPattern", "pathPattern"],
    },
  };
}

export async function describePlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsDescribeResult> {
  const params = parseParams(orvletPluginsDescribeParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const result = await withPluginStorageLock(pluginStorageRoot, async () =>
    describeOrvletPlugin({
      logger: context.logger,
      marketplace: params.marketplace,
      pluginName: params.pluginName,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  const components: OrvletPluginComponentGroup[] = result.components.map((group) => ({
    kind: group.kind,
    items: group.items.map((item) => ({
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
    })),
  }));
  const diagnostics = result.diagnostics.map(toPluginDiagnostic);
  return {
    components,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(result.metadata ? { metadata: result.metadata } : {}),
  };
}

export { getPluginsOverview } from "./plugin-marketplace-operations.js";
export { addPluginMarketplace } from "./plugin-marketplace-operations.js";
export { removePluginMarketplace } from "./plugin-marketplace-operations.js";
export { restoreDefaultPluginMarketplaces } from "./plugin-marketplace-operations.js";
export { updatePluginMarketplace } from "./plugin-marketplace-operations.js";
export { installPlugin } from "./plugin-marketplace-operations.js";
export { uninstallPlugin } from "./plugin-marketplace-operations.js";
export { updatePlugin } from "./plugin-marketplace-operations.js";
export { restoreBuiltinPlugin } from "./plugin-builtin-restore.js";
