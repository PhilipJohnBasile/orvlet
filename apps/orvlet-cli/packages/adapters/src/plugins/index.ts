import { join, resolve } from "node:path";
import { managedPluginBlockReason } from "@orvlet/shared/managed-requirements";
import type { CustomCommandRoot, PluginDiagnostic, PluginDiscoverRequest, PluginLoadOutcome, PluginMetadata, PluginOperationOptions, PluginPort, SkillRoot } from "@orvlet/contracts";
import { ORVLET_INLINE_PLUGIN_MARKETPLACE, ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { sanitizePluginId, throwIfAborted } from "./helpers.js";
import { loadPluginMcpServerDefinitions } from "./mcp.js";
import { listInstalledPluginRecords, resolveInstalledPluginRoot } from "./marketplace.js";
import type { PluginAbortOptions, PluginCandidate } from "./types.js";
import { FIRST_PLUGIN_PRIORITY, PRIORITY_STEP } from "./plugin-policy.js";
import { createPluginMetadata, scanOfficialCache, loadPlugin, emptyOutcome, emptyComponents, resolveEnabled } from "./plugin-loader.js";
import { resolveEnabledComponents, canRunPluginHooks, warnUnsupportedComponents } from "./plugin-component-roots.js";
import { inspectPluginHooks, mergeHookEvents } from "./plugin-hooks.js";

export {
  createInstalledPluginEvaluationSnapshot,
  type InstalledPluginEvaluationSnapshot,
  type InstalledPluginEvaluationCondition,
  addMarketplace,
  describeMarketplacePlugin,
  ensureDefaultPluginMarketplaces,
  restoreDefaultPluginMarketplaces,
  loadDefaultMarketplacesStateSync,
  describeDisableRefusal,
  matchPluginRelevance,
  parsePluginRelevance,
  scanWorkspaceSignals,
  findInstalledPluginDependents,
  findOrphanedAutoInstalledPlugins,
  pruneOrphanedPluginDependencies,
  ensureMarketplaceManifestAvailable,
  getPluginDataDir,
  installMarketplacePlugin,
  prepareMarketplacePluginContent,
  listInstalledPluginRecords,
  loadKnownMarketplacesSync,
  loadMarketplaceManifestSync,
  normalizeAuthorValue,
  parseEntryStoreListing,
  parseMarketplaceSourceInput,
  readPluginSourceIdentityPin,
  readPluginSourceSha,
  removeMarketplace,
  uninstallMarketplacePlugin,
  updateMarketplace,
  validateMarketplacePlugin,
  validateLocalPluginPath,
  validateMarketplaceSource,
  type DescribeMarketplacePluginResult,
  type InstalledPluginRecord,
  type KnownMarketplaceRecord,
  type MarketplaceSource,
  type PluginComponentGroup,
  type PluginComponentItem,
  type PluginComponentKind,
  type PluginManifestDisplayMetadata,
  type PluginMarketplaceEntry,
  type PluginMarketplaceManifest,
} from "./marketplace.js";

export {
  writeBundledOfficialMarketplacePartitionSync,
} from "./official-marketplace.js";

export { getPluginSourceDiagnosticCode } from "./source-errors.js";

export { describePluginEntrySource } from "./marketplace.js";

export {
  comparePluginUpdate,
  comparePluginVersions,
  type PluginUpdateStatus,
} from "./version-compare.js";

export { previewMarketplacePlugin, type MarketplacePluginPreview } from "./plugin-preview.js";

export interface NodePluginAdapterOptions {
  storageRoot: string;
}

export class NodePluginAdapter implements PluginPort {
  constructor(private readonly options: NodePluginAdapterOptions) {}

  async discoverPlugins(
    request: PluginDiscoverRequest,
    options?: PluginOperationOptions,
  ): Promise<PluginLoadOutcome> {
    return this.discoverPluginsSync(request, options);
  }

  discoverPluginsSync(
    request: PluginDiscoverRequest,
    options?: PluginAbortOptions,
  ): PluginLoadOutcome {
    if (!request.config.enabled) return emptyOutcome();

    const diagnostics: PluginDiagnostic[] = [];
    const dataRoot = join(request.storageRoot || this.options.storageRoot, "data");
    const candidates = this.resolveCandidates(request, diagnostics, options);
    const commandRoots: CustomCommandRoot[] = [];
    const hooks: PluginLoadOutcome["hooks"] = {};
    const mcpServers: PluginLoadOutcome["mcpServers"] = {};
    const plugins: PluginMetadata[] = [];
    const seen = new Set<string>();
    const skillRoots: SkillRoot[] = [];
    let priority = FIRST_PLUGIN_PRIORITY;

    for (const candidate of candidates) {
      throwIfAborted(options);
      const loaded = loadPlugin(candidate, diagnostics);
      if (!loaded) continue;
      // The built-in (official) plugin is “destroyed” only after user config Writing suppressedBuiltins It is found here
      // Authority of the plugin id (manifest name @ marketplace) filter, not depending on whether the cache file has been physically deleted —
      // So even if an app upgrade keeps an old cache directory, or the session facade keeps an outdated configuration, the built-in plugins are removed
      // It will not be re-detected; this only applies to official sources, inline/cache (market install) is not affected.
      if (loaded.source === "official" && request.config.suppressedBuiltins.includes(loaded.id)) {
        continue;
      }
      if (seen.has(loaded.id)) {
        diagnostics.push({
          code: "plugin_duplicate_id",
          message: `Duplicate plugin ignored: ${loaded.id}`,
          path: loaded.rootPath,
          pluginId: loaded.id,
          severity: "warning",
        });
        continue;
      }
      seen.add(loaded.id);
      warnUnsupportedComponents(loaded, diagnostics);

      // candidate.defaultEnabled in candidate Not accessible during construction plugin id,
      // Here again overlap bootstrap provided "to open" List of (by `<name>@<marketplace>` matched).
      const candidateDefaultEnabled =
        candidate.defaultEnabled ||
        (request.officialPluginsEnabledByDefault?.has(loaded.id) ?? false);
      // specs/managed-policy.md, "Plugins": a revoked or unapproved plugin stays off whatever the
      // user's configuration says; its hooks, skills, commands and MCP servers are never loaded.
      const managedBlockReason = managedPluginBlockReason(request.config.managed, loaded.id);
      const enabled =
        managedBlockReason === undefined &&
        resolveEnabled(request.config, loaded.id, candidateDefaultEnabled);
      const dataPath = join(dataRoot, sanitizePluginId(loaded.id));
      // It is only analyzed after activation component.mcpServers produced mcpServerNames,
      // Unactivated plugins MCP would become completely invisible in the management page. First read the declared name for UI Read-only shows,
      // actual runtime The injection is only used enabled The branch is analyzed component.mcpServers.
      const mcpServerDefinitions = loadPluginMcpServerDefinitions({ diagnostics, loaded });
      const hooksRunnable = canRunPluginHooks(loaded);
      const hookInspection = inspectPluginHooks({
        dataPath,
        diagnostics,
        loaded,
        runnable: hooksRunnable,
      });
      const component = enabled
        ? resolveEnabledComponents({
            dataPath,
            diagnostics,
            env: request.env ?? {},
            hookEvents: hooksRunnable ? hookInspection.events : {},
            hookDetails: hookInspection.details,
            loaded,
            mcpServerDefinitions,
            options: request.config.options[loaded.id] ?? {},
            priority,
            workingDirectory: request.workingDirectory,
          })
        : emptyComponents(hookInspection.details);
      priority += PRIORITY_STEP;

      Object.assign(mcpServers, component.mcpServers);
      mergeHookEvents(hooks, component.hooks);
      skillRoots.push(...component.skillRoots);
      commandRoots.push(...component.commandRoots);
      plugins.push(
        createPluginMetadata(
          loaded,
          component,
          dataPath,
          enabled,
          Object.keys(mcpServerDefinitions),
          request.config.options[loaded.id] ?? {},
          managedBlockReason,
        ),
      );
    }

    return {
      commandRoots,
      diagnostics,
      hooks,
      mcpServers,
      plugins,
      skillRoots,
    };
  }

  private resolveCandidates(
    request: Pick<
      PluginDiscoverRequest,
      "config" | "officialPluginRoots" | "storageRoot" | "withheldOfficialPluginRoots"
    >,
    diagnostics: PluginDiagnostic[],
    options?: PluginAbortOptions,
  ): PluginCandidate[] {
    const candidates: PluginCandidate[] = [];
    // Bootstrap withholds an official cache root it could not verify against the bundled seed; the
    // bundled marketplace still lists it, so it is filtered here rather than by rewriting shared state.
    // Every candidate source is filtered (configured directories, official roots, the marketplace
    // partition and installed records), since each can name the same directory.
    const withheld = new Set(
      (request.withheldOfficialPluginRoots ?? []).map((rootPath) => resolve(rootPath)),
    );
    for (const rootPath of request.config.dirs) {
      if (withheld.has(resolve(rootPath))) continue;
      candidates.push({
        defaultEnabled: true,
        marketplace: ORVLET_INLINE_PLUGIN_MARKETPLACE,
        rootPath: resolve(rootPath),
        source: "inline",
      });
    }
    for (const rootPath of request.officialPluginRoots ?? []) {
      if (withheld.has(resolve(rootPath))) continue;
      candidates.push({
        defaultEnabled: false,
        marketplace: ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
        rootPath: resolve(rootPath),
        source: "official",
      });
    }
    candidates.push(
      ...scanOfficialCache(request.storageRoot, diagnostics, options)
        .filter((rootPath) => !withheld.has(resolve(rootPath)))
        .map((rootPath) => ({
          defaultEnabled: false,
          marketplace: ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
          rootPath,
          source: "official" as const,
        })),
    );
    for (const installed of listInstalledPluginRecords(request.storageRoot)) {
      const rootPath = resolveInstalledPluginRoot(request.storageRoot, installed);
      // An installed record of the official marketplace resolves to the same cache directory as the
      // bundled plugin (cache/<marketplace>/<name>/<version>), so a withheld root is skipped here too;
      // otherwise the record would load it under the official plugin id.
      if (withheld.has(resolve(rootPath))) continue;
      candidates.push({
        defaultEnabled: false,
        marketplace: installed.marketplace,
        rootPath,
        source: "cache",
      });
    }
    return candidates;
  }
}

export function createNodePluginAdapter(options: NodePluginAdapterOptions): NodePluginAdapter {
  return new NodePluginAdapter(options);
}

export function discoverNodePluginsSync(
  request: PluginDiscoverRequest,
  options?: PluginAbortOptions,
): PluginLoadOutcome {
  return createNodePluginAdapter({ storageRoot: request.storageRoot }).discoverPluginsSync(
    request,
    options,
  );
}

export { disposePreparedPluginContent, type PreparedPluginContent } from "./content-review-stage.js";
