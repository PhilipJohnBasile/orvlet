import { pluginReviewDigest, scanPluginContent } from "./content-scan.js";
import { stagePluginContent, type PreparedPluginContent } from "./content-review-stage.js";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appendPluginSourceCleanupError, cleanupPluginSourceBestEffort } from "./helpers.js";
import { isZipPluginUrlSource } from "./zip-source.js";
import { activateDirectoryAtomically, type AtomicDirectoryActivation } from "./atomic-directory.js";
import type { PluginMarketplaceEntry, InstalledPluginRecord, InstalledPluginsState, MarketplaceInstallResult, PluginValidationDiagnostic, CachedMarketplacePluginResult } from "./marketplace-types.js";
import { INSTALLED_PLUGINS_FILE } from "./marketplace-policy.js";
import { throwIfPluginOperationAborted, getPluginCacheDir, getPluginDataDir, parsePluginId } from "./marketplace-values.js";
import { ensureMarketplaceEntryManifest, assertZipPluginInstallRoot, resolveInstalledPluginVersion } from "./marketplace-manifest.js";
import { loadKnownMarketplacesSync, loadMarketplaceManifestSync, loadInstalledPluginsSync, saveInstalledPlugins } from "./marketplace-records.js";
import { resolveDependencyClosure } from "./marketplace-dependencies.js";
import { ensureMarketplaceManifestAvailable } from "./marketplace-operations.js";
import { resolvePluginSourceRoot } from "./marketplace-sources.js";

export async function prepareMarketplacePluginContent(input: {
  marketplace: string; name: string; storageRoot: string; signal?: AbortSignal;
}): Promise<PreparedPluginContent> {
  await ensureMarketplaceManifestAvailable(input);
  const manifest = loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  const ids = resolveDependencyClosure({ ...input, allowCrossMarketplaces: new Set(manifest?.allowCrossMarketplaceDependenciesOn ?? []) });
  const metadata = ids.map((id) => { const { marketplace, name } = parsePluginId(id); return { source: loadKnownMarketplacesSync(input.storageRoot).find((record) => record.id === marketplace)?.source, entry: loadMarketplaceManifestSync(input.storageRoot, marketplace)?.plugins.find((entry) => entry.name === name) }; });
  return stagePluginContent({ ids, stateDigest: pluginReviewDigest(loadInstalledPluginsSync(input.storageRoot)), metadataDigest: pluginReviewDigest(metadata),
    resolveSource: async (id) => {
      const { marketplace, name } = parsePluginId(id);
      const entry = loadMarketplaceManifestSync(input.storageRoot, marketplace)?.plugins.find((item) => item.name === name);
      if (!entry) throw new Error("Plugin metadata disappeared during review.");
      return resolvePluginSourceRoot({ entry, marketplace, storageRoot: input.storageRoot, signal: input.signal });
    },
  });
}

export async function installMarketplacePlugin(input: {
  marketplace: string;
  name: string;
  signal?: AbortSignal;
  storageRoot: string;
  scope?: "user" | "workspace";
  allowCrossMarketplaces?: ReadonlySet<string>;
  preparedContent?: PreparedPluginContent;
}): Promise<MarketplaceInstallResult> {
  if (!input.preparedContent) await ensureMarketplaceManifestAvailable({
    marketplace: input.marketplace,
    signal: input.signal,
    storageRoot: input.storageRoot,
  });
  throwIfPluginOperationAborted(input.signal);
  const rootManifest = loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  const closure = resolveDependencyClosure({
    allowCrossMarketplaces:
      input.allowCrossMarketplaces ??
      new Set(rootManifest?.allowCrossMarketplaceDependenciesOn ?? []),
    marketplace: input.marketplace,
    name: input.name,
    storageRoot: input.storageRoot,
  });
  const state = loadInstalledPluginsSync(input.storageRoot);
  const priorIds = new Set(state.plugins.map((plugin) => plugin.id));
  if (input.preparedContent) {
    if (input.preparedContent.plugins.some((plugin) => !plugin.scan.complete || !plugin.path)) throw new Error("Incomplete plugin content review cannot be installed.");
    const metadata = closure.map((id) => { const { marketplace, name } = parsePluginId(id); return { source: loadKnownMarketplacesSync(input.storageRoot).find((record) => record.id === marketplace)?.source, entry: loadMarketplaceManifestSync(input.storageRoot, marketplace)?.plugins.find((entry) => entry.name === name) }; });
    if (input.preparedContent.stateDigest !== pluginReviewDigest(state) || input.preparedContent.metadataDigest !== pluginReviewDigest(metadata) || JSON.stringify(closure) !== JSON.stringify(input.preparedContent.plugins.map((plugin) => plugin.id))) {
      throw new Error("Plugin state or source metadata changed. Review again before installing.");
    }
  }
  const installed: InstalledPluginRecord[] = [];
  const activations: AtomicDirectoryActivation[] = [];
  const activationsByRecord: (AtomicDirectoryActivation | undefined)[] = [];
  try {
    for (const pluginId of closure) {
      const { marketplace, name } = parsePluginId(pluginId);
      const manifest = loadMarketplaceManifestSync(input.storageRoot, marketplace);
      if (!manifest) throw new Error(`Marketplace not found: ${marketplace}`);
      const entry = manifest.plugins.find((plugin) => plugin.name === name);
      if (!entry) throw new Error(`Plugin not found: ${pluginId}`);
      const cached = await cacheMarketplacePlugin({
        entry,
        reviewed: input.preparedContent?.plugins.find((plugin) => plugin.id === pluginId),
        marketplace,
        signal: input.signal,
        scope: input.scope ?? "user",
        state,
        storageRoot: input.storageRoot,
      });
      installed.push(cached.record);
      activationsByRecord.push(cached.activation);
      if (cached.activation) activations.push(cached.activation);
    }
    throwIfPluginOperationAborted(input.signal);
    // specs/plugin-sources.md, "Plugin dependencies": the plugin the user asked for is explicit;
    // a dependency that was not installed before is marked so it can be pruned later.
    for (const pluginId of closure) {
      const record = state.plugins.find((candidate) => candidate.id === pluginId);
      if (!record) continue;
      const wasInstalled = priorIds.has(pluginId);
      if (pluginId === `${input.name}@${input.marketplace}`) delete record.autoInstalled;
      else if (!wasInstalled) record.autoInstalled = true;
    }
    await saveInstalledPlugins(input.storageRoot, state);
  } catch (error) {
    let rollbackError: unknown;
    for (const activation of activations.reverse()) {
      try {
        await activation.rollback();
      } catch (currentRollbackError) {
        rollbackError ??= currentRollbackError;
      }
    }
    throw appendPluginSourceCleanupError(error, rollbackError);
  }
  for (const activation of activations) await activation.finalize();
  const diagnostics = installed.flatMap((record, index) =>
    droppedSymlinkDiagnostics(record.id, activationsByRecord[index]),
  );
  return { closure, diagnostics, installed };
}

/** Links that point outside a plugin or dangle are not copied into its cache (specs/plugin-sources.md). */
export function droppedSymlinkDiagnostics(
  pluginId: string,
  activation: AtomicDirectoryActivation | undefined,
): PluginValidationDiagnostic[] {
  return (activation?.droppedSymlinks ?? []).map((link) => ({
    code: "plugin_component_path_invalid",
    message:
      link.reason === "outside"
        ? `Plugin path escapes its marketplace: ${link.path} (symbolic link not copied)`
        : `Symbolic link target is missing and was not copied: ${link.path}`,
    path: link.path,
    pluginId,
    severity: "warning",
  }));
}

export async function uninstallMarketplacePlugin(input: {
  pluginId: string;
  storageRoot: string;
  removeCache?: boolean;
  /** `orvlet plugins uninstall --keep-data`: Remove the cache but keep it data/<plugin-id> User data directory. */
  keepData?: boolean;
}): Promise<InstalledPluginRecord | null> {
  const state = loadInstalledPluginsSync(input.storageRoot);
  const index = state.plugins.findIndex((record) => record.id === input.pluginId);
  if (index < 0) return null;
  const [removed] = state.plugins.splice(index, 1);
  await saveInstalledPlugins(input.storageRoot, state);
  if (removed && input.removeCache === true) {
    await rm(removed.installPath, { force: true, recursive: true });
    // Complete removal: data/<plugin-id> contains persistent per-plugin data (including materialized generated-commands).
    // Deleting cached installation data ensures clean reinstallation.

    if (input.keepData !== true) {
      await rm(getPluginDataDir(input.storageRoot, removed.id), { force: true, recursive: true });
    }
  }
  return removed ?? null;
}

export async function cacheMarketplacePlugin(input: {
  entry: PluginMarketplaceEntry;
  reviewed?: PreparedPluginContent["plugins"][number];
  marketplace: string;
  signal?: AbortSignal;
  scope: "user" | "workspace";
  state: InstalledPluginsState;
  storageRoot: string;
}): Promise<CachedMarketplacePluginResult> {
  throwIfPluginOperationAborted(input.signal);
  const sourceRoot = input.reviewed ? { path: input.reviewed.path, cleanup: undefined } : await resolvePluginSourceRoot({
    entry: input.entry,
    marketplace: input.marketplace,
    signal: input.signal,
    storageRoot: input.storageRoot,
  });
  let version: string;
  let target: string;
  let activation: AtomicDirectoryActivation | undefined;
  try {
    // the top ZIP Unclear path when resolver will return to extract root,
    // The original installation process is not deleted cache The previous exam manifest, will still write installed record And default activated, finally runtime
    // cannot discover. ZIP The source must first confirm that the root directory can form a legal plugin; strict:false Continue to reuse synthetic manifest.
    if (isZipPluginUrlSource(input.entry.source)) {
      assertZipPluginInstallRoot(sourceRoot.path, input.entry, input.marketplace);
    }
    // Cache directory version section with the installation record version cannot be taken marketplace The purpose
    // version The field: git/url The source plugins are usually not included version, It will only take down
    // "0.0.0", causes Root path falling .../<name>/0.0.0; while UI It is the display of the plugins plugin.json in
    // The real version, both split. therefore in clone/After copying the source root directory, the same rules are logged true according to the carrier
    // The version ( detailed resolveInstalledPluginVersion), Keep the cache route and the installation record, UI The version is consistent.
    version = resolveInstalledPluginVersion(sourceRoot.path, input.entry);
    target = getPluginCacheDir(input.storageRoot, input.marketplace, input.entry.name, version);
    // Inbounded filesystem/sea Additional cachePath cache directory itself, the source root directory may be with target the same;
    // There is no need (or no need) to be first rm Copy yourself again, otherwise the source will be deleted.
    if (resolve(sourceRoot.path) !== resolve(target)) {
      throwIfPluginOperationAborted(input.signal);
      activation = await activateDirectoryAtomically({
        authorityPath: join(input.storageRoot, INSTALLED_PLUGINS_FILE),
        prepare: async (stagedPath) => {
          if (input.reviewed) {
            const actual = await scanPluginContent(stagedPath);
            if (!actual.complete || !input.reviewed.scan.complete || actual.digest !== input.reviewed.scan.digest) throw new Error("Reviewed plugin bytes changed. Review again before installing.");
          }
          await ensureMarketplaceEntryManifest({ entry: input.entry, target: stagedPath });
        },
        signal: input.signal,
        sourcePath: sourceRoot.path,
        targetPath: target,
      });
    }
    if (resolve(sourceRoot.path) === resolve(target)) {
      await ensureMarketplaceEntryManifest({ entry: input.entry, target });
    }
  } finally {
    // cache After successfully copied, the temporary directory cleanup Failure cannot be stopped installed record to fall.
    await cleanupPluginSourceBestEffort(sourceRoot.cleanup);
  }

  const now = new Date().toISOString();
  const record: InstalledPluginRecord = {
    id: `${input.entry.name}@${input.marketplace}`,
    name: input.entry.name,
    marketplace: input.marketplace,
    version,
    installPath: target,
    installedAt: now,
    updatedAt: now,
    scope: input.scope,
    ...(input.entry.dependencies ? { dependencies: input.entry.dependencies } : {}),
    ...(input.entry.source !== undefined ? { source: input.entry.source } : {}),
    ...(activation ? { cacheTransactionId: activation.transactionId } : {}),
  };
  const existingIndex = input.state.plugins.findIndex((plugin) => plugin.id === record.id);
  if (existingIndex >= 0) {
    const { cacheTransactionId: _previousCacheTransactionId, ...previousRecord } =
      input.state.plugins[existingIndex] ?? record;
    input.state.plugins[existingIndex] = {
      ...previousRecord,
      ...record,
      installedAt: previousRecord.installedAt ?? record.installedAt,
    };
  } else {
    input.state.plugins.push(record);
  }
  return { ...(activation ? { activation } : {}), record };
}
