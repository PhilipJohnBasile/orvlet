/**
 * Repository Wiki change-only refresh planner (specs/repo-wiki.md, ledger row 1619 second
 * slice). Pure and deterministic: given the previous included-file content fingerprints and a
 * new file set, emit the minimal set of pages to rebuild. Building the pages themselves (and
 * deleting pages whose group vanished) remains the caller's job; no model is called.
 */
import {
  buildRepoWikiCatalog,
  REPO_WIKI_ARCHITECTURE_PAGE_ID,
  repoWikiGroupIdOf,
  type BuildRepoWikiCatalogOptions,
  type RepoWikiCatalog,
  type RepoWikiFile,
} from "./repo-wiki.js";

/** FNV-1a 64-bit fingerprint (change detection only, not a security hash). Pure: no node:crypto. */
export function repoWikiFileContentHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index) & 0xff);
    hash = (hash * prime) & mask;
    hash ^= BigInt((text.charCodeAt(index) >> 8) & 0xff);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Included path -> content fingerprint, under the same exclusions as the catalog.
 * A plain record with sorted keys so callers can persist it as JSON. */
export function repoWikiFileHashes(
  files: readonly RepoWikiFile[],
  options: BuildRepoWikiCatalogOptions = {},
): Record<string, string> {
  const catalog = buildRepoWikiCatalog(files, options);
  const included = new Set(catalog.groups.flatMap((group) => group.files));
  const hashes: Record<string, string> = {};
  for (const file of files) {
    if (included.has(file.path)) hashes[file.path] = repoWikiFileContentHash(file.text);
  }
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
}

export interface RepoWikiRefreshPlan {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
  /** Sorted page ids to rebuild: group ids owning a delta, plus `index` on structural change. */
  rebuildPageIds: string[];
  nextCatalog: RepoWikiCatalog;
  nextHashes: Record<string, string>;
}

/**
 * Classify the new file set against the previous included-file hashes. Excluded files never
 * cause a rebuild, and the plan is identical for any input order (all lists sorted).
 */
export function planRepoWikiRefresh(
  previousHashes: Readonly<Record<string, string>>,
  files: readonly RepoWikiFile[],
  options: BuildRepoWikiCatalogOptions = {},
): RepoWikiRefreshPlan {
  const nextCatalog = buildRepoWikiCatalog(files, options);
  const included = new Set(nextCatalog.groups.flatMap((group) => group.files));
  const nextHashes: Record<string, string> = {};
  for (const file of files) {
    if (included.has(file.path)) nextHashes[file.path] = repoWikiFileContentHash(file.text);
  }
  const sortedNext = Object.fromEntries(
    Object.entries(nextHashes).sort(([a], [b]) => a.localeCompare(b)),
  );
  const added: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [path, hash] of Object.entries(sortedNext)) {
    const previous = previousHashes[path];
    if (previous === undefined) added.push(path);
    else if (previous !== hash) changed.push(path);
    else unchanged.push(path);
  }
  const removed: string[] = [];
  for (const path of Object.keys(previousHashes)) {
    if (!(path in sortedNext)) removed.push(path);
  }
  added.sort();
  changed.sort();
  removed.sort();
  unchanged.sort();
  const rebuild = new Set<string>();
  for (const path of [...added, ...changed, ...removed]) rebuild.add(repoWikiGroupIdOf(path));
  if (added.length > 0 || removed.length > 0) rebuild.add("index");
  // The architecture overview scans every included file, so any change rebuilds it.
  if (rebuild.size > 0) rebuild.add(REPO_WIKI_ARCHITECTURE_PAGE_ID);
  return {
    added,
    changed,
    removed,
    unchanged,
    rebuildPageIds: [...rebuild].sort(),
    nextCatalog,
    nextHashes: sortedNext,
  };
}
