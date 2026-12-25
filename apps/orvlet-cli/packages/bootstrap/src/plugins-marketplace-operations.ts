import { isDeepStrictEqual } from "node:util";
import {
  addMarketplace,
  ensureDefaultPluginMarketplaces,
  restoreDefaultPluginMarketplaces,
  loadKnownMarketplacesSync,
  parseMarketplaceSourceInput,
  removeMarketplace,
  updateMarketplace,
  type KnownMarketplaceRecord,
  type MarketplaceSource,
} from "@orvlet/adapters/plugins";
import type { PluginLoadOutcome } from "@orvlet/contracts";
import { registeredSourceGitHubRepo } from "@orvlet/shared";
import { currentOfflineModeState, recordNetworkAuditEntry } from "@orvlet/shared/offline-guard";
import {
  resolveDeclaredMarketplaceSources,
  resolveMarketplaceRefreshTargetIds,
  resolvePluginContext,
} from "./plugins-context.js";
import { createMarketplaceSourceRepointDiagnostic, toMarketplaceRefreshDiagnostic } from "./plugins-diagnostics.js";
import { toMarketplaceSummaryData } from "./plugins-projections.js";
import {
  type AddOrvletMarketplaceOptions,
  type OrvletMarketplaceSummaryData,
  type OrvletMarketplaceUpdateData,
  type RemoveOrvletMarketplaceOptions,
  type ResolveOrvletPluginsOptions,
  type UpdateOrvletMarketplaceOptions,
} from "./plugins-types.js";

export async function addOrvletPluginMarketplace(
  options: AddOrvletMarketplaceOptions,
): Promise<OrvletMarketplaceSummaryData> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  const source = applySparsePaths(
    await parseMarketplaceSourceInput(options.source),
    options.sparsePaths,
  );
  if (options.dryRun === true) {
    return {
      id: "dry-run",
      name: "dry-run",
      source: source as unknown as Record<string, unknown>,
      pluginCount: 0,
      isOfficial: false,
    };
  }
  const record = await addMarketplace({
    signal: options.abortSignal,
    source,
    storageRoot: pluginStorageRoot,
  });
  return toMarketplaceSummaryData(record);
}


export async function removeOrvletPluginMarketplace(
  options: RemoveOrvletMarketplaceOptions,
): Promise<void> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  await removeMarketplace({
    marketplace: options.marketplace,
    storageRoot: pluginStorageRoot,
  });
}


/** Registers the default marketplaces that are missing. Makes no request (specs/plugin-sources.md). */
export async function restoreDefaultOrvletPluginMarketplaces(
  options: ResolveOrvletPluginsOptions,
): Promise<{ marketplaces: OrvletMarketplaceSummaryData[]; restored: string[] }> {
  const { pluginStorageRoot } = resolvePluginContext(options);
  const restored = restoreDefaultPluginMarketplaces(pluginStorageRoot);
  return {
    marketplaces: loadKnownMarketplacesSync(pluginStorageRoot).map((record) =>
      toMarketplaceSummaryData(record),
    ),
    restored,
  };
}

/**
 * The fetch of a default marketplace's catalog is visible in the connection log even when "Record
 * every outbound connection" is off (host and port, and the repository fetched).
 */
function recordDefaultMarketplaceFetch(record: KnownMarketplaceRecord): void {
  const repo = registeredSourceGitHubRepo(record.source as Record<string, unknown>);
  recordNetworkAuditEntry({
    time: Date.now(),
    process: "agent",
    pid: process.pid,
    host: "github.com",
    port: 443,
    decision: "allowed",
    ...(repo ? { marketplace: repo } : {}),
  });
}

export async function updateOrvletPluginMarketplace(
  options: UpdateOrvletMarketplaceOptions,
): Promise<OrvletMarketplaceUpdateData> {
  const { configResult, pluginStorageRoot } = resolvePluginContext(options);
  ensureDefaultPluginMarketplaces(pluginStorageRoot);
  const declared = resolveDeclaredMarketplaceSources({
    configResult,
  });
  const known = loadKnownMarketplacesSync(pluginStorageRoot);
  const knownById = new Map(known.map((record) => [record.id, record]));
  const targetIds = resolveMarketplaceRefreshTargetIds({
    declaredIds: declared.keys(),
    knownIds: knownById.keys(),
    marketplace: options.marketplace,
  });
  if (
    options.marketplace &&
    !knownById.has(options.marketplace) &&
    !declared.has(options.marketplace)
  ) {
    throw new Error(`Marketplace not found: ${options.marketplace}`);
  }

  const updated: KnownMarketplaceRecord[] = [];
  const declarationDiagnostics: PluginLoadOutcome["diagnostics"] = [];
  const isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  for (const marketplaceId of targetIds) {
    const declarationSource = declared.get(marketplaceId);
    const knownRecord = knownById.get(marketplaceId);
    if (knownRecord?.isDefault) {
      if (isOffline()) {
        // A refresh of everything never fetches default catalogs while Work offline is on: no attempt, no
        // log entry and no failure is stored, so the source stays "not loaded" (specs/plugin-sources.md).
        // Asking for one source by name is an explicit request and is refused by the offline guard as before.
        if (!options.marketplace) continue;
      } else {
        recordDefaultMarketplaceFetch(knownRecord);
      }
    }
    if (
      options.marketplace &&
      declarationSource &&
      knownRecord &&
      !isDeepStrictEqual(knownRecord.source, declarationSource)
    ) {
      declarationDiagnostics.push(createMarketplaceSourceRepointDiagnostic(marketplaceId));
      continue;
    }
    if (declarationSource && !knownRecord) {
      try {
        updated.push(
          await addMarketplace({
            expectedId: marketplaceId,
            signal: options.abortSignal,
            source: declarationSource,
            storageRoot: pluginStorageRoot,
          }),
        );
      } catch (error) {
        declarationDiagnostics.push(toMarketplaceRefreshDiagnostic(error, marketplaceId));
      }
      continue;
    }
    updated.push(
      ...(await updateMarketplace({
        marketplace: marketplaceId,
        signal: options.abortSignal,
        storageRoot: pluginStorageRoot,
      })),
    );
  }

  // Wrap the callback so map's index argument is not passed as toMarketplaceSummaryData's pluginCount.
  const records = loadKnownMarketplacesSync(pluginStorageRoot);
  const selectedFailures = records.flatMap((record): PluginLoadOutcome["diagnostics"] => {
    if (options.marketplace && record.id !== options.marketplace) return [];
    if (!record.lastRefreshFailure) return [];
    return [
      {
        code: record.lastRefreshFailure.code,
        message: record.lastRefreshFailure.message,
        pluginId: record.id,
        severity: "error",
      },
    ];
  });
  return {
    marketplaces: updated.map((record) => toMarketplaceSummaryData(record)),
    diagnostics: [...declarationDiagnostics, ...selectedFailures],
  };
}


export function applySparsePaths(
  source: MarketplaceSource,
  sparsePaths: string[] | undefined,
): MarketplaceSource {
  const paths = (sparsePaths ?? []).map((item) => item.trim()).filter((item) => item.length > 0);
  if (paths.length === 0) return source;
  if (source.source !== "git" && source.source !== "github") {
    throw new Error("--sparse only applies to git or GitHub marketplace sources");
  }
  return { ...source, sparsePaths: paths };
}

/**
 * Restore a repressed ( uninstall)The built-in (official) plug-in is the unlocked core.
 *
 * Callers may have the same storageRoot of storage lock (For example, the agreement install handler),
 * The core cannot be re-accepted promise-chain lock; The open entrance is responsible for providing lock protection.
 */
