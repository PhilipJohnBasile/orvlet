import { dirname } from "node:path";
import { directoryExists, isRecord, PluginPathEscapeError, resolveContainedPath, resolveInside } from "./helpers.js";
import { resolveZipPluginSource } from "./zip-source.js";
import type { PluginMarketplaceEntry, PluginMarketplaceManifest, ResolvedPluginSourceRoot } from "./marketplace-types.js";
import { DEFAULT_VERSION } from "./marketplace-policy.js";
import { throwIfPluginOperationAborted, getMarketplaceManifestPath, UnsupportedPluginSourceError, getPluginCacheDir } from "./marketplace-values.js";
import { readPluginSourceIdentityPin, readOptionalZipPluginSourceSha256, readRequiredPluginSourceString, readOptionalZipPluginSourcePath, readOptionalZipPluginSourceStripRoot, readPluginSourceHeaders, normalizeGitUrl } from "./marketplace-source-fields.js";
import { loadMarketplaceManifestSync } from "./marketplace-records.js";
import { resolveRepositoryPluginSource } from "./marketplace-git.js";

export async function resolvePluginSourceRoot(input: {
  entry: PluginMarketplaceEntry;
  manifest?: PluginMarketplaceManifest;
  marketplace: string;
  signal?: AbortSignal;
  sourceRoot?: string;
  storageRoot: string;
}): Promise<ResolvedPluginSourceRoot> {
  throwIfPluginOperationAborted(input.signal);
  const source = input.entry.source;
  const marketplaceDir =
    input.sourceRoot ?? dirname(getMarketplaceManifestPath(input.storageRoot, input.marketplace));
  const manifest =
    input.manifest ?? loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  const pluginBaseDir = resolveMarketplacePluginBaseDir(marketplaceDir, manifest);
  // Inbounded official Additional seed to marketplace.json when source Writing is naked kind The string
  // "filesystem"/"sea"(see bootstrap/app/bundled-plugins.ts writeOfficialMarketplace),
  // The logic falls down `typeof source === "string"` The branch, take "filesystem" When the relative route is analyzed
  // "Unsupported or missing plugin source: filesystem", The result is that the market details page does not include components on the built-in plugins.
  // These plugins have been dissolved cachePath (The absence of cache/<marketplace>/<name>/<version> It can be placed directly.
  if (source === "filesystem" || source === "sea") {
    const cachePath = input.entry.cachePath;
    if (cachePath && directoryExists(cachePath)) return { path: cachePath };
    const computed = getPluginCacheDir(
      input.storageRoot,
      input.marketplace,
      input.entry.name,
      input.entry.version ?? DEFAULT_VERSION,
    );
    if (directoryExists(computed)) return { path: computed };
    throw new Error(
      `Bundled plugin cache directory missing: ${input.entry.name}@${input.marketplace}`,
    );
  }
  // Security boundary (specs/plugin-sources.md): every local plugin path resolves strictly inside
  // the marketplace directory it came from. There is no fallback to the working directory or to an
  // absolute path, because a remote marketplace must never select a directory on this machine.
  if (typeof source === "string") {
    const local = resolveRelativePluginSource(marketplaceDir, pluginBaseDir, source);
    if (local) return { path: local };
    throw new Error(`Unsupported or missing plugin source: ${source}`);
  }
  if (isRecord(source)) {
    const sourceKind = typeof source.source === "string" ? source.source : "";
    if (sourceKind === "directory") {
      const rawPath = readRequiredPluginSourceString(source, "path", "directory path");
      const path = resolveMarketplaceContainedPath(marketplaceDir, rawPath);
      if (directoryExists(path)) return { path };
      throw new Error(`Plugin source directory does not exist: ${rawPath}`);
    }
    if (sourceKind === "github") {
      const repo = readRequiredPluginSourceString(source, "repo", "GitHub repo");
      const url = `https://github.com/${repo}.git`;
      return resolveRepositoryPluginSource({
        path: typeof source.path === "string" ? source.path : undefined,
        ref: typeof source.ref === "string" ? source.ref : undefined,
        signal: input.signal,
        sha: readPluginSourceIdentityPin(source),
        url,
      });
    }
    if (sourceKind === "git") {
      return resolveRepositoryPluginSource({
        path: typeof source.path === "string" ? source.path : undefined,
        ref: typeof source.ref === "string" ? source.ref : undefined,
        signal: input.signal,
        sha: readPluginSourceIdentityPin(source),
        url: readRequiredPluginSourceString(source, "url", "Git URL"),
      });
    }
    if (sourceKind === "url") {
      const url = readRequiredPluginSourceString(source, "url", "URL");
      const sourceType = typeof source.type === "string" ? source.type : "";
      if (sourceType === "zip") {
        return resolveZipPluginSource({
          headers: readPluginSourceHeaders(source),
          path: readOptionalZipPluginSourcePath(source),
          sha256: readOptionalZipPluginSourceSha256(source),
          signal: input.signal,
          stripRoot: readOptionalZipPluginSourceStripRoot(source),
          url,
        });
      }
      if (sourceType && sourceType !== "git") {
        throw new UnsupportedPluginSourceError(`url:${sourceType}`);
      }
      return resolveRepositoryPluginSource({
        path: typeof source.path === "string" ? source.path : undefined,
        ref: typeof source.ref === "string" ? source.ref : undefined,
        signal: input.signal,
        sha: readPluginSourceIdentityPin(source),
        url,
      });
    }
    if (sourceKind === "git-subdir") {
      return resolveRepositoryPluginSource({
        path: readRequiredPluginSourceString(source, "path", "git-subdir path"),
        ref: typeof source.ref === "string" ? source.ref : undefined,
        signal: input.signal,
        sha: readPluginSourceIdentityPin(source),
        url: normalizeGitUrl(readRequiredPluginSourceString(source, "url", "git-subdir URL")),
      });
    }
    if (sourceKind === "npm" || sourceKind === "pip") {
      throw new UnsupportedPluginSourceError(sourceKind);
    }
    // explicit object source The error cannot be reduced to marketplace In the directory of the same name, otherwise the error source will be installed.
    throw new Error(
      `Plugin source is invalid or unsupported for ${input.entry.name}@${input.marketplace}: ${sourceKind || "missing kind"}`,
    );
  }
  const localByName = resolveMarketplaceContainedPath(
    marketplaceDir,
    input.entry.name,
    pluginBaseDir,
  );
  if (directoryExists(localByName)) return { path: localByName };
  throw new Error(`Plugin source is not supported for ${input.entry.name}@${input.marketplace}`);
}

/**
 * Claude Code relative sources: `./path` and `.` resolve from the marketplace root, and
 * `metadata.pluginRoot` applies only to bare names. Catalogs written against the earlier Orvlet rule
 * (every string under pluginRoot) keep resolving through the second candidate. Every candidate must
 * stay inside the marketplace root; an escaping candidate fails the whole source.
 */
export function resolveRelativePluginSource(
  marketplaceDir: string,
  pluginBaseDir: string,
  source: string,
): string | null {
  const trimmed = source.trim();
  const rootRelative = trimmed === "." || trimmed.startsWith("./");
  // Strip only a leading `./` or a lone `.`; `../` must reach the containment check unchanged.
  const relativePath = rootRelative ? trimmed.replace(/^\.\/?/, "") : trimmed;
  const bases = rootRelative ? [marketplaceDir, pluginBaseDir] : [pluginBaseDir, marketplaceDir];
  for (const base of bases) {
    const candidate = resolveMarketplaceContainedPath(marketplaceDir, relativePath, base, trimmed);
    if (directoryExists(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves a plugin path from a marketplace entry inside `marketplaceDir` (lexically and after
 * realpath). Throws `PluginPathEscapeError` for absolute paths, `..` escapes and symbolic links that
 * leave the marketplace.
 */
export function resolveMarketplaceContainedPath(
  marketplaceDir: string,
  rawPath: string,
  basePath: string = marketplaceDir,
  displayPath: string = rawPath,
): string {
  const result = resolveContainedPath(marketplaceDir, rawPath, basePath);
  if (!result.ok) throw new PluginPathEscapeError(displayPath);
  return result.path;
}

export function resolveMarketplacePluginBaseDir(
  marketplaceDir: string,
  manifest: PluginMarketplaceManifest | null,
): string {
  const pluginRoot = manifest?.pluginRoot;
  if (!pluginRoot) return marketplaceDir;
  // resolveInside rejects pluginRoot values that leave the marketplace (lexically or via symlinks).
  const resolved = resolveInside(marketplaceDir, pluginRoot);
  return resolved && directoryExists(resolved) ? resolved : marketplaceDir;
}
