import {
  comparePluginUpdate,
  ensureDefaultPluginMarketplaces,
  discoverNodePluginsSync,
  listInstalledPluginRecords,
  loadKnownMarketplacesSync,
  matchPluginRelevance,
  scanWorkspaceSignals,
  loadMarketplaceManifestSync,
  parseEntryStoreListing,
  readPluginSourceIdentityPin,
  type PluginMarketplaceEntry,
} from "@orvlet/adapters/plugins";
import type { PluginLoadOutcome, PluginStoreListing } from "@orvlet/contracts";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { managedPluginBlockReason } from "@orvlet/shared/managed-requirements";
import { resolveOfficialPluginRoots } from "./app/bundled-plugins.js";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS, OFFICIAL_PLUGIN_DEFINITIONS } from "./app/official-plugin-definitions.js";
import type { LspPluginSource } from "@orvlet/adapters/lsp";
import {
  resolveEffectiveMarketplaceRecords,
  resolveMarketplaceDeclarationDiagnostics,
  resolvePluginContext,
} from "./plugins-context.js";
import {
  countVisibleMarketplacePlugins,
  toAvailablePluginData,
  toInstalledPluginData,
  toMarketplaceSummaryData,
} from "./plugins-projections.js";
import {
  type ListOrvletPluginsOptions,
  type OrvletAvailablePluginData,
  type OrvletMarketplaceSummaryData,
  type OrvletPluginsOverviewData,
  type ResolveOrvletPluginsOptions,
} from "./plugins-types.js";

export function resolveOrvletPlugins(options: ResolveOrvletPluginsOptions = {}): PluginLoadOutcome {
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);

  const outcome = discoverNodePluginsSync({
    config: configResult.config.plugins,
    env: options.env ?? process.env,
    // Spreads officialPluginRoots and withheldOfficialPluginRoots (a cache that failed verification).
    ...resolveOfficialPluginRoots({
      extraRoots: options.officialPluginRoots,
      // Cache conflicts changed from fatal to degraded; ordinary plugin entry points must also keep a diagnostic log.
      logger: options.logger,
      storageRoot: pluginStorageRoot,
      suppressedBuiltins: new Set(configResult.config.plugins.suppressedBuiltins),
    }),
    officialPluginsEnabledByDefault: DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
    storageRoot: pluginStorageRoot,
    workingDirectory,
  });
  return withoutBundledSkillRoots(outcome, configResult.config.skills.includeBundled);
}

/**
 * `skills.includeBundled: false` (specs/skill-run-settings.md, "System skills"): the skills of the
 * bundled official plugins are not discovered, so only user, project and other plugins' skills load.
 */
export function withoutBundledSkillRoots(
  outcome: PluginLoadOutcome,
  includeBundled: boolean | undefined,
): PluginLoadOutcome {
  if (includeBundled !== false) return outcome;
  const bundledIds = new Set(
    outcome.plugins.filter((plugin) => plugin.source === "official").map((plugin) => plugin.id),
  );
  return {
    ...outcome,
    skillRoots: outcome.skillRoots.filter((root) => !(root.pluginId && bundledIds.has(root.pluginId))),
  };
}

/**
 * Enabled plugins whose manifest may declare `lspServers` or ship `.lsp.json` (specs/lsp.md).
 * The LSP adapter reads and validates those declarations when a language server is first needed.
 */

export function resolvePluginLspServerSources(outcome: PluginLoadOutcome): LspPluginSource[] {
  return outcome.plugins
    .filter((plugin) => plugin.enabled)
    .map((plugin) => ({
      name: plugin.name,
      rootPath: plugin.rootPath,
      manifestPath: plugin.manifestPath,
      dataPath: plugin.dataPath,
    }));
}


export function getOrvletPluginsOverview(
  options: ResolveOrvletPluginsOptions = {},
): OrvletPluginsOverviewData {
  const { configResult, pluginStorageRoot, workingDirectory } = resolvePluginContext(options);
  ensureDefaultPluginMarketplaces(pluginStorageRoot);
  const outcome = resolveOrvletPlugins({
    ...options,
    configResult,
    pluginStorageRoot,
  });
  const known = loadKnownMarketplacesSync(pluginStorageRoot);
  const effectiveMarketplaces = resolveEffectiveMarketplaceRecords({
    configResult,
    known,
    workingDirectory,
  });
  const marketplaceDeclarationDiagnostics = resolveMarketplaceDeclarationDiagnostics({
    configResult,
    known,
    workingDirectory,
  });
  const installed = listInstalledPluginRecords(pluginStorageRoot);
  const installedIds = new Set(installed.map((record) => record.id));

  // Each marketplace manifest is read only once. orvlet-plugins-official is the catalog bundled with the application.
  const catalogs: Array<{
    summary: OrvletMarketplaceSummaryData;
    entries: PluginMarketplaceEntry[];
  }> = [];
  for (const { record, useCachedManifest } of effectiveMarketplaces) {
    // Marketplace sources come only from User/Host; only the target Host's already-passed manifest is refreshed/installed.
    // When the source is physically the same, read the Host cache; the same id from a different source must fail closed to avoid conflicts.
    // Prevent a different Host or old configuration from misusing the global marketplace.
    const manifest = useCachedManifest
      ? loadMarketplaceManifestSync(pluginStorageRoot, record.id)
      : null;
    catalogs.push({
      summary: toMarketplaceSummaryData(
        record,
        countVisibleMarketplacePlugins(record.id, manifest?.plugins),
      ),
      entries: manifest?.plugins ?? [],
    });
  }

  // The global marketplace catalog records the latest version pin for each plugin id for update testing.

  // Entries may specify only a version, only a sha, or both, so collect both version and sha.
  // Two axes; comparePluginUpdate decides which axis to compare against the installed record.
  const latestPinByPluginId = new Map<string, { version?: string; sha?: string }>();
  // Join catalog items and store information by id for installed plugins (details/icon/management view shared).
  const listingByPluginId = new Map<string, PluginStoreListing>();
  // Plugins that declare relevance signals are matched against this folder (specs/plugin-recommendations.md).
  let folderSignals: ReturnType<typeof scanWorkspaceSignals> | undefined;
  const availablePlugins = catalogs.flatMap((catalog) =>
    catalog.entries.map((entry) => {
      const suggested =
        entry.relevance && !installedIds.has(`${entry.name}@${catalog.summary.id}`)
          ? matchPluginRelevance(entry.relevance, (folderSignals ??= scanWorkspaceSignals(workingDirectory)))
          : [];
      const data = toAvailablePluginData(entry, catalog.summary.id, installedIds, suggested);
      latestPinByPluginId.set(data.id, {
        ...(entry.version ? { version: entry.version } : {}),
        ...(readPluginSourceIdentityPin(entry.source)
          ? { sha: readPluginSourceIdentityPin(entry.source) }
          : {}),
      });
      if (entry.listing) listingByPluginId.set(data.id, entry.listing);
      return data;
    }),
  );
  const loadedById = new Map(outcome.plugins.map((plugin) => [plugin.id, plugin]));

  // It is suppressed ( uninstall)The built-in (official) plugin can be restored with a key: from OFFICIAL_PLUGIN_DEFINITIONS
  // Choose it id falling suppressedBuiltins Within the collection, it is displayed available The form of admission UI The “Restauration” entrance is used.
  // Complete Catalog/cache still retained, restorable Only Runtime Depressive projection, store information is directly defined in listing seed.
  const suppressed = new Set(configResult.config.plugins.suppressedBuiltins);
  const restorableBuiltins: OrvletAvailablePluginData[] = OFFICIAL_PLUGIN_DEFINITIONS.filter(
    (def) => suppressed.has(`${def.name}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`),
  ).map((def) => {
    const listing = def.listing
      ? parseEntryStoreListing({ name: def.name, ...def.listing })
      : undefined;
    return {
      id: `${def.name}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`,
      name: def.name,
      marketplace: ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
      version: def.version,
      installed: false,
      ...(listing ? { listing } : {}),
    };
  });

  return {
    marketplaces: catalogs.map((catalog) => catalog.summary),
    availablePlugins,
    installedPlugins: installed.map((record) => {
      const managedBlockReason = managedPluginBlockReason(
        configResult.config.plugins.managed,
        record.id,
      );
      const enabled =
        managedBlockReason === undefined &&
        (configResult.config.plugins.enabledPlugins[record.id] ?? false);
      const data = {
        ...toInstalledPluginData(record, enabled, loadedById.get(record.id)),
        ...(managedBlockReason ? { managedBlockReason } : {}),
      };
      const pin = latestPinByPluginId.get(record.id);
      const installedSha = readPluginSourceIdentityPin(record.source);
      const updateStatus = comparePluginUpdate({
        installedVersion: data.version,
        installedSha,
        latestVersion: pin?.version,
        latestSha: pin?.sha,
      });
      // latestVersion Exhibition: Priority manifest of version; Otherwise the latest sha (Shortly 7 by JAN UI There are readable suggestions.
      const latestLabel = pin?.version ?? (pin?.sha ? pin.sha.slice(0, 7) : undefined);
      const listing = listingByPluginId.get(record.id);
      return {
        ...data,
        updateStatus,
        ...(latestLabel ? { latestVersion: latestLabel } : {}),
        ...(listing ? { listing } : {}),
      };
    }),
    restorableBuiltins,
    diagnostics: [
      ...outcome.diagnostics,
      ...marketplaceDeclarationDiagnostics,
      ...known.flatMap((record): PluginLoadOutcome["diagnostics"] =>
        record.lastRefreshFailure
          ? [
              {
                code: record.lastRefreshFailure.code,
                message: record.lastRefreshFailure.message,
                pluginId: record.id,
                severity: "error",
              },
            ]
          : [],
      ),
    ],
  };
}


export function listOrvletPlugins(options: ListOrvletPluginsOptions = {}): PluginLoadOutcome {
  const outcome = resolveOrvletPlugins(options);
  const { pluginStorageRoot } = resolvePluginContext(options);
  return {
    ...outcome,
    // The user’s name must be seen from marketplace listing Analysis: Here is the full id Transmitted to CLI,
    // Do not mix the data adapter when operating PluginMetadata, Not naked name to guess.
    pluginListingsById: loadPluginListingsById(pluginStorageRoot),
  };
}


export function loadPluginListingsById(storageRoot: string): Record<string, PluginStoreListing> {
  const listings = new Map<string, PluginStoreListing>();

  // no marketplace when taking the snapshot, bundled official definition It is still built-in plugins listing The safety return.
  for (const definition of OFFICIAL_PLUGIN_DEFINITIONS) {
    if (!definition.listing) continue;
    const listing = parseEntryStoreListing({ name: definition.name, ...definition.listing });
    if (listing) {
      listings.set(`${definition.name}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`, listing);
    }
  }

  // The catalogue is complete `${name}@${marketplace}` Connected; the same name plugins do not cover each other.
  for (const marketplace of loadKnownMarketplacesSync(storageRoot)) {
    const manifest = loadMarketplaceManifestSync(storageRoot, marketplace.id);
    for (const entry of manifest?.plugins ?? []) {
      if (entry.listing) listings.set(`${entry.name}@${marketplace.id}`, entry.listing);
    }
  }

  return Object.fromEntries(listings);
}
