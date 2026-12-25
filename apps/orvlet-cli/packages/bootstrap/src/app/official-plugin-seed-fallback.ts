import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  officialPluginCacheRoot,
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "./bundled-plugin-seed-source.js";
import type { OfficialPluginDefinition } from "./official-plugin-definitions.js";
import { isSeededPluginCacheIntact } from "./official-plugin-seed-verify.js";

/**
 * What discovery may load for an official plugin whose seeding failed this session.
 *
 * - `{}`: nothing extra; the bundled marketplace's current-version cache path is loaded as usual.
 * - `fallbackRoot`: load this older-version root as well (incomplete bundled seed only).
 * - `withheldRoot`: do not load the current-version cache root this session; it failed verification.
 */
export interface OfficialPluginSeedFallback {
  fallbackRoot?: string;
  withheldRoot?: string;
}

/**
 * Decide the fallback after seeding failed (seed-lock timeout or a transient filesystem error)
 * (specs/standalone-desktop.md, "The official plugin cache is verified, not trusted by its marker").
 *
 * Root cause of the earlier gap: this path used to accept the current-version cache, or any older
 * version, when its manifest named the plugin and the required paths existed, without hashing a file.
 * Anyone able to hold the seed lock (a live process of the same user is always respected) could then
 * force the fallback and have their own files under the storage root run as an official plugin.
 *
 * With a complete bundled seed the current-version cache is re-hashed against it; a cache that does not
 * match is withheld, never deleted, since another process may be seeding it right now. Older versions are
 * not considered then: the current seed cannot verify them, and the fallback can be forced. Only an
 * incomplete bundled seed (a broken build or a partial development checkout, which nothing under the
 * storage root can cause) keeps the previous structural fallback, because there is no reference to
 * verify against and refusing would leave the plugin unavailable.
 */
export function resolveOfficialPluginSeedFallback(input: {
  markerFile: string;
  plugin: OfficialPluginSeedPluginSource;
  source: OfficialPluginSeedSource;
  storageRoot: string;
}): OfficialPluginSeedFallback {
  const { plugin } = input;
  const targetRoot = officialPluginCacheRoot(input.storageRoot, plugin.definition);
  if (plugin.missingSeedPaths.length === 0) {
    const intact = isSeededPluginCacheIntact({
      markerFile: input.markerFile,
      plugin,
      source: input.source,
      targetRoot,
    });
    return intact ? {} : { withheldRoot: targetRoot };
  }
  if (isSeedStructurallyUsable(targetRoot, plugin.definition)) return {};
  const fallbackRoot = findOlderStructurallyUsableRoot(targetRoot, plugin.definition);
  return fallbackRoot ? { fallbackRoot } : {};
}

/** Manifest names the plugin and every required path exists. Says nothing about the bytes. */
function isSeedStructurallyUsable(targetRoot: string, definition: OfficialPluginDefinition): boolean {
  try {
    const manifest = JSON.parse(
      readFileSync(join(targetRoot, ".orvlet-plugin", "plugin.json"), "utf8"),
    ) as { name?: unknown };
    if (manifest.name !== definition.name) return false;
  } catch {
    return false;
  }

  return (definition.requiredSeedPaths ?? []).every((requiredPath) =>
    existsSync(join(targetRoot, ...requiredPath.split("/"))),
  );
}

function findOlderStructurallyUsableRoot(
  targetRoot: string,
  definition: OfficialPluginDefinition,
): string | undefined {
  let entries;
  try {
    entries = readdirSync(dirname(targetRoot), { withFileTypes: true });
  } catch (error) {
    if (isNotFoundFsError(error)) return undefined;
    throw error;
  }

  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== definition.version &&
        !entry.name.includes(".backup") &&
        // Lock directories (including .seed-lock.stale-*) sit beside the version directories and must be
        // excluded by name; their contents are not checked.
        !entry.name.includes(".seed-lock") &&
        !entry.name.includes(".tmp-"),
    )
    .sort((left, right) =>
      right.name.localeCompare(left.name, undefined, { numeric: true, sensitivity: "base" }),
    )
    .map((entry) => join(dirname(targetRoot), entry.name))
    .find((rootPath) => isSeedStructurallyUsable(rootPath, definition));
}

function isNotFoundFsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    String((error as NodeJS.ErrnoException).code) === "ENOENT"
  );
}
