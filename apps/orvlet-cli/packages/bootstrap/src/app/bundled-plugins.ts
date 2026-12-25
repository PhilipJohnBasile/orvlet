import {
  OFFICIAL_PLUGIN_MARKETPLACE,
  hashBytes,
  modeForSeedFile,
  officialPluginCacheRoot,
  readSeedFileBytes,
  readSeedPluginDescription,
  resolveSeedSource,
  seedMarker,
  uniquePaths,
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "./bundled-plugin-seed-source.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeBundledOfficialMarketplacePartitionSync } from "@orvlet/adapters";
import type { Logger } from "@orvlet/contracts";
import {
  createOfficialPluginCacheRetryBudget,
  getOfficialPluginCacheRetryAttempts,
  isTransientOfficialPluginCacheFsError,
  type OfficialPluginCacheRetryBudget,
  removeOfficialPluginCacheDirectory,
  renameOfficialPluginCachePath,
} from "./official-plugin-cache-fs.js";
import { writeOfficialPluginRuntimeManifest } from "./official-plugin-runtime.js";
import { isSeededPluginCacheIntact } from "./official-plugin-seed-verify.js";
import { resolveOfficialPluginSeedFallback } from "./official-plugin-seed-fallback.js";
import {
  isOfficialPluginSeedLockTimeoutError,
  withOfficialPluginSeedLock,
} from "./official-plugin-seed-lock.js";

const SEED_MARKER_FILE = ".orvlet-plugin-seed.json";
const SEED_LOCK_TOTAL_BUDGET_MS = 15_000;

interface SeedOutcome {
  failedSeeds: OfficialPluginSeedPluginSource[];
  source?: OfficialPluginSeedSource;
}

function seedBundledOfficialPlugins(input: {
  logger?: Logger;
  seedLockBudgetMs?: number;
  storageRoot: string;
}): SeedOutcome {
  const source = resolveSeedSource();
  if (!source) return { failedSeeds: [] };

  // Catalog/cache It is the unchanged product asset of the built-in plugins; Runtime Is it loaded by discovery Decisions of depression,
  // cannot be seed The phase is deleted or filtered, otherwise the details page after deletion cannot read the component or restore it.
  writeOfficialMarketplace(input.storageRoot, source);
  const retryBudget = createOfficialPluginCacheRetryBudget();
  // The cycle will continue after the overtime drop; if each plugin is independently reinstalled 15s The budget remains, the group remains
  // The lock will allow the start synchronization to freeze N×15s. All the plugins are shared at the same time: uninterrupted locks are still instantly available ( mkdir
  // Once successful not checked the budget), the budget is expelled after the contested lock immediately down, seeding Always waiting for the cover 15s.
  const seedLockDeadlineAt = Date.now() + (input.seedLockBudgetMs ?? SEED_LOCK_TOTAL_BUDGET_MS);
  const failedSeeds: OfficialPluginSeedPluginSource[] = [];
  for (const plugin of source.plugins) {
    const pluginId = `${plugin.definition.name}@${OFFICIAL_PLUGIN_MARKETPLACE}`;
    const targetRoot = officialPluginCacheRoot(input.storageRoot, plugin.definition);
    // The plug-in copy next to the entrance may be wrong with the new definition (upgrade table bread, old checkout not built dist).
    // Lack of requiredSeedPaths when seed Source analysis has been directly mistaken, a fault plugin restores all the plugins along with the session
    // Together to explode resumeFailed. The defect only works on single plugins: refusing to write cache, warning according to the existing downgrade protocol and returning to the available old cache.
    if (plugin.missingSeedPaths.length > 0) {
      warnCacheDegraded(input.logger, {
        error: Object.assign(
          new Error(
            `Bundled official plugin ${plugin.definition.name} is missing required seed assets: ${plugin.missingSeedPaths.join(", ")}`,
          ),
          { code: "ORVLET_PLUGIN_SEED_INCOMPLETE" },
        ),
        missingSeedPaths: plugin.missingSeedPaths,
        operation: "seed_plugin",
        pluginId,
        targetRoot,
      });
      failedSeeds.push(plugin);
      continue;
    }
    try {
      withOfficialPluginSeedLock(
        targetRoot,
        () => {
          // The table will be heated multiple times workspace Agent; When copying the plug-in resources,
          // Multiple processes will be removed target and in Windows rename Time to trigger EPERM. The lock must be checked twice
          // Allow the waiting to directly reap the full cache that the first process has already been submitted.
          if (isSeedCurrent(targetRoot, source, plugin)) {
            cleanupLegacySeedBackup(targetRoot, retryBudget);
            const manifestWritten = tryWriteOfficialPluginRuntimeManifest({
              pluginName: plugin.definition.name,
              retryBudget,
              rootPath: targetRoot,
            });
            if (manifestWritten) return;
          }

          const temporaryRoot = `${targetRoot}.tmp-${process.pid}-${Date.now()}`;
          removeOfficialPluginCacheDirectory(temporaryRoot, retryBudget);
          mkdirSync(temporaryRoot, { recursive: true });

          try {
            for (const file of plugin.files) {
              const bytes = readSeedFileBytes(source, plugin, file);
              if (hashBytes(bytes) !== file.sha256) {
                throw new Error(
                  `Bundled plugin asset hash mismatch: ${plugin.definition.name}/${file.path}`,
                );
              }
              const outputPath = join(temporaryRoot, ...file.path.split("/"));
              mkdirSync(dirname(outputPath), { recursive: true });
              writeFileSync(outputPath, bytes);
              chmodSync(outputPath, modeForSeedFile(file.path, file.mode));
            }

            writeFileSync(
              join(temporaryRoot, SEED_MARKER_FILE),
              JSON.stringify(seedMarker(source, plugin), null, 2),
            );
            replaceSeedRoot(temporaryRoot, targetRoot, source, plugin, retryBudget);
            writeOfficialPluginRuntimeManifest({
              pluginName: plugin.definition.name,
              retryBudget,
              rootPath: targetRoot,
            });
          } catch (error) {
            try {
              removeOfficialPluginCacheDirectory(temporaryRoot, retryBudget);
            } catch {
              // Failure to clean up the temporary directory must not replace the actual seed Errors; the directory name is unique and does not contaminate the subsequent loading.
            }
            throw error;
          }
        },
        { timeoutMs: Math.max(0, seedLockDeadlineAt - Date.now()) },
      );
    } catch (error) {
      if (
        isTransientOfficialPluginCacheFsError(error) ||
        // seed lock Waiting overtime only indicates that the same version of cache lock is held or left by another process ( Windows on
        // Unable to remove the remaining locks + PID Reproduction will allow the reception to not trigger for a long time). seeding Just update the cache, overtime must be
        // Go both down-level protocols back to available cache and alert, not to bring the session back to the whole explosion resumeFailed.
        isOfficialPluginSeedLockTimeoutError(error) ||
        // Many of workspace app will be combined seed The same official plugin cache. current process
        // Writing runtime manifest When, the joint winner may have replaced the atom as a whole targetRoot, In conjunction with this process
        // The temporary documents are transferred together rename And then back ENOENT. Only in new target has been marker Proof of
        // Full-time downtime; the target is missing or continuing to go wrong when it remains, and cannot hide real cache damage.
        (isNotFoundFsError(error) && isSeedCurrent(targetRoot, source, plugin))
      ) {
        warnCacheDegraded(input.logger, {
          error,
          operation: "seed_plugin",
          pluginId,
          targetRoot,
        });
        failedSeeds.push(plugin);
        continue;
      }
      throw error;
    }
  }
  return { failedSeeds, source };
}

function tryWriteOfficialPluginRuntimeManifest(input: {
  pluginName: string;
  retryBudget: OfficialPluginCacheRetryBudget;
  rootPath: string;
}): boolean {
  try {
    writeOfficialPluginRuntimeManifest(input);
    return true;
  } catch (error) {
    if (isTransientOfficialPluginCacheFsError(error)) throw error;
    return false;
  }
}

/** Spread into a plugin discovery request (`PluginDiscoverRequest`). */
export interface OfficialPluginDiscoveryRoots {
  officialPluginRoots: string[];
  withheldOfficialPluginRoots: string[];
}

/**
 * Seed the official plugin cache, then return the roots discovery should add and the cache roots it must
 * skip this session. Both fields must reach discovery: the bundled marketplace lists the current-version
 * cache of every official plugin, so a withheld root is only kept out by `withheldOfficialPluginRoots`.
 */
export function resolveOfficialPluginRoots(input: {
  env?: NodeJS.ProcessEnv;
  extraRoots?: string[];
  logger?: Logger;
  /** Total time to wait for contested seed locks; defaults to 15 s. Tests shorten it to force a timeout. */
  seedLockBudgetMs?: number;
  storageRoot: string;
  suppressedBuiltins?: ReadonlySet<string>;
}): OfficialPluginDiscoveryRoots {
  const { failedSeeds, source } = seedBundledOfficialPlugins({
    logger: input.logger,
    seedLockBudgetMs: input.seedLockBudgetMs,
    storageRoot: input.storageRoot,
  });

  const fallbackRoots: string[] = [];
  const withheldRoots: string[] = [];
  for (const plugin of failedSeeds) {
    if (!source) break;
    // Only reached after a failed seed, so the extra hash pass does not slow a normal start.
    const fallback = resolveOfficialPluginSeedFallback({
      markerFile: SEED_MARKER_FILE,
      plugin,
      source,
      storageRoot: input.storageRoot,
    });
    if (fallback.fallbackRoot) fallbackRoots.push(fallback.fallbackRoot);
    if (fallback.withheldRoot) {
      withheldRoots.push(fallback.withheldRoot);
      warnCacheDegraded(input.logger, {
        error: Object.assign(
          new Error(
            `Official plugin ${plugin.definition.name} cache does not match the bundled seed and is not loaded this session`,
          ),
          { code: "ORVLET_PLUGIN_CACHE_UNVERIFIED" },
        ),
        operation: "verify_seed_fallback",
        pluginId: `${plugin.definition.name}@${OFFICIAL_PLUGIN_MARKETPLACE}`,
        targetRoot: fallback.withheldRoot,
      });
    }
  }
  return {
    officialPluginRoots: uniquePaths([...(input.extraRoots ?? []), ...fallbackRoots]),
    withheldOfficialPluginRoots: withheldRoots,
  };
}

function writeOfficialMarketplace(storageRoot: string, source: OfficialPluginSeedSource): void {
  writeBundledOfficialMarketplacePartitionSync({
    manifest: {
      name: OFFICIAL_PLUGIN_MARKETPLACE,
      plugins: source.plugins.map((plugin) => {
        // Information about the store ( listing)With the description with the directory article: key name and CDN directory schema in consensus,
        // by adapter The same set parseEntryStoreListing to analyze, UI Can render the built-in plugins
        // Showing the name/Classification/The author/Examples of indication. description taken from the plugin package plugin.json (A single source of fact).
        const description = readSeedPluginDescription(source, plugin);
        return {
          cachePath: officialPluginCacheRoot(storageRoot, plugin.definition),
          ...(description ? { description } : {}),
          name: plugin.definition.name,
          source: source.kind,
          version: plugin.definition.version,
          ...plugin.definition.listing,
        };
      }),
      version: 1,
    },
    storageRoot,
  });
}

function isSeedCurrent(
  targetRoot: string,
  source: OfficialPluginSeedSource,
  plugin: OfficialPluginSeedPluginSource,
): boolean {
  const markerPath = join(targetRoot, SEED_MARKER_FILE);
  if (!existsSync(markerPath)) return false;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as ReturnType<typeof seedMarker>;
    if (marker.hash !== plugin.hash || marker.pluginVersion !== plugin.definition.version) return false;
  } catch {
    return false;
  }
  // The marker lives beside the files and proves nothing on its own: re-hash the cache against the seed.
  return isSeededPluginCacheIntact({ markerFile: SEED_MARKER_FILE, plugin, source, targetRoot });
}

function replaceSeedRoot(
  temporaryRoot: string,
  targetRoot: string,
  source: OfficialPluginSeedSource,
  plugin: OfficialPluginSeedPluginSource,
  retryBudget: OfficialPluginCacheRetryBudget,
): void {
  const backupRoot = createSeedBackupRoot(targetRoot);
  let movedTargetToBackup = false;
  mkdirSync(dirname(targetRoot), { recursive: true });
  if (existsSync(targetRoot)) {
    try {
      renameOfficialPluginCachePath(targetRoot, backupRoot, retryBudget);
      movedTargetToBackup = true;
    } catch (error) {
      // Official plugins cache by desktop windows, protocols and CLI The entrance is shared. existsSync After that,
      // Another process may be moved first target; This is just a cutting here TOCTOU of ENOENT, then continue
      // promote or by isSeedCurrent Identify the winner and other missing errors remain original fatal the word.
      if (!isNotFoundFsError(error)) throw error;
    }
  }

  try {
    renameOfficialPluginCachePath(temporaryRoot, targetRoot, retryBudget);
  } catch (error) {
    if (isSeedCurrent(targetRoot, source, plugin)) {
      removeOfficialPluginCacheDirectory(temporaryRoot, retryBudget);
      if (movedTargetToBackup) {
        removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
      }
      cleanupLegacySeedBackup(targetRoot, retryBudget);
      return;
    }
    if (movedTargetToBackup && !existsSync(targetRoot) && existsSync(backupRoot)) {
      renameOfficialPluginCachePath(backupRoot, targetRoot, retryBudget);
    }
    throw error;
  }

  if (movedTargetToBackup) {
    removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
  }
  cleanupLegacySeedBackup(targetRoot, retryBudget);
}

function cleanupLegacySeedBackup(
  targetRoot: string,
  retryBudget: OfficialPluginCacheRetryBudget,
): void {
  const backupRoot = `${targetRoot}.backup`;
  if (!existsSync(backupRoot)) return;

  // Old version fixed backup No affairs belong, target The temporary disappearance may belong to another remaining
  // promote The process, it cannot be restored back. only in the present seed This list of remains has been confirmed after being cleaned.
  removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
}

function createSeedBackupRoot(targetRoot: string): string {
  // fixed backup The process will be started together rollback Point; each replacement uses a single directory,
  // catch The branch only restores its own movement target, A process is to avoid the state of the business of another process.
  return `${targetRoot}.backup-${process.pid}-${Date.now()}`;
}

function isNotFoundFsError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    String((error as NodeJS.ErrnoException).code) === "ENOENT"
  );
}

function warnCacheDegraded(
  logger: Logger | undefined,
  input: {
    error: NodeJS.ErrnoException;
    missingSeedPaths?: readonly string[];
    operation: "remove_suppressed_plugin" | "seed_plugin" | "verify_seed_fallback";
    pluginId: string;
    targetRoot: string;
  },
): void {
  logger?.warn("Official plugin cache operation degraded", {
    attempts: getOfficialPluginCacheRetryAttempts(input.error),
    degraded: true,
    errorCode: input.error.code,
    ...(input.missingSeedPaths ? { missingSeedPaths: input.missingSeedPaths } : {}),
    module: "bootstrap.official_plugin_cache",
    operation: input.operation,
    pluginId: input.pluginId,
    targetRoot: input.targetRoot,
  });
}
