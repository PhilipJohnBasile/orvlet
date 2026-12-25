import { retainPluginContentReview, consumePluginContentReview } from "./plugin-content-reviews.js";
import type { OrvletPluginContentReview } from "@orvlet/shared";
import {
  removePluginEnabledFromFileConfig,
  removePluginFromFileConfig,
  removeSuppressedBuiltinInFileConfig,
  updatePluginOptionsInFileConfig,
} from "@orvlet/adapters/config";
import {
  describeMarketplacePlugin,
  ensureDefaultPluginMarketplaces,
  ensureMarketplaceManifestAvailable,
  prepareMarketplacePluginContent,
  disposePreparedPluginContent,
  loadMarketplaceManifestSync,
  parseMarketplaceSourceInput,
  validateLocalPluginPath,
  validateMarketplacePlugin,
  validateMarketplaceSource,
  type DescribeMarketplacePluginResult,
} from "@orvlet/adapters/plugins";
import type { PluginLoadOutcome } from "@orvlet/contracts";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { managedPluginBlockReason } from "@orvlet/shared/managed-requirements";
import { scanContentForReview } from "@orvlet/shared/node/plugin-content-review";
import { resolveOfficialPluginRoots } from "./app/bundled-plugins.js";
import {
  normalizePluginOptionKeys,
  normalizePluginOptions,
  resolvePluginConfigPath,
  resolvePluginContext,
  resolvePluginSelector,
} from "./plugins-context.js";
import { toPluginDiagnostic } from "./plugins-diagnostics.js";
import { resolveOrvletPlugins } from "./plugins-discovery.js";
import {
  type ConfigureOrvletPluginOptions,
  type DescribeOrvletPluginOptions,
  type ResetOrvletPluginConfigOptions,
  type ResolveOrvletPluginsOptions,
  type RestoreBuiltinPluginOptions,
  type ValidateOrvletPluginOptions,
  type ValidateOrvletPluginPathOptions,
} from "./plugins-types.js";

export async function validateOrvletPluginPath(
  options: ValidateOrvletPluginPathOptions,
): Promise<PluginLoadOutcome["diagnostics"]> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  return (
    await validateLocalPluginPath({
      path: options.path,
      signal: options.abortSignal,
      storageRoot: pluginStorageRoot,
    })
  ).map(toPluginDiagnostic);
}


export async function restoreBuiltinPluginCore(options: RestoreBuiltinPluginOptions): Promise<void> {
  const { configResult } = resolvePluginContext(options);
  await removeSuppressedBuiltinInFileConfig(configResult.sources.user.path, options.pluginId);
  // Read the latest on the disk config (patch After), make sure the repressive collection does not contain the newly recovered id;
  // cannot be reused patch It may have been entered before configResult.
  const fresh = resolvePluginContext({ ...options, configResult: undefined });
  // immediately again seed, Make the plugin available immediately, without having to wait for the next time resolve.
  resolveOfficialPluginRoots({
    storageRoot: fresh.pluginStorageRoot,
    suppressedBuiltins: new Set(fresh.configResult.config.plugins.suppressedBuiltins),
  });
}


export async function verifyPreparedBundledContent(
  pluginStorageRoot: string,
  prepared: Awaited<ReturnType<typeof prepareMarketplacePluginContent>>,
): Promise<void> {
  if (prepared.plugins.length === 0 || prepared.plugins.some((plugin) => !plugin.path || !plugin.scan.complete)) {
    throw new Error("Built-in plugin review is incomplete. Review again.");
  }
  for (const plugin of prepared.plugins) {
    const marker = plugin.id.lastIndexOf("@");
    if (marker <= 0 || marker === plugin.id.length - 1) throw new Error("Built-in plugin review target is invalid.");
    const marketplace = plugin.id.slice(marker + 1);
    const name = plugin.id.slice(0, marker);
    const entry = loadMarketplaceManifestSync(pluginStorageRoot, marketplace)?.plugins.find((candidate) => candidate.name === name);
    if (!entry || (entry.source !== "filesystem" && entry.source !== "sea") || !entry.cachePath) {
      throw new Error(`Bundled plugin source changed since review: ${plugin.id}`);
    }
    const [staged, current] = await Promise.all([
      scanContentForReview(plugin.path),
      scanContentForReview(entry.cachePath),
    ]);
    if (!staged.complete || !current.complete || staged.digest !== plugin.scan.digest || current.digest !== plugin.scan.digest) {
      throw new Error(`Bundled plugin bytes changed since review: ${plugin.id}. Review again.`);
    }
  }
}


export async function restoreBuiltinPlugin(options: RestoreBuiltinPluginOptions): Promise<OrvletPluginContentReview | undefined> {
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);
  const pluginId = options.pluginId;
  const marker = pluginId.lastIndexOf("@");
  if (marker <= 0 || marker === pluginId.length - 1) throw new Error("Invalid built-in plugin id.");
  const marketplace = pluginId.slice(marker + 1);
  const name = pluginId.slice(0, marker);
  if (marketplace !== ORVLET_OFFICIAL_PLUGIN_MARKETPLACE) throw new Error("Only official built-in plugins can be restored.");
  const blocked = managedPluginBlockReason(configResult.config.plugins.managed, pluginId);
  if (blocked) throw new Error(blocked);
  const reviewWorkspaceIdentity = options.reviewWorkspaceIdentity?.trim() || workingDirectory;
  const buildReviewContext = () => {
    resolveOfficialPluginRoots({ logger: options.logger, storageRoot: pluginStorageRoot });
    ensureDefaultPluginMarketplaces(pluginStorageRoot);
    const entry = loadMarketplaceManifestSync(pluginStorageRoot, marketplace)?.plugins.find((candidate) => candidate.name === name);
    if (!entry || (entry.source !== "filesystem" && entry.source !== "sea") || !entry.cachePath) {
      throw new Error(`Bundled plugin source is unavailable for review: ${pluginId}`);
    }
    const binding = JSON.stringify([pluginStorageRoot, reviewWorkspaceIdentity, "restore", pluginId, entry.source, entry.version, entry.cachePath]);
    return { binding, entry };
  };
  const preview = options.reviewContent === true || !options.contentReviewId;
  if (preview && options.contentReviewId) throw new Error("Preview and acceptance cannot be combined.");
  if (preview) {
    if (!configResult.config.plugins.suppressedBuiltins.includes(pluginId)) throw new Error(`Built-in plugin is not suppressed: ${pluginId}`);
    const { binding } = buildReviewContext();
    const prepared = await prepareMarketplacePluginContent({ marketplace, name, storageRoot: pluginStorageRoot });
    try {
      return await retainPluginContentReview(binding, prepared);
    } catch (error) {
      await disposePreparedPluginContent(prepared);
      throw error;
    }
  }

  const { binding, entry } = buildReviewContext();
  const prepared = await consumePluginContentReview(options.contentReviewId!, binding);
  try {
    const fresh = resolvePluginContext({ ...options, configResult: undefined });
    if (!fresh.configResult.config.plugins.suppressedBuiltins.includes(pluginId)) {
      throw new Error("Built-in plugin state changed since review. Review again.");
    }
    const currentEntry = loadMarketplaceManifestSync(pluginStorageRoot, marketplace)?.plugins.find((candidate) => candidate.name === name);
    if (!currentEntry || currentEntry.source !== entry.source || currentEntry.version !== entry.version || currentEntry.cachePath !== entry.cachePath) {
      throw new Error("Built-in plugin source changed since review. Review again.");
    }
    await verifyPreparedBundledContent(pluginStorageRoot, prepared);
    await restoreBuiltinPluginCore(options);
    return undefined;
  } finally {
    await disposePreparedPluginContent(prepared);
  }
}


export async function configureOrvletPlugin(options: ConfigureOrvletPluginOptions): Promise<void> {
  const normalizedOptions = normalizePluginOptions(options.options);
  const clearOptionKeys = normalizePluginOptionKeys(options.clearOptionKeys);
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);
  const outcome = resolveOrvletPlugins({
    ...options,
    configResult,
    pluginStorageRoot,
    workingDirectory,
  });
  const plugin = resolvePluginSelector(options.pluginId, outcome.plugins);
  if (options.dryRun === true) return;
  await updatePluginOptionsInFileConfig(
    resolvePluginConfigPath(options, configResult, workingDirectory),
    plugin.id,
    normalizedOptions,
    clearOptionKeys,
  );
}

/** Remove the designation scope of Plugin Install the key, to make Workspace scope Returning to User. */

export async function resetOrvletPluginConfig(
  options: ResetOrvletPluginConfigOptions,
): Promise<{ path: string; pluginId: string }> {
  const { configResult, workingDirectory } = resolvePluginContext(options);
  const path = resolvePluginConfigPath(options, configResult, workingDirectory);
  if (options.scope === "workspace") {
    // “Restore heritage only removed Workspace of enable override. options The independent configuration dimensions,
    // It is not possible to recover the user’s legacy Workspace options/secret together to delete.
    await removePluginEnabledFromFileConfig(path, options.pluginId);
  } else {
    await removePluginFromFileConfig(path, options.pluginId);
  }
  return { path, pluginId: options.pluginId };
}


export async function validateOrvletPlugin(
  options: ValidateOrvletPluginOptions,
): Promise<PluginLoadOutcome["diagnostics"]> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  ensureDefaultPluginMarketplaces(pluginStorageRoot);
  if (options.source) {
    try {
      const source = await parseMarketplaceSourceInput(options.source);
      return (
        await validateMarketplaceSource({
          source,
          storageRoot: pluginStorageRoot,
        })
      ).map(toPluginDiagnostic);
    } catch (error) {
      return [
        {
          code: "plugin_marketplace_invalid",
          message: error instanceof Error ? error.message : String(error),
          severity: "error",
        },
      ];
    }
  }
  if (options.marketplace && options.pluginName) {
    try {
      await ensureMarketplaceManifestAvailable({
        marketplace: options.marketplace,
        storageRoot: pluginStorageRoot,
      });
    } catch (error) {
      return [
        {
          code: "plugin_marketplace_invalid",
          message: error instanceof Error ? error.message : String(error),
          pluginId: `${options.pluginName}@${options.marketplace}`,
          severity: "error",
        },
      ];
    }
    return (
      await validateMarketplacePlugin({
        marketplace: options.marketplace,
        name: options.pluginName,
        storageRoot: pluginStorageRoot,
      })
    ).map(toPluginDiagnostic);
  }
  return [];
}

/** The plugin storage root Settings → Plugins and the CLI use for this working directory. */

export function resolveOrvletPluginStorageRoot(options: ResolveOrvletPluginsOptions = {}): string {
  return resolvePluginContext(options).pluginStorageRoot;
}


export async function describeOrvletPlugin(
  options: DescribeOrvletPluginOptions,
): Promise<DescribeMarketplacePluginResult> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  ensureDefaultPluginMarketplaces(pluginStorageRoot);
  return describeMarketplacePlugin({
    marketplace: options.marketplace,
    name: options.pluginName,
    storageRoot: pluginStorageRoot,
  });
}
