import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  DEFAULT_MARKETPLACES_MIGRATION_VERSION,
  DEFAULT_PLUGIN_MARKETPLACES,
  listDefaultPluginMarketplaces,
  registeredSourceGitHubRepo,
  type SuggestedPluginSource,
} from "@orvlet/shared";
import { isRecord } from "./helpers.js";
import { activateDirectoryAtomically, recoverAtomicTargetSync, type AtomicDirectoryActivation } from "./atomic-directory.js";
import type { DefaultMarketplacesState, MarketplaceSource, PluginMarketplaceManifest, KnownMarketplaceRecord, MarketplaceRefreshFailure, InstalledPluginRecord, InstalledPluginsState, KnownMarketplaceActivation } from "./marketplace-types.js";
import { KNOWN_MARKETPLACES_FILE, INSTALLED_PLUGINS_FILE, MARKETPLACE_FILE, DEFAULT_VERSION } from "./marketplace-policy.js";
import { throwIfPluginOperationAborted, getMarketplaceManifestPath, readJsonFileSync, writeJsonFile, getPluginCacheDir, isKnownMarketplaceRecord, isInstalledPluginRecord, parsePluginId, splitGitHubShorthand } from "./marketplace-values.js";
import { parseMarketplaceManifest } from "./marketplace-manifest.js";

export function loadKnownMarketplacesSync(storageRoot: string): KnownMarketplaceRecord[] {
  const parsed = readJsonFileSync(join(storageRoot, KNOWN_MARKETPLACES_FILE));
  if (!isRecord(parsed)) return [];
  const value = parsed.marketplaces;
  if (Array.isArray(value)) return value.filter(isKnownMarketplaceRecord);
  if (isRecord(value)) return Object.values(value).filter(isKnownMarketplaceRecord);
  return [];
}

/** `defaults` of known_marketplaces.json; a missing or malformed value means "never migrated, nothing removed". */
export function loadDefaultMarketplacesStateSync(storageRoot: string): DefaultMarketplacesState {
  const parsed = readJsonFileSync(join(storageRoot, KNOWN_MARKETPLACES_FILE));
  const value = isRecord(parsed) ? parsed.defaults : undefined;
  if (!isRecord(value)) return { migrated: 0, removed: [] };
  const migrated =
    typeof value.migrated === "number" && Number.isInteger(value.migrated) && value.migrated > 0
      ? value.migrated
      : 0;
  const removed = Array.isArray(value.removed)
    ? [...new Set(value.removed.filter((item): item is string => typeof item === "string"))]
    : [];
  return { migrated, removed };
}

function matchesDefaultEntry(
  entry: Pick<SuggestedPluginSource, "id" | "source">,
  record: Pick<KnownMarketplaceRecord, "id" | "source">,
): boolean {
  return (
    registeredSourceGitHubRepo(record.source as Record<string, unknown>) ===
    entry.source.trim().toLowerCase()
  );
}

/**
 * Appends a record (no catalog, no request) for each default that is not registered yet. A default
 * the user already registered (same GitHub repository) is left untouched, and a record that already
 * uses the default's id for another source is never replaced.
 */
function registerMissingDefaults(
  known: KnownMarketplaceRecord[],
  removed: readonly string[],
  defaults: readonly SuggestedPluginSource[],
): { next: KnownMarketplaceRecord[]; added: string[] } {
  const next = [...known];
  const added: string[] = [];
  const now = new Date().toISOString();
  for (const entry of defaults) {
    if (removed.includes(entry.id)) continue;
    if (next.some((record) => matchesDefaultEntry(entry, record) || record.id === entry.id)) continue;
    next.push({
      id: entry.id,
      source: { source: "github", repo: entry.source },
      name: entry.id,
      description: entry.description,
      addedAt: now,
      pluginCount: 0,
      isDefault: true,
    });
    added.push(entry.id);
  }
  return { next, added };
}

export function ensureDefaultPluginMarketplaces(storageRoot: string): KnownMarketplaceRecord[] {
  const known = loadKnownMarketplacesSync(storageRoot);
  const existingIds = new Set(known.map((record) => record.id));
  const now = new Date().toISOString();
  const missing = DEFAULT_PLUGIN_MARKETPLACES.filter(
    (marketplace) => !existingIds.has(marketplace.id),
  ).map(
    (marketplace): KnownMarketplaceRecord => ({
      id: marketplace.id,
      source: defaultMarketplaceSourceFromString(marketplace.source),
      name: marketplace.name,
      description: marketplace.description,
      addedAt: now,
      ...(marketplace.lastUpdated ? { lastUpdated: marketplace.lastUpdated } : {}),
      pluginCount: marketplace.pluginCount,
    }),
  );
  const state = loadDefaultMarketplacesStateSync(storageRoot);
  // Versioned migration (specs/plugin-sources.md, "Default marketplaces"): runs once per profile,
  // registers the default set without any request and remembers it in `defaults.migrated`.
  const migrate = state.migrated < DEFAULT_MARKETPLACES_MIGRATION_VERSION;
  const registered = migrate
    ? registerMissingDefaults([...known, ...missing], state.removed, listDefaultPluginMarketplaces())
    : { next: [...known, ...missing], added: [] as string[] };
  if (missing.length === 0 && !migrate) return known;
  writeKnownMarketplacesSync(
    storageRoot,
    registered.next,
    migrate ? { migrated: DEFAULT_MARKETPLACES_MIGRATION_VERSION, removed: state.removed } : state,
  );
  return registered.next;
}

/**
 * Registers every default that is missing and forgets the user's removals (the Restore default
 * marketplaces action). Makes no request. Returns the ids it registered.
 */
export function restoreDefaultPluginMarketplaces(storageRoot: string): string[] {
  const known = loadKnownMarketplacesSync(storageRoot);
  const { next, added } = registerMissingDefaults(known, [], listDefaultPluginMarketplaces());
  writeKnownMarketplacesSync(storageRoot, next, {
    migrated: DEFAULT_MARKETPLACES_MIGRATION_VERSION,
    removed: [],
  });
  return added;
}

/**
 * The `defaults` state after the user removed `removedRecord`: when it is a default, its id is
 * remembered so no migration or refresh registers it again. Undefined for any other source.
 */
export function rememberRemovedDefaultMarketplace(
  storageRoot: string,
  removedRecord: Pick<KnownMarketplaceRecord, "id" | "source">,
): DefaultMarketplacesState | undefined {
  const entry = listDefaultPluginMarketplaces().find((candidate) =>
    matchesDefaultEntry(candidate, removedRecord),
  );
  if (!entry) return undefined;
  const state = loadDefaultMarketplacesStateSync(storageRoot);
  return {
    migrated: state.migrated,
    removed: state.removed.includes(entry.id) ? state.removed : [...state.removed, entry.id],
  };
}

export function loadMarketplaceManifestSync(
  storageRoot: string,
  marketplace: string,
): PluginMarketplaceManifest | null {
  const manifestPath = getMarketplaceManifestPath(storageRoot, marketplace);
  // The collapse remains first recovered; if writer still active, in authority known state Read before falling backup,
  // Read new after falling target, avoid overview See the transgender manifest/summary.
  const readableDirectory = recoverAtomicTargetSync(dirname(manifestPath));
  const parsed = readJsonFileSync(join(readableDirectory, basename(manifestPath)));
  return parseMarketplaceManifest(parsed);
}

export function loadInstalledPluginsSync(storageRoot: string): InstalledPluginsState {
  const parsed = readJsonFileSync(join(storageRoot, INSTALLED_PLUGINS_FILE));
  return normalizeInstalledPluginsState(parsed);
}

export async function saveInstalledPlugins(
  storageRoot: string,
  state: InstalledPluginsState,
): Promise<void> {
  await writeJsonFile(join(storageRoot, INSTALLED_PLUGINS_FILE), state);
}

export function listInstalledPluginRecords(storageRoot: string): InstalledPluginRecord[] {
  return loadInstalledPluginsSync(storageRoot).plugins;
}

export function resolveInstalledPluginRoot(
  storageRoot: string,
  record: InstalledPluginRecord,
): string {
  const root =
    record.installPath ||
    getPluginCacheDir(storageRoot, record.marketplace, record.name, record.version);
  return recoverAtomicTargetSync(root);
}

export async function stageMarketplaceDirectoryPlugins(
  sourceDir: string,
  storageRoot: string,
  marketplace: string,
  manifest: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AtomicDirectoryActivation> {
  throwIfPluginOperationAborted(signal);
  const targetDir = dirname(getMarketplaceManifestPath(storageRoot, marketplace));
  return activateDirectoryAtomically({
    authorityPath: join(storageRoot, KNOWN_MARKETPLACES_FILE),
    prepare: async (stagedPath) => {
      await writeJsonFile(join(stagedPath, MARKETPLACE_FILE), manifest);
    },
    signal,
    sourcePath: sourceDir,
    targetPath: targetDir,
  });
}

export async function stageMarketplaceManifest(
  storageRoot: string,
  marketplace: string,
  manifest: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AtomicDirectoryActivation> {
  const targetDir = dirname(getMarketplaceManifestPath(storageRoot, marketplace));
  // URL/settings source no sourceRoot; Direct coverage manifest If during the writing
  // deadline Arriving or known state Failure cannot be turned back. prepare-only activation let manifest
  // and known_marketplaces.json Use the same transactionId Submitted, continuing to read the previous generation’s quick photos when failing.
  return activateDirectoryAtomically({
    authorityPath: join(storageRoot, KNOWN_MARKETPLACES_FILE),
    prepare: async (stagedPath) => {
      await writeJsonFile(join(stagedPath, MARKETPLACE_FILE), manifest);
    },
    signal,
    targetPath: targetDir,
  });
}

export async function upsertKnownMarketplace(
  storageRoot: string,
  record: KnownMarketplaceRecord,
): Promise<KnownMarketplaceActivation> {
  const known = loadKnownMarketplacesSync(storageRoot);
  const index = known.findIndex((item) => item.id === record.id);
  const previous = index >= 0 ? known[index] : undefined;
  if (index >= 0) {
    const {
      cacheTransactionId: _previousCacheTransactionId,
      lastRefreshFailure: _lastRefreshFailure,
      ...successfulPrevious
    } = previous ?? record;
    known[index] = {
      ...successfulPrevious,
      ...record,
      addedAt: previous?.addedAt ?? record.addedAt,
    };
  } else {
    known.push(record);
  }
  await writeKnownMarketplaces(storageRoot, known);
  let settled = false;
  return {
    finalize: () => {
      settled = true;
    },
    rollback: async () => {
      if (settled) return;
      const current = loadKnownMarketplacesSync(storageRoot);
      const currentIndex = current.findIndex((item) => item.id === record.id);
      const currentRecord = currentIndex >= 0 ? current[currentIndex] : undefined;
      if (
        !currentRecord ||
        currentRecord.lastUpdated !== record.lastUpdated ||
        currentRecord.cacheTransactionId !== record.cacheTransactionId
      ) {
        throw new Error(
          `Cannot roll back marketplace authority after concurrent update: ${record.id}`,
        );
      }
      if (previous) {
        current[currentIndex] = previous;
      } else {
        current.splice(currentIndex, 1);
      }
      await writeKnownMarketplaces(storageRoot, current);
      settled = true;
    },
  };
}

export async function persistMarketplaceRefreshFailure(
  storageRoot: string,
  marketplace: string,
  failure: MarketplaceRefreshFailure,
): Promise<void> {
  const known = loadKnownMarketplacesSync(storageRoot);
  const index = known.findIndex((record) => record.id === marketplace);
  if (index < 0 || !known[index]) return;
  known[index] = { ...known[index], lastRefreshFailure: failure };
  await writeKnownMarketplaces(storageRoot, known);
}

export async function writeKnownMarketplaces(
  storageRoot: string,
  marketplaces: KnownMarketplaceRecord[],
  defaults?: DefaultMarketplacesState,
): Promise<void> {
  const state = defaults ?? readStoredDefaultsState(storageRoot);
  await writeJsonFile(join(storageRoot, KNOWN_MARKETPLACES_FILE), {
    version: 1,
    marketplaces,
    ...(state ? { defaults: state } : {}),
  });
}

/** The `defaults` value as stored, or undefined for a file that never had one (so it is not invented). */
function readStoredDefaultsState(storageRoot: string): DefaultMarketplacesState | undefined {
  const parsed = readJsonFileSync(join(storageRoot, KNOWN_MARKETPLACES_FILE));
  return isRecord(parsed) && isRecord(parsed.defaults)
    ? loadDefaultMarketplacesStateSync(storageRoot)
    : undefined;
}

export function writeKnownMarketplacesSync(
  storageRoot: string,
  marketplaces: KnownMarketplaceRecord[],
  defaults?: DefaultMarketplacesState,
): void {
  const path = join(storageRoot, KNOWN_MARKETPLACES_FILE);
  const state = defaults ?? readStoredDefaultsState(storageRoot);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version: 1,
        marketplaces,
        ...(state ? { defaults: state } : {}),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

export function defaultMarketplaceSourceFromString(source: string): MarketplaceSource {
  const trimmed = source.trim();
  if (/^[^/]+\/[^/]+(?:[#@].+)?$/u.test(trimmed) && !trimmed.includes(":")) {
    const { ref, url } = splitGitHubShorthand(trimmed);
    return ref ? { source: "github", repo: url, ref } : { source: "github", repo: url };
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return { source: "url", url: trimmed };
  }
  return { source: "url", url: trimmed };
}

export function normalizeInstalledPluginsState(value: unknown): InstalledPluginsState {
  if (!isRecord(value)) return { version: 1, plugins: [] };
  const rawPlugins = value.plugins;
  if (isRecord(rawPlugins)) {
    return {
      version: 1,
      plugins: Object.entries(rawPlugins).flatMap(([pluginId, entry]) =>
        normalizeInstalledPluginRecordFromMap(pluginId, entry),
      ),
    };
  }
  const plugins = Array.isArray(rawPlugins) ? rawPlugins : [];
  return {
    version: 1,
    plugins: plugins.filter(isInstalledPluginRecord),
  };
}

export function normalizeInstalledPluginRecordFromMap(
  pluginId: string,
  entry: unknown,
): InstalledPluginRecord[] {
  const entries = Array.isArray(entry) ? entry : [entry];
  return entries.flatMap((item): InstalledPluginRecord[] => {
    if (!isRecord(item)) return [];
    const installPath = typeof item.installPath === "string" ? item.installPath : "";
    if (!installPath) return [];
    let parsed: { marketplace: string; name: string };
    try {
      parsed = parsePluginId(pluginId);
    } catch {
      return [];
    }
    const scope = item.scope === "project" || item.scope === "local" ? "workspace" : "user";
    return [
      {
        id: pluginId,
        name: parsed.name,
        marketplace: parsed.marketplace,
        version: typeof item.version === "string" ? item.version : DEFAULT_VERSION,
        installPath,
        installedAt:
          typeof item.installedAt === "string" ? item.installedAt : new Date(0).toISOString(),
        ...(typeof item.lastUpdated === "string" ? { updatedAt: item.lastUpdated } : {}),
        scope,
      },
    ];
  });
}
