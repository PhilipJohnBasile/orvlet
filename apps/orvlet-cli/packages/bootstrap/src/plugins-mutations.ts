import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  addSuppressedBuiltinInFileConfig,
  createConfig,
  removePluginDirFromFileConfig,
  removePluginFromFileConfig,
  removeSuppressedBuiltinInFileConfig,
  updatePluginEnabledInFileConfig,
} from "@orvlet/adapters/config";
import {
  describeDisableRefusal,
  getPluginDataDir,
  listInstalledPluginRecords,
  pruneOrphanedPluginDependencies,
  uninstallMarketplacePlugin,
} from "@orvlet/adapters/plugins";
import { withPluginStorageLock } from "./lib/plugin-storage-lock.js";
import {
  resolvePluginConfigPath,
  resolvePluginContext,
  resolvePluginIdForMutation,
  resolvePluginSelector,
} from "./plugins-context.js";
import { resolveOrvletPlugins } from "./plugins-discovery.js";
import { installOrvletMarketplacePlugin } from "./plugins-install.js";
import { updateOrvletPluginMarketplace } from "./plugins-marketplace-operations.js";
import { toInstalledPluginData } from "./plugins-projections.js";
import {
  type OrvletInstalledPluginData,
  type OrvletPluginUpdateData,
  type ResolveOrvletPluginsOptions,
  type SetOrvletPluginEnabledOptions,
  type SetOrvletPluginEnabledResult,
  type UninstallOrvletMarketplacePluginOptions,
  type UpdateOrvletMarketplacePluginOptions,
} from "./plugins-types.js";

export async function setOrvletPluginEnabled(
  options: SetOrvletPluginEnabledOptions,
): Promise<SetOrvletPluginEnabledResult> {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const configResult =
    options.configResult ??
    createConfig({
      env: options.env,
      projectConfigPath: options.projectConfigPath,
      workingDirectory,
      skipUserConfig: options.skipUserConfig,
      userConfigPath: options.userConfigPath,
    });
  const outcome = resolveOrvletPlugins({
    ...options,
    configResult,
    workingDirectory,
  });
  const plugin = resolvePluginSelector(options.plugin, outcome.plugins);
  // specs/managed-policy.md, "Plugins": turning a blocked plugin on is refused and nothing is
  // written; turning it off is always allowed.
  if (options.enabled && plugin.managedBlockReason) {
    throw new Error(`${plugin.id}: ${plugin.managedBlockReason}`);
  }
  // specs/plugin-sources.md, "Plugin dependencies": a plugin an enabled plugin needs stays on.
  if (!options.enabled) {
    const { pluginStorageRoot } = resolvePluginContext({ ...options, configResult, workingDirectory });
    const enabledIds = new Set(outcome.plugins.filter((candidate) => candidate.enabled).map((candidate) => candidate.id));
    const refusal = describeDisableRefusal({
      pluginId: plugin.id,
      records: listInstalledPluginRecords(pluginStorageRoot),
      isEnabled: (id) => enabledIds.has(id),
    });
    if (refusal) throw new Error(refusal);
  }
  const patch = await updatePluginEnabledInFileConfig(
    resolvePluginConfigPath(options, configResult, workingDirectory),
    plugin.id,
    options.enabled,
  );

  return {
    enabled: patch.enabled,
    path: patch.path,
    plugin: {
      ...plugin,
      enabled: patch.enabled,
    },
  };
}


/**
 * Removes auto-installed plugin dependencies that no installed plugin needs any more
 * (`orvlet plugins prune`); `dryRun` only lists them. Plugin data is kept.
 */
export async function pruneOrvletPluginDependencies(
  options: ResolveOrvletPluginsOptions & { dryRun?: boolean },
): Promise<{ pruned: string[] }> {
  const { configResult, pluginStorageRoot } = resolvePluginContext(options);
  return withPluginStorageLock(pluginStorageRoot, async () => {
    const result = await pruneOrphanedPluginDependencies({
      storageRoot: pluginStorageRoot,
      ...(options.dryRun ? { dryRun: true } : {}),
    });
    if (!options.dryRun) {
      for (const id of result.pruned) await removePluginFromFileConfig(configResult.sources.user.path, id);
    }
    return result;
  });
}

export async function uninstallOrvletMarketplacePlugin(
  options: UninstallOrvletMarketplacePluginOptions,
): Promise<OrvletInstalledPluginData | null> {
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);
  return withPluginStorageLock(pluginStorageRoot, async () => {
    const pluginId = resolvePluginIdForMutation(options);

    // bundled CDN marketplace Sharing with built-in plugins orvlet-plugins-official id Space, and its cache
    // Also located official cache Down, first to see runtime source="official", They will have already
    // installed_plugins.json recorded CDN Plugin erroneously defined as a built-in plugin, just write suppression Not to delete the record,
    // causes UI to keep forever installed, Unable to reload. Persistence installation record is marketplace Proof of authority of property,
    // The source classification must be given priority over the running time classification; and possible errors must be cleared suppression, Let the state heal.
    const installedRecord = listInstalledPluginRecords(pluginStorageRoot).find(
      (record) => record.id === pluginId,
    );
    if (installedRecord) {
      const removed = await uninstallMarketplacePlugin({
        pluginId,
        // Remove the word meaning is completely removed: unless the caller is expressly transmitted removeCache=false, Otherwise, the cache and data Remove the directory together.
        removeCache: options.removeCache ?? true,
        keepData: options.keepData,
        storageRoot: pluginStorageRoot,
      });
      if (!removed) return null;
      await removePluginFromFileConfig(configResult.sources.user.path, removed.id);
      await removeSuppressedBuiltinInFileConfig(configResult.sources.user.path, removed.id);
      return toInstalledPluginData(removed, false);
    }

    // Inbound (official) plugins are not available installed_plugins.json I can’t go marketplace Remove the route.
    // Remove only changes Runtime Disconnecting and cleaning user data/config; Catalog and unchanged cache must be retained,
    // This details page can still be offline to read the components, and recovery action does not depend on re-download or re-building the directory.
    const outcome = resolveOrvletPlugins({
      ...options,
      configResult,
      pluginStorageRoot,
      workingDirectory,
    });
    const builtin = outcome.plugins.find(
      (plugin) => plugin.id === pluginId && plugin.source === "official",
    );
    if (builtin) {
      await addSuppressedBuiltinInFileConfig(configResult.sources.user.path, pluginId);
      // Clean it first user config in enabledPlugins[id] and options[id], Remove the directory again: deterring the label is already
      // The only source of truth (written with atoms) temp+rename), Even if the following deletion is deleted, the next time resolve They will also jump and remove
      // Cache; take it config Cleaning placed before deletion guarantees “rehabilitation starts from clean state” even if the deletion is not in the middle.
      await removePluginFromFileConfig(configResult.sources.user.path, pluginId);
      // Not removed official cache: It and Marketplace Catalog The same details/Restores the needed read-only asset.
      if (options.keepData !== true) {
        await rm(getPluginDataDir(pluginStorageRoot, pluginId), { force: true, recursive: true });
      }
      const now = new Date().toISOString();
      return toInstalledPluginData(
        {
          id: builtin.id,
          name: builtin.name,
          marketplace: builtin.marketplace,
          version: builtin.version ?? "",
          installPath: builtin.rootPath,
          installedAt: now,
          updatedAt: now,
          scope: "user",
        },
        false,
      );
    }

    // Inline plugins (a shared `.orvletplugin`, a synced plugin or a local folder) live under
    // `~/.orvlet/plugins` and are listed in `plugins.dirs`, not in installed_plugins.json.
    // Uninstall removes the directory, its config entry and its data, so the UI's Remove is complete.
    const inline = outcome.plugins.find(
      (plugin) => plugin.id === pluginId && plugin.marketplace === "inline",
    );
    if (inline) {
      const inlineRoot = resolve(inline.rootPath);
      await rm(inlineRoot, { recursive: true, force: true });
      await removePluginDirFromFileConfig(configResult.sources.user.path, inlineRoot);
      await removePluginFromFileConfig(configResult.sources.user.path, pluginId);
      if (options.keepData !== true) {
        await rm(getPluginDataDir(pluginStorageRoot, pluginId), { force: true, recursive: true });
      }
      const now = new Date().toISOString();
      return toInstalledPluginData(
        {
          id: inline.id,
          name: inline.name,
          marketplace: inline.marketplace,
          version: inline.version ?? "",
          installPath: inlineRoot,
          installedAt: now,
          updatedAt: now,
          scope: "user",
        },
        false,
      );
    }

    return null;
  });
}

/**
 * `orvlet plugins update <plugin>`: Updates to which they belong marketplace The directory is reinstalled in the same direction.
 * cacheMarketplacePlugin Cover and retain the existing installation records installedAt; Activation will only give
 * No clear statement in the user configuration id It adds the default value, so updates will not change the user’s switch options that have already been made.
 */

export async function updateOrvletMarketplacePlugin(
  options: UpdateOrvletMarketplacePluginOptions,
): Promise<OrvletPluginUpdateData> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  const record = listInstalledPluginRecords(pluginStorageRoot).find(
    (installed) => installed.id === options.pluginId,
  );
  if (!record) throw new Error(`Plugin not installed: ${options.pluginId}`);
  if (!options.contentReviewId) {
    const refreshed = await updateOrvletPluginMarketplace({
      ...options,
      marketplace: record.marketplace,
    });
    const refreshErrors = refreshed.diagnostics.filter((item) => item.severity === "error");
    if (refreshErrors.length > 0) {
      return {
        dependencyClosure: [],
        installedPlugins: [],
        diagnostics: refreshErrors,
        previousVersion: record.version,
      };
    }
  }
  const installed = await installOrvletMarketplacePlugin({
    ...options,
    marketplace: record.marketplace,
    pluginName: record.name,
    scope: record.scope,
    reviewAction: "update",
  });
  return { ...installed, previousVersion: record.version };
}

/** `orvlet plugins validate <path>`: Read only the local plug-in directory or marketplace The catalogue. */
