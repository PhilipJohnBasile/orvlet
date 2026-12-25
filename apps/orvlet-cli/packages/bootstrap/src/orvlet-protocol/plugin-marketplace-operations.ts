import {
  orvletPluginsInstallParamsSchema,
  orvletPluginsMarketplaceAddParamsSchema,
  orvletPluginsMarketplaceRemoveParamsSchema,
  orvletPluginsMarketplaceRestoreDefaultsParamsSchema,
  orvletPluginsMarketplaceUpdateParamsSchema,
  orvletPluginsOverviewParamsSchema,
  orvletPluginsUninstallParamsSchema,
  orvletPluginsUpdateParamsSchema,
  type OrvletAvailablePluginSummary,
  type OrvletInstalledPluginSummary,
  type OrvletPluginDiagnostic,
  type OrvletPluginMarketplaceSummary,
  type OrvletPluginsInstallResult,
  type OrvletPluginsMarketplaceMutationResult,
  type OrvletPluginsOverviewResult,
  type OrvletPluginsUninstallResult,
} from "@orvlet/shared";
import {
  addOrvletPluginMarketplace,
  getOrvletPluginsOverview,
  installOrvletMarketplacePlugin,
  removeOrvletPluginMarketplace,
  restoreDefaultOrvletPluginMarketplaces,
  uninstallOrvletMarketplacePlugin,
  updateOrvletPluginMarketplace,
} from "../plugins.js";
import { listInstalledPluginRecords } from "@orvlet/adapters/plugins";
import { withPluginStorageLock } from "../lib/plugin-storage-lock.js";
import { getCliStorageRoot, getPluginStorageRoot } from "../app/paths.js";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";
import { createPluginConfigView, toPluginDiagnostic } from "./plugin-info-projection.js";

export async function getPluginsOverview(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsOverviewResult> {
  const params = parseParams(orvletPluginsOverviewParamsSchema, rawParams);
  const overview = getOrvletPluginsOverview({
    configResult: createPluginConfigView(
      context,
      params.workspace.workspacePath,
      params.configScope,
    ),
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  return {
    marketplaces: overview.marketplaces.map(toMarketplaceSummary),
    availablePlugins: overview.availablePlugins.map(toAvailablePluginSummary),
    installedPlugins: overview.installedPlugins.map(toInstalledPluginSummary),
    restorableBuiltins: overview.restorableBuiltins.map(toAvailablePluginSummary),
    diagnostics: overview.diagnostics.map(toPluginDiagnostic),
    capability: { supported: true },
  };
}

export async function addPluginMarketplace(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<OrvletPluginsMarketplaceMutationResult> {
  const params = parseParams(orvletPluginsMarketplaceAddParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const marketplace = await withPluginStorageLock(pluginStorageRoot, async () =>
    addOrvletPluginMarketplace({
      abortSignal,
      dryRun: params.dryRun,
      logger: context.logger,
      source: params.source,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return { marketplace: toMarketplaceSummary(marketplace), diagnostics: [] };
}

export async function removePluginMarketplace(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsMarketplaceMutationResult> {
  const params = parseParams(orvletPluginsMarketplaceRemoveParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  await withPluginStorageLock(pluginStorageRoot, async () =>
    removeOrvletPluginMarketplace({
      logger: context.logger,
      marketplace: params.marketplace,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return { diagnostics: [] };
}

export async function restoreDefaultPluginMarketplaces(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsMarketplaceMutationResult> {
  const params = parseParams(orvletPluginsMarketplaceRestoreDefaultsParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const result = await withPluginStorageLock(pluginStorageRoot, async () =>
    restoreDefaultOrvletPluginMarketplaces({
      logger: context.logger,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return {
    marketplaces: result.marketplaces.map(toMarketplaceSummary),
    restored: result.restored,
    diagnostics: [],
  };
}

export async function updatePluginMarketplace(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<OrvletPluginsMarketplaceMutationResult> {
  const params = parseParams(orvletPluginsMarketplaceUpdateParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const result = await withPluginStorageLock(pluginStorageRoot, async () =>
    updateOrvletPluginMarketplace({
      abortSignal,
      logger: context.logger,
      marketplace: params.marketplace,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return {
    marketplaces: result.marketplaces.map(toMarketplaceSummary),
    diagnostics: result.diagnostics.map(toPluginDiagnostic),
  };
}

export async function installPlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<OrvletPluginsInstallResult> {
  const params = parseParams(orvletPluginsInstallParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const result = await withPluginStorageLock(pluginStorageRoot, async () =>
    installOrvletMarketplacePlugin({
      abortSignal,
      dryRun: params.dryRun,
      reviewContent: params.reviewContent === true || !params.contentReviewId,
      contentReviewId: params.contentReviewId,
      reviewWorkspaceIdentity: params.workspace.workspaceIdentity,
      reviewAction: "install",
      logger: context.logger,
      marketplace: params.marketplace,
      pluginName: params.pluginName,
      scope: params.scope,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return {
    ...(result.contentReview ? { contentReview: result.contentReview } : {}),
    dependencyClosure: result.dependencyClosure,
    installedPlugins: result.installedPlugins.map(toInstalledPluginSummary),
    diagnostics: result.diagnostics.map(toPluginDiagnostic),
  };
}

export async function uninstallPlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsUninstallResult> {
  const params = parseParams(orvletPluginsUninstallParamsSchema, rawParams);
  const removed = await uninstallOrvletMarketplacePlugin({
    logger: context.logger,
    marketplace: params.marketplace,
    pluginId: params.pluginId,
    pluginName: params.pluginName,
    removeCache: params.removeCache,
    workingDirectory: params.workspace.workspacePath,
  });
  return {
    ...(removed ? { removedPlugin: toInstalledPluginSummary(removed) } : {}),
    diagnostics: [],
  };
}

export async function updatePlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsInstallResult> {
  const params = parseParams(orvletPluginsUpdateParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const installed = listInstalledPluginRecords(pluginStorageRoot).filter((record) => {
    if (params.pluginId) return record.id === params.pluginId;
    if (params.marketplace) return record.marketplace === params.marketplace;
    return true;
  });
  if (!params.pluginId || installed.length !== 1) throw new Error("Content review requires exactly one installed plugin target.");
  // and uninstall; all restart cycles are set to the same in-process storageRoot lock,
  // Avoid concurrent update/install incorrectly reading installed_plugins.json / cache.
  return withPluginStorageLock(pluginStorageRoot, async () => {
    const installedPlugins: OrvletInstalledPluginSummary[] = [];
    const dependencyClosure: string[] = [];
    // Recommended diagnosis for each reinstall record: installOrvletMarketplacePlugin should not throw but return
    // the CLI form PluginDiagnostic (see the error branch toMarketplaceInstallDiagnostic),
    // Here on the side of the agreement toPluginDiagnostic projected to OrvletPluginDiagnostic to return,
    // Let the failure reinstall manifest exposure, not silence"success".
    const diagnostics: OrvletPluginDiagnostic[] = [];
    for (const record of installed) {
      const result = await installOrvletMarketplacePlugin({
        logger: context.logger,
        reviewContent: params.reviewContent === true || !params.contentReviewId,
        contentReviewId: params.contentReviewId,
        reviewWorkspaceIdentity: params.workspace.workspaceIdentity,
        reviewAction: "update",
        marketplace: record.marketplace,
        pluginName: record.name,
        scope: record.scope,
        workingDirectory: params.workspace.workspacePath,
      });
      if (result.contentReview) return { contentReview: result.contentReview, installedPlugins: [], dependencyClosure: result.dependencyClosure, diagnostics: result.diagnostics.map(toPluginDiagnostic) };
      installedPlugins.push(...result.installedPlugins.map(toInstalledPluginSummary));
      dependencyClosure.push(...result.dependencyClosure);
      diagnostics.push(...result.diagnostics.map(toPluginDiagnostic));
    }
    return { dependencyClosure, installedPlugins, diagnostics };
  });
}

// Review a suppressed builtin before one-use restoration through the shared storage owner.

function toMarketplaceSummary(input: {
  id: string;
  name: string;
  source: Record<string, unknown>;
  description?: string;
  lastUpdated?: string;
  pluginCount: number;
  isOfficial?: boolean;
  isDefault?: boolean;
  refreshFailure?: OrvletPluginMarketplaceSummary["refreshFailure"];
}): OrvletPluginMarketplaceSummary {
  return {
    id: input.id,
    name: input.name,
    source: input.source,
    ...(input.description ? { description: input.description } : {}),
    ...(input.lastUpdated ? { lastUpdated: input.lastUpdated } : {}),
    pluginCount: input.pluginCount,
    ...(input.isOfficial !== undefined ? { isOfficial: input.isOfficial } : {}),
    ...(input.isDefault ? { isDefault: true } : {}),
    ...(input.refreshFailure ? { refreshFailure: input.refreshFailure } : {}),
  };
}

function toAvailablePluginSummary(input: {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  license?: string;
  version?: string;
  installed: boolean;
  componentTypes?: string[];
  listing?: OrvletAvailablePluginSummary["listing"];
}): OrvletAvailablePluginSummary {
  return {
    id: input.id,
    name: input.name,
    marketplace: input.marketplace,
    ...(input.description ? { description: input.description } : {}),
    ...(input.license ? { license: input.license } : {}),
    ...(input.version ? { version: input.version } : {}),
    installed: input.installed,
    ...(input.componentTypes ? { componentTypes: input.componentTypes } : {}),
    ...(input.listing ? { listing: input.listing } : {}),
  };
}

function toInstalledPluginSummary(input: {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  version?: string;
  enabled: boolean;
  scope: "user" | "workspace";
  installPath?: string;
  installedAt?: string;
  componentTypes?: string[];
  hookDetails?: OrvletInstalledPluginSummary["hookDetails"];
  updateStatus?: "none" | "update-available" | "version-changed";
  latestVersion?: string;
  listing?: OrvletInstalledPluginSummary["listing"];
}): OrvletInstalledPluginSummary {
  return {
    id: input.id,
    name: input.name,
    marketplace: input.marketplace,
    ...(input.description ? { description: input.description } : {}),
    ...(input.version ? { version: input.version } : {}),
    enabled: input.enabled,
    scope: input.scope,
    ...(input.installPath ? { installPath: input.installPath } : {}),
    ...(input.installedAt ? { installedAt: input.installedAt } : {}),
    ...(input.componentTypes ? { componentTypes: input.componentTypes } : {}),
    ...(input.hookDetails ? { hookDetails: input.hookDetails } : {}),
    ...(input.updateStatus ? { updateStatus: input.updateStatus } : {}),
    ...(input.latestVersion ? { latestVersion: input.latestVersion } : {}),
    ...(input.listing ? { listing: input.listing } : {}),
  };
}

export function resolvePluginStorageRoot(workingDirectory: string): string {
  const config = createConfig({ workingDirectory });
  const storageRoot = resolvePath(config.config.storage.dir);
  return getPluginStorageRoot(getCliStorageRoot(storageRoot));
}
