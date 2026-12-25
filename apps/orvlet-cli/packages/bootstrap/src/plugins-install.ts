import { retainPluginContentReview, consumePluginContentReview } from "./plugin-content-reviews.js";
import { isDeepStrictEqual } from "node:util";
import { enablePluginsByDefaultInFileConfig, removeSuppressedBuiltinInFileConfig } from "@orvlet/adapters/config";
import {
  ensureDefaultPluginMarketplaces,
  installMarketplacePlugin,
  prepareMarketplacePluginContent,
  disposePreparedPluginContent,
  loadKnownMarketplacesSync,
  loadMarketplaceManifestSync,
  validateMarketplacePlugin,
  validateMarketplaceSource,
} from "@orvlet/adapters/plugins";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { managedPluginBlockReason } from "@orvlet/shared/managed-requirements";
import { restoreBuiltinPluginCore, verifyPreparedBundledContent } from "./plugins-configuration.js";
import {
  materializeDeclaredMarketplaceForExplicitAction,
  resolveDeclaredMarketplaceSources,
  resolvePluginContext,
} from "./plugins-context.js";
import {
  createMarketplaceSourceRepointDiagnostic,
  toMarketplaceInstallDiagnostic,
  toPluginDiagnostic,
} from "./plugins-diagnostics.js";
import { resolveOrvletPlugins } from "./plugins-discovery.js";
import { toInstalledPluginData } from "./plugins-projections.js";
import { type InstallOrvletMarketplacePluginOptions, type OrvletPluginInstallData } from "./plugins-types.js";

export async function installOrvletMarketplacePlugin(
  options: InstallOrvletMarketplacePluginOptions,
): Promise<OrvletPluginInstallData> {
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);
  // specs/managed-policy.md, "Plugins": nothing the administrator revoked or did not approve is
  // installed (or restored), not even for a dry run.
  const managedBlockReason = managedPluginBlockReason(
    configResult.config.plugins.managed,
    `${options.pluginName}@${options.marketplace}`,
  );
  if (managedBlockReason) {
    return {
      dependencyClosure: [],
      installedPlugins: [],
      diagnostics: [
        toPluginDiagnostic({
          code: "plugin_blocked_by_administrator",
          message: managedBlockReason,
          pluginId: `${options.pluginName}@${options.marketplace}`,
          severity: "error",
        }),
      ],
    };
  }
  ensureDefaultPluginMarketplaces(pluginStorageRoot);
  if (options.dryRun === true) {
    const declarationSource = resolveDeclaredMarketplaceSources({
      configResult,
    }).get(options.marketplace);
    const known = loadKnownMarketplacesSync(pluginStorageRoot).find(
      (record) => record.id === options.marketplace,
    );
    if (declarationSource && known && !isDeepStrictEqual(known.source, declarationSource)) {
      return {
        dependencyClosure: [],
        installedPlugins: [],
        diagnostics: [createMarketplaceSourceRepointDiagnostic(options.marketplace)],
      };
    }
    if (
      declarationSource &&
      (!known || !loadMarketplaceManifestSync(pluginStorageRoot, options.marketplace))
    ) {
      return {
        dependencyClosure: [],
        installedPlugins: [],
        diagnostics: (
          await validateMarketplaceSource({
            expectedId: options.marketplace,
            pluginName: options.pluginName,
            signal: options.abortSignal,
            source: declarationSource,
            storageRoot: pluginStorageRoot,
          })
        ).map(toPluginDiagnostic),
      };
    }
    return {
      dependencyClosure: [],
      installedPlugins: [],
      diagnostics: (
        await validateMarketplacePlugin({
          marketplace: options.marketplace,
          name: options.pluginName,
          storageRoot: pluginStorageRoot,
        })
      ).map(toPluginDiagnostic),
    };
  }
  const reviewBinding = JSON.stringify([pluginStorageRoot, options.reviewWorkspaceIdentity?.trim() || workingDirectory, options.reviewAction ?? "install", options.marketplace, options.pluginName]);
  if (options.reviewContent && options.contentReviewId) throw new Error("Preview and acceptance cannot be combined.");
  if (options.reviewContent || !options.contentReviewId) {
    await materializeDeclaredMarketplaceForExplicitAction({ configResult, marketplaceId: options.marketplace, pluginStorageRoot, abortSignal: options.abortSignal, workingDirectory });
    const prepared = await prepareMarketplacePluginContent({ marketplace: options.marketplace, name: options.pluginName, storageRoot: pluginStorageRoot, signal: options.abortSignal });
    const contentReview = await retainPluginContentReview(reviewBinding, prepared);
    return { installedPlugins: [], dependencyClosure: prepared.plugins.map((plugin) => plugin.id), diagnostics: [], contentReview };
  }
  const pluginId = `${options.pluginName}@${options.marketplace}`;
  const bundledEntry = loadMarketplaceManifestSync(
    pluginStorageRoot,
    options.marketplace,
  )?.plugins.find((entry) => entry.name === options.pluginName);
  const isSuppressedBundledOfficial =
    options.marketplace === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE &&
    configResult.config.plugins.suppressedBuiltins.includes(pluginId) &&
    (bundledEntry?.source === "filesystem" || bundledEntry?.source === "sea");
  const preparedContent = options.contentReviewId ? await consumePluginContentReview(options.contentReviewId, reviewBinding) : undefined;
  if (isSuppressedBundledOfficial) {
    // The integrated plugins filesystem/SEA entry Only Catalog The indicator is not normal Marketplace source.
    // Direct installation must be reinstalled restore, Avoid the same official cache Write in installed_plugins.json,
    // Otherwise discharge/Updates erroneously identify the built-in asset as the user’s install and break the restore meaning.
    // Currently called by the agreement level storage lock Protection; here must be called the core that is no longer locked,
    // Otherwise the same storageRoot of promise-chain lock They will be waiting for themselves and permanently blocked.
    if (!preparedContent) throw new Error("Built-in plugin restoration requires a complete content review.");
    try {
      await verifyPreparedBundledContent(pluginStorageRoot, preparedContent);
      await restoreBuiltinPluginCore({ ...options, configResult, pluginId });
    } finally {
      await disposePreparedPluginContent(preparedContent);
    }
    const fresh = resolvePluginContext({ ...options, configResult: undefined });
    const outcome = resolveOrvletPlugins({
      ...options,
      configResult: fresh.configResult,
      pluginStorageRoot: fresh.pluginStorageRoot,
    });
    const restored = outcome.plugins.find((plugin) => plugin.id === pluginId);
    if (!restored) {
      return {
        dependencyClosure: [],
        installedPlugins: [],
        diagnostics: [
          toPluginDiagnostic({
            code: "plugin_not_found",
            message: `Bundled plugin could not be restored: ${pluginId}`,
            pluginId,
            severity: "error",
          }),
        ],
      };
    }
    const now = new Date().toISOString();
    return {
      dependencyClosure: [pluginId],
      installedPlugins: [
        toInstalledPluginData(
          {
            id: restored.id,
            name: restored.name,
            marketplace: restored.marketplace,
            version: restored.version ?? "",
            installPath: restored.rootPath,
            installedAt: now,
            updatedAt: now,
            scope: "user",
          },
          restored.enabled,
          restored,
        ),
      ],
      diagnostics: [],
    };
  }
  let installed: Awaited<ReturnType<typeof installMarketplacePlugin>>;
  try {
    if (!preparedContent) await materializeDeclaredMarketplaceForExplicitAction({
      configResult,
      marketplaceId: options.marketplace,
      pluginStorageRoot,
      abortSignal: options.abortSignal,
      workingDirectory,
    });
    installed = await installMarketplacePlugin({
      preparedContent,
      signal: options.abortSignal,
      marketplace: options.marketplace,
      name: options.pluginName,
      // package/cache/installed record It is the goal Host of User inventory;
      // The Old Agreement Workspace scope Only compatible reservations. No change Marketplace default to write User config
      // The meaning. installed record no workspace identity, You cannot allow it to be involved Workspace Configuration is affiliated.
      scope: "user",
      storageRoot: pluginStorageRoot,
    });
  } catch (error) {
    return {
      dependencyClosure: [],
      installedPlugins: [],
      diagnostics: [
        toMarketplaceInstallDiagnostic(error, `${options.pluginName}@${options.marketplace}`),
      ],
    };
  } finally {
    if (preparedContent) await disposePreparedPluginContent(preparedContent);
  }
  if (options.marketplace === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE) {
    // bundled marketplace Repeat the built-in plugins id The same name. if the same name CDN the plugins are reinstalled,
    // Remove the history suppression, otherwise Runtime It will still make the installations that have been installed wrong suppressed.
    for (const record of installed.installed) {
      await removeSuppressedBuiltinInFileConfig(configResult.sources.user.path, record.id);
    }
  }
  // Marketplace Only managed Host User inventory; Even if the old contract enters workspace scope,
  // Installation, that is, default activation must also be written User config, must not treat Marketplace Movement becomes Workspace override.
  // Only the effect on the user’s configuration has not yet been expressed id (Optional options such as reinstallation after interruption are not covered).
  const { enabledIds } =
    options.enableAfterInstall === false
      ? { enabledIds: [] as string[] }
      : await enablePluginsByDefaultInFileConfig(
          configResult.sources.user.path,
          installed.installed.map((record) => record.id),
        );
  const enabledIdSet = new Set(enabledIds);
  // already manifestly configured, according to its current activation; this new default activation is marked as true.
  const enabledById = (id: string): boolean =>
    enabledIdSet.has(id) || (configResult.config.plugins.enabledPlugins[id] ?? false);
  return {
    dependencyClosure: installed.closure,
    installedPlugins: installed.installed.map((record) =>
      toInstalledPluginData(record, enabledById(record.id)),
    ),
    diagnostics: installed.diagnostics.map(toPluginDiagnostic),
  };
}
