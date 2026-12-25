export type { MarketplaceSource, PluginMarketplaceEntry, PluginMarketplaceManifest, KnownMarketplaceRecord, MarketplaceRefreshFailure, InstalledPluginRecord, PluginValidationDiagnostic, DescribeMarketplacePluginResult, PluginManifestDisplayMetadata, MarketplacePluginPreviewRoot, InstalledPluginEvaluationCondition, InstalledPluginEvaluationSnapshot } from "./marketplace-types.js";
export { getPluginDataDir } from "./marketplace-values.js";
export { parseMarketplaceSourceInput, readPluginSourceSha, readPluginSourceIdentityPin } from "./marketplace-source-fields.js";
export { parseEntryStoreListing, normalizeAuthorValue } from "./marketplace-manifest.js";
export { loadKnownMarketplacesSync, ensureDefaultPluginMarketplaces, restoreDefaultPluginMarketplaces, loadDefaultMarketplacesStateSync, loadMarketplaceManifestSync, listInstalledPluginRecords, resolveInstalledPluginRoot } from "./marketplace-records.js";
export { assertAllowedGitCloneUrl, buildPluginSourceCloneArgs, buildMarketplaceCloneArgs } from "./marketplace-git.js";
export { ensureMarketplaceManifestAvailable, addMarketplace, updateMarketplace, removeMarketplace } from "./marketplace-operations.js";
export { prepareMarketplacePluginContent, installMarketplacePlugin, uninstallMarketplacePlugin } from "./marketplace-install.js";
export { matchPluginRelevance, parsePluginRelevance, scanWorkspaceSignals, type PluginRelevance, type WorkspaceSignals } from "./plugin-relevance.js";
export {
  describeDisableRefusal,
  findInstalledPluginDependents,
  findOrphanedAutoInstalledPlugins,
  pruneOrphanedPluginDependencies,
  type PrunePluginDependenciesResult,
} from "./plugin-dependents.js";
export { validateMarketplacePlugin, validateMarketplaceSource, validateLocalPluginPath } from "./marketplace-validation.js";
export { describePluginEntrySource, resolveMarketplacePluginPreviewRoot, describeMarketplacePlugin } from "./marketplace-preview.js";
export { createInstalledPluginEvaluationSnapshot } from "./marketplace-evaluation.js";
export type { PluginComponentGroup, PluginComponentItem, PluginComponentKind } from "./plugin-components.js";
