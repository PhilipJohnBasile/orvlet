import { isOfficialMarketplaceId } from "@orvlet/contracts";
import { appendPluginSourceCleanupError, cleanupPluginSourceBestEffort } from "./helpers.js";
import { type AtomicDirectoryActivation } from "./atomic-directory.js";
import type { MarketplaceSource, KnownMarketplaceRecord, KnownMarketplaceActivation, LoadMarketplaceResult } from "./marketplace-types.js";
import { throwIfPluginOperationAborted, officialMarketplaceIsBundledMessage, toValidationDiagnostic } from "./marketplace-values.js";
import { loadKnownMarketplacesSync, ensureDefaultPluginMarketplaces, loadMarketplaceManifestSync, stageMarketplaceDirectoryPlugins, stageMarketplaceManifest, upsertKnownMarketplace, persistMarketplaceRefreshFailure, writeKnownMarketplaces, rememberRemovedDefaultMarketplace } from "./marketplace-records.js";
import { loadMarketplaceFromSource } from "./marketplace-loading.js";

export async function ensureMarketplaceManifestAvailable(input: {
  marketplace: string;
  signal?: AbortSignal;
  storageRoot: string;
}): Promise<KnownMarketplaceRecord | null> {
  throwIfPluginOperationAborted(input.signal);
  ensureDefaultPluginMarketplaces(input.storageRoot);
  if (loadMarketplaceManifestSync(input.storageRoot, input.marketplace)) {
    return (
      loadKnownMarketplacesSync(input.storageRoot).find(
        (record) => record.id === input.marketplace,
      ) ?? null
    );
  }
  const record = loadKnownMarketplacesSync(input.storageRoot).find(
    (item) => item.id === input.marketplace,
  );
  if (!record) return null;
  // The official id only names the bundled local catalog: a known record for it is never followed to a source.
  if (isOfficialMarketplaceId(record.id)) return null;
  // Reload from the known record's own source, with its id as trustedId so the manifest must keep that id.
  return await addMarketplace({
    signal: input.signal,
    source: record.source,
    storageRoot: input.storageRoot,
    trustedId: record.id,
  });
}

export async function addMarketplace(input: {
  expectedId?: string;
  signal?: AbortSignal;
  source: MarketplaceSource;
  storageRoot: string;
  // Id of the known record being refreshed. A manifest that names the official id is always refused, and so is
  // a trustedId or expectedId equal to it: that id belongs to the bundled catalog, never to a fetched source.
  trustedId?: string;
}): Promise<KnownMarketplaceRecord> {
  // persist:false first to analyze manifest, not falling — otherwise marketplace the directory will be activated
  // Unbelievable manifest.name as target, first rm Remove the official directory again cp, When the Guardian is wrong
  // bundled manifest Contaminated; guards pass only after the persistence.
  throwIfPluginOperationAborted(input.signal);
  // The official id only names the catalog bundled with this application. Refuse before any source is read, so a
  // stored or declared source for that id never causes a download.
  for (const reservedId of [input.trustedId, input.expectedId]) {
    if (reservedId !== undefined && isOfficialMarketplaceId(reservedId)) {
      throw new Error(officialMarketplaceIsBundledMessage(reservedId));
    }
  }
  const operationSignal = input.signal;
  let loaded: LoadMarketplaceResult | undefined;
  let knownMarketplaceActivation: KnownMarketplaceActivation | undefined;
  let marketplaceActivation: AtomicDirectoryActivation | undefined;
  try {
    loaded = await loadMarketplaceFromSource(input.source, input.storageRoot, {
      persist: false,
      signal: operationSignal,
    });
    throwIfPluginOperationAborted(operationSignal);
    if (isOfficialMarketplaceId(loaded.manifest.name)) {
      throw new Error(
        `Cannot add a marketplace named "${loaded.manifest.name}": that id is reserved for the official marketplace.`,
      );
    }
    if (input.expectedId && loaded.manifest.name !== input.expectedId) {
      throw new Error(
        `Marketplace declaration id mismatch: expected ${input.expectedId}, received ${loaded.manifest.name}`,
      );
    }
    // The old process is first removed marketplace target Repeated again source, Updated failure will lose the final success.
    // source tree with the norms manifest in the same staging The directory is ready once after rename to activate.
    if (loaded.sourceRoot) {
      marketplaceActivation = await stageMarketplaceDirectoryPlugins(
        loaded.sourceRoot,
        input.storageRoot,
        loaded.manifest.name,
        loaded.manifest.raw,
        operationSignal,
      );
    } else {
      marketplaceActivation = await stageMarketplaceManifest(
        input.storageRoot,
        loaded.manifest.name,
        loaded.manifest.raw,
        operationSignal,
      );
    }
    throwIfPluginOperationAborted(operationSignal);
    const now = new Date().toISOString();
    const record: KnownMarketplaceRecord = {
      id: loaded.manifest.name,
      source: input.source,
      name: loaded.manifest.name,
      ...(loaded.manifest.description ? { description: loaded.manifest.description } : {}),
      addedAt: now,
      lastUpdated: now,
      pluginCount: loaded.manifest.plugins.length,
      ...(marketplaceActivation ? { cacheTransactionId: marketplaceActivation.transactionId } : {}),
    };
    knownMarketplaceActivation = await upsertKnownMarketplace(input.storageRoot, record);
    if (marketplaceActivation) {
      throwIfPluginOperationAborted(operationSignal);
    }
    // authority state Enter the non-cancellable commit tail only after persistence succeeds; then clean up backup/marker.
    await marketplaceActivation?.finalize();
    knownMarketplaceActivation.finalize();
    return record;
  } catch (error) {
    let rollbackError: unknown;
    try {
      await knownMarketplaceActivation?.rollback();
    } catch (currentRollbackError) {
      rollbackError = currentRollbackError;
    }
    try {
      if (rollbackError === undefined) {
        await marketplaceActivation?.rollback();
      } else {
        // authority Unable to keep its direction new when recovered manifest, Avoid re-creating transgenital state.
        await marketplaceActivation?.finalize();
      }
    } catch (currentRollbackError) {
      rollbackError =
        rollbackError === undefined
          ? currentRollbackError
          : appendPluginSourceCleanupError(currentRollbackError, rollbackError);
    }
    throw appendPluginSourceCleanupError(error, rollbackError);
  } finally {
    await cleanupPluginSourceBestEffort(loaded?.cleanup);
  }
}

export async function updateMarketplace(input: {
  marketplace?: string;
  signal?: AbortSignal;
  storageRoot: string;
}): Promise<KnownMarketplaceRecord[]> {
  ensureDefaultPluginMarketplaces(input.storageRoot);
  const known = loadKnownMarketplacesSync(input.storageRoot);
  const selected = input.marketplace
    ? known.filter((record) => record.id === input.marketplace)
    : known;
  if (input.marketplace && selected.length === 0) {
    throw new Error(`Marketplace not found: ${input.marketplace}`);
  }
  const updated: KnownMarketplaceRecord[] = [];
  for (const record of selected) {
    throwIfPluginOperationAborted(input.signal);
    // The official catalog is bundled and refreshed only by installing a new application version. A stored
    // record for its id is left on disk but its source is never fetched.
    if (isOfficialMarketplaceId(record.id)) continue;

    // Refresh from the known record's own source, with its id as trustedId so the manifest must keep that id.
    try {
      updated.push(
        await addMarketplace({
          signal: input.signal,
          source: record.source,
          storageRoot: input.storageRoot,
          trustedId: record.id,
        }),
      );
    } catch (error) {
      // The cancellation is present operation Control of the flow, not Marketplace health; not to be AbortError
      // to be permanent refresh failure, Avoid follow-up of the usual store page erroneously report official source failure.
      if (input.signal?.aborted) throw error;
      const diagnostic = toValidationDiagnostic(error, record.id);
      await persistMarketplaceRefreshFailure(input.storageRoot, record.id, {
        code: diagnostic.code,
        failedAt: new Date().toISOString(),
        message: diagnostic.message,
      });
    }
  }
  return updated;
}

export async function removeMarketplace(input: {
  marketplace: string;
  storageRoot: string;
}): Promise<void> {
  const all = loadKnownMarketplacesSync(input.storageRoot);
  const known = all.filter((record) => record.id !== input.marketplace);
  // A removed default is remembered so no later start, migration or refresh registers it again.
  const removedRecord = all.find((record) => record.id === input.marketplace);
  const defaults = removedRecord
    ? rememberRemovedDefaultMarketplace(input.storageRoot, removedRecord)
    : undefined;
  await writeKnownMarketplaces(input.storageRoot, known, defaults);
}
