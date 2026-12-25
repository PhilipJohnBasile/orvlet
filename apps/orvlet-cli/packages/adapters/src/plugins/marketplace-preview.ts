import { dirname, join } from "node:path";
import type { PluginDiagnostic, PluginManifest } from "@orvlet/contracts";
import { cleanupPluginSourceBestEffort, directoryExists, isRecord } from "./helpers.js";
import { enumeratePluginComponents, type PluginComponentGroup } from "./plugin-components.js";
import type { PluginMarketplaceEntry, PluginMarketplaceManifest, PluginValidationDiagnostic, DescribeMarketplacePluginResult, PluginManifestDisplayMetadata, ResolvedPluginSourceRoot, MarketplacePluginPreviewRoot } from "./marketplace-types.js";
import { DEFAULT_VERSION } from "./marketplace-policy.js";
import { getMarketplaceManifestPath, toValidationDiagnostic, getPluginCacheDir } from "./marketplace-values.js";
import { readPluginSourceIdentityPin } from "./marketplace-source-fields.js";
import { normalizeAuthorValue, readPluginManifestFromRoot } from "./marketplace-manifest.js";
import { loadMarketplaceManifestSync, loadInstalledPluginsSync, resolveInstalledPluginRoot } from "./marketplace-records.js";
import { ensureMarketplaceManifestAvailable } from "./marketplace-operations.js";
import { resolvePluginSourceRoot, resolveRelativePluginSource, resolveMarketplaceContainedPath, resolveMarketplacePluginBaseDir } from "./marketplace-sources.js";

/** Human-readable source of a marketplace plugin entry, for approvals. */
export function describePluginEntrySource(source: unknown): string {
  if (typeof source === "string") return source === "filesystem" || source === "sea" ? "bundled with Orvlet" : `folder ${source}`;
  if (!isRecord(source)) return "unknown source";
  const kind = typeof source.source === "string" ? source.source : "unknown";
  const at = [
    typeof source.path === "string" ? `path ${source.path}` : "",
    typeof source.ref === "string" ? `ref ${source.ref}` : "",
    readPluginSourceIdentityPin(source) ? `commit ${readPluginSourceIdentityPin(source)}` : "",
    typeof source.sha256 === "string" ? `sha256 ${source.sha256}` : "",
    kind === "url" && source.type === "zip" && source.sha256 === undefined ? "not pinned to a hash" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const where =
    kind === "github" && typeof source.repo === "string"
      ? `GitHub repository https://github.com/${source.repo}`
      : typeof source.url === "string"
        ? `${kind === "url" && source.type === "zip" ? "archive" : "Git repository"} ${source.url}`
        : kind === "directory" && typeof source.path === "string"
          ? `folder ${source.path}`
          : kind;
  return at ? `${where} (${at})` : where;
}

/**
 * The local root of a marketplace plugin for a plan preview: the installed copy, or the plugin's
 * folder inside the marketplace copy on this machine. Returns `remote` when its files would have to
 * be downloaded, and null when the marketplace manifest or entry is not on this machine. Reads
 * only; never clones, downloads or refreshes anything.
 */
export function resolveMarketplacePluginPreviewRoot(input: {
  marketplace: string;
  name: string;
  storageRoot: string;
}): MarketplacePluginPreviewRoot | null {
  const manifest = loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  const entry = manifest?.plugins.find((candidate) => candidate.name === input.name) ?? null;
  const installed = loadInstalledPluginsSync(input.storageRoot).plugins.find(
    (record) => record.marketplace === input.marketplace && record.name === input.name,
  );
  const localFromRoot = (rootPath: string, origin: string): MarketplacePluginPreviewRoot | null => {
    if (!directoryExists(rootPath)) return null;
    const read = readPluginManifestFromRoot(
      rootPath,
      entry ?? { name: input.name, raw: {} },
      entry ? {} : { synthesizeFromEntry: false },
    );
    const manifestPath = read?.manifestPath ?? join(rootPath, ".claude-plugin", "plugin.json");
    return {
      kind: "local",
      entry,
      rootPath,
      manifest: read?.manifest ?? { name: input.name },
      manifestPath,
      origin,
    };
  };
  if (installed) {
    const local = localFromRoot(resolveInstalledPluginRoot(input.storageRoot, installed), "installed copy on this Mac");
    if (local) return local;
  }
  if (!manifest || !entry) return null;
  const source = entry.source;
  const marketplaceDir = dirname(getMarketplaceManifestPath(input.storageRoot, input.marketplace));
  const origin = describePluginEntrySource(source);
  try {
    if (source === "filesystem" || source === "sea") {
      const cachePath =
        entry.cachePath && directoryExists(entry.cachePath)
          ? entry.cachePath
          : getPluginCacheDir(input.storageRoot, input.marketplace, entry.name, entry.version ?? DEFAULT_VERSION);
      return localFromRoot(cachePath, origin);
    }
    if (typeof source === "string") {
      const local = resolveRelativePluginSource(marketplaceDir, resolveMarketplacePluginBaseDir(marketplaceDir, manifest), source);
      return local ? localFromRoot(local, `${origin} inside the marketplace copy on this Mac`) : null;
    }
    if (isRecord(source) && source.source === "directory" && typeof source.path === "string") {
      return localFromRoot(resolveMarketplaceContainedPath(marketplaceDir, source.path), `${origin} inside the marketplace copy on this Mac`);
    }
  } catch {
    // An escaping or unreadable local path shows nothing; install reports the real error.
    return null;
  }
  return { kind: "remote", entry, origin };
}

export async function describeMarketplacePlugin(input: {
  marketplace: string;
  name: string;
  storageRoot: string;
}): Promise<DescribeMarketplacePluginResult> {
  const diagnostics: PluginValidationDiagnostic[] = [];
  const pluginId = `${input.name}@${input.marketplace}`;

  // Installed priority: no local directory required clone, Fast and offline available.
  const installedRecord = loadInstalledPluginsSync(input.storageRoot).plugins.find(
    (record) => record.marketplace === input.marketplace && record.name === input.name,
  );
  if (installedRecord) {
    const rootPath = resolveInstalledPluginRoot(input.storageRoot, installedRecord);
    if (directoryExists(rootPath)) {
      const read = readComponentsAtRoot({
        diagnostics,
        marketplace: input.marketplace,
        rootPath,
      });
      return {
        components: read.components,
        diagnostics,
        ...(read.metadata ? { metadata: read.metadata } : {}),
      };
    }
    // Installation records exist but cache failures (clean) — continue to analyze the bottom of the source, rather than directly reporting errors.
  }

  let manifest: PluginMarketplaceManifest | null = null;
  try {
    await ensureMarketplaceManifestAvailable({
      marketplace: input.marketplace,
      storageRoot: input.storageRoot,
    });
    manifest = loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  } catch (error) {
    diagnostics.push(toValidationDiagnostic(error, pluginId));
    return { components: [], diagnostics };
  }
  if (!manifest) {
    diagnostics.push({
      code: "plugin_marketplace_invalid",
      message: `Marketplace not found: ${input.marketplace}`,
      path: getMarketplaceManifestPath(input.storageRoot, input.marketplace),
      severity: "error",
    });
    return { components: [], diagnostics };
  }
  const entry = manifest.plugins.find((candidate) => candidate.name === input.name);
  if (!entry) {
    diagnostics.push({
      code: "plugin_not_found",
      message: `Plugin not found: ${pluginId}`,
      path: getMarketplaceManifestPath(input.storageRoot, input.marketplace),
      severity: "error",
    });
    return { components: [], diagnostics };
  }

  let resolved: ResolvedPluginSourceRoot | null = null;
  try {
    resolved = await resolvePluginSourceRoot({
      entry,
      marketplace: input.marketplace,
      storageRoot: input.storageRoot,
    });
    const read = readComponentsAtRoot({
      diagnostics,
      entry,
      marketplace: input.marketplace,
      rootPath: resolved.path,
    });
    return {
      components: read.components,
      diagnostics,
      ...(read.metadata ? { metadata: read.metadata } : {}),
    };
  } catch (error) {
    diagnostics.push(toValidationDiagnostic(error, pluginId));
    return { components: [], diagnostics };
  } finally {
    await cleanupPluginSourceBestEffort(resolved?.cleanup);
  }
}

/** Read the root catalogue manifest (Failure by null Lower), then submit to the purest lift list the component name+The description. */
export function readComponentsAtRoot(input: {
  diagnostics: PluginValidationDiagnostic[];
  entry?: PluginMarketplaceEntry;
  marketplace: string;
  rootPath: string;
}): { components: PluginComponentGroup[]; metadata?: PluginManifestDisplayMetadata } {
  let loadedManifest: { manifest: PluginManifest; manifestPath?: string } | null = null;
  try {
    loadedManifest = input.entry
      ? readPluginManifestFromRoot(input.rootPath, input.entry)
      : readPluginManifestFromRoot(
          input.rootPath,
          { name: "__describe__", raw: {} },
          { synthesizeFromEntry: false },
        );
  } catch {
    // manifest Analysis failure is not fatal: the components can still be scanned according to the default directory agreed.
    loadedManifest = null;
  }
  const loaded = loadedManifest
    ? {
        id: `${loadedManifest.manifest.name}@${input.marketplace}`,
        manifest: loadedManifest.manifest,
        manifestPath: loadedManifest.manifestPath ?? input.rootPath,
        marketplace: input.marketplace,
        rootPath: input.rootPath,
        source: "cache" as const,
      }
    : undefined;
  const components = enumeratePluginComponents(input.rootPath, loadedManifest?.manifest ?? null, {
    diagnostics: input.diagnostics as PluginDiagnostic[],
    ...(loaded ? { loaded } : {}),
  });
  const metadata = loadedManifest ? toManifestDisplayMetadata(loadedManifest.manifest) : undefined;
  return { components, ...(metadata ? { metadata } : {}) };
}

/** to extract plugin.json Rico shows the return field; no one is back when undefined. */
export function toManifestDisplayMetadata(
  manifest: PluginManifest,
): PluginManifestDisplayMetadata | undefined {
  const author = normalizeAuthorValue(manifest.author);
  const homepage =
    typeof manifest.homepage === "string" && manifest.homepage.trim().length > 0
      ? manifest.homepage
      : undefined;
  const metadata: PluginManifestDisplayMetadata = {
    ...(author?.name ? { author: author.name } : {}),
    ...(author?.url ? { authorUrl: author.url } : {}),
    ...(homepage ? { homepage } : {}),
    ...(manifest.version ? { version: manifest.version } : {}),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}
