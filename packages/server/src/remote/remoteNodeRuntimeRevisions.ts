/**
 * Content-addressed storage for the pinned Node.js runtimes of remote hosts (row 2286,
 * specs/ssh-remote-workspaces.md, "Node.js runtime on demand"): one directory per manifest digest
 * under `node/.revisions/<sha256>` and a `node/<version>/<platform>` symbolic link for each name.
 *
 * Two revisions coexist; removing one deletes only its own directory and the links that point at it.
 * Kept apart from the download/cache code so neither module passes the file-length limit.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readlink, rename, rm, symlink, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface CachedRuntimeRecord {
  schemaVersion: 1;
  version: string;
  platform: string;
  url: string;
  archiveSha256: string;
  binarySha256: string;
  installedAt: string;
}

export const RUNTIME_REVISIONS_DIR = ".revisions";

/** Directory of one content-addressed runtime revision. */
export function remoteNodeRuntimeRevisionDir(cacheDir: string, digest: string): string {
  return join(cacheDir, "node", RUNTIME_REVISIONS_DIR, digest);
}

/** The stable digest of a runtime manifest: version, platform and pinned hashes, not install time or source URL. */
export function remoteNodeRuntimeManifestDigest(
  record: Pick<CachedRuntimeRecord, "schemaVersion" | "version" | "platform" | "archiveSha256" | "binarySha256">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: record.schemaVersion,
        version: record.version,
        platform: record.platform,
        archiveSha256: record.archiveSha256,
        binarySha256: record.binarySha256,
      }) + "\n",
    )
    .digest("hex");
}

export function recordDigest(record: CachedRuntimeRecord): string {
  return remoteNodeRuntimeManifestDigest(record);
}

/** The revision digest a link points at, or null when `path` is not a link into the revisions folder. */
async function linkDigest(path: string): Promise<string | null> {
  try {
    const stats = await lstat(path);
    if (!stats.isSymbolicLink()) return null;
    const target = resolve(path, "..", await readlink(path));
    const marker = `${RUNTIME_REVISIONS_DIR}/`;
    const index = target.lastIndexOf(marker);
    return index < 0 ? null : target.slice(index + marker.length);
  } catch {
    return null;
  }
}

/** Removes an empty revisions folder (the cache may look empty after its last revision goes). */
async function removeEmptyRevisionsDir(cacheDir: string): Promise<void> {
  const root = join(cacheDir, "node");
  const revisions = join(root, RUNTIME_REVISIONS_DIR);
  try {
    if ((await readdir(revisions)).length === 0) await rm(revisions, { recursive: true, force: true });
  } catch {
    // Missing or already gone.
  }
}

/** Deletes one revision directory and every version/platform link that points at it; other revisions stay. */
export async function removeRemoteNodeRuntimeRevision(cacheDir: string, digest: string): Promise<void> {
  const root = join(cacheDir, "node");
  let versions: string[] = [];
  try {
    versions = await readdir(root);
  } catch {
    return;
  }
  for (const version of versions) {
    if (version === RUNTIME_REVISIONS_DIR) continue;
    let platforms: string[] = [];
    try {
      platforms = await readdir(join(root, version));
    } catch {
      continue;
    }
    for (const platform of platforms) {
      const link = join(root, version, platform);
      if ((await linkDigest(link)) === digest) await unlink(link).catch(() => undefined);
    }
    try {
      if ((await readdir(join(root, version))).length === 0) await rm(join(root, version), { recursive: true, force: true });
    } catch {
      // Already gone.
    }
  }
  await rm(remoteNodeRuntimeRevisionDir(cacheDir, digest), { recursive: true, force: true });
  await removeEmptyRevisionsDir(cacheDir);
}

/** A version/platform name link that points at one content-addressed revision. */
export async function linkRuntimeRevision(
  cacheDir: string,
  version: string,
  platform: string,
  digest: string,
): Promise<string> {
  const versionDir = join(cacheDir, "node", version);
  await mkdir(versionDir, { recursive: true });
  const link = join(versionDir, platform);
  const temporary = join(versionDir, `.link-${platform}-${randomUUID()}`);
  await symlink(join("..", RUNTIME_REVISIONS_DIR, digest), temporary);
  const existing = await lstat(link).catch(() => null);
  if (existing?.isDirectory()) await rm(link, { recursive: true, force: true });
  try {
    await rename(temporary, link);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return link;
}

/**
 * Moves a verified pre-row-2286 `<version>/<platform>` folder into the revisions store and replaces it
 * with a link. Losing the race to an identical revision discards only the duplicate folder.
 */
export async function migrateRuntimeRevision(
  cacheDir: string,
  dir: string,
  version: string,
  platform: string,
  digest: string,
): Promise<void> {
  const revision = remoteNodeRuntimeRevisionDir(cacheDir, digest);
  await mkdir(join(cacheDir, "node", RUNTIME_REVISIONS_DIR), { recursive: true, mode: 0o700 });
  try {
    await rename(dir, revision);
  } catch {
    await rm(dir, { recursive: true, force: true });
  }
  await linkRuntimeRevision(cacheDir, version, platform, digest);
}

/** Removes a cache path: a link removes its revision, a legacy folder is removed directly. */
export async function removeCachedRuntimeAt(cacheDir: string, dir: string): Promise<void> {
  const digest = await linkDigest(dir);
  if (digest) await removeRemoteNodeRuntimeRevision(cacheDir, digest);
  else await rm(dir, { recursive: true, force: true });
}
