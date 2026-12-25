// A record of every file in a repository, ignored ones included, for `orvlet migrate`'s checks
// (specs/multi-repo-migration-pipeline.md, "Checks"): comparing the record before and after the
// agent turn tells whether the agent changed anything a check may run, and comparing it before and
// after the check tells which files the check itself changed.
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";

/** More entries than this and the repository is treated as changed (fail closed). */
export const SNAPSHOT_MAX_ENTRIES = 200_000;

export interface RepositorySnapshot {
  /** Repository-relative path (with `/`) → a stamp of type, size, inode, mode, times and link target. */
  entries: Map<string, string>;
  /** The walk stopped at SNAPSHOT_MAX_ENTRIES; the record is incomplete. */
  truncated: boolean;
}

/**
 * Records every file and symbolic link below `repo`, except `.git` folders and files. The change time
 * is part of the stamp: an ordinary process cannot set it, so an edit that restores the
 * modification time is still seen.
 */
export async function snapshotRepository(repo: string): Promise<RepositorySnapshot> {
  const entries = new Map<string, string>();
  const pending: string[] = [""];
  while (pending.length > 0) {
    const relativeFolder = pending.pop()!;
    const folder = relativeFolder ? join(repo, relativeFolder) : repo;
    const children = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (child.name === ".git") continue;
      const path = relativeFolder ? `${relativeFolder}/${child.name}` : child.name;
      if (child.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (entries.size >= SNAPSHOT_MAX_ENTRIES) return { entries, truncated: true };
      const full = join(repo, path);
      const info = await lstat(full, { bigint: true }).catch(() => null);
      if (!info) continue;
      const target = info.isSymbolicLink() ? await readlink(full).catch(() => "?") : "";
      const kind = info.isSymbolicLink() ? "l" : info.isFile() ? "f" : "o";
      entries.set(path, `${kind}:${info.size}:${info.ino}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}:${target}`);
    }
  }
  return { entries, truncated: false };
}

/** Paths added, removed or changed between two records, sorted; null when either is incomplete. */
export function snapshotChanges(before: RepositorySnapshot, after: RepositorySnapshot): string[] | null {
  if (before.truncated || after.truncated) return null;
  const changed = new Set<string>();
  for (const [path, stamp] of after.entries) if (before.entries.get(path) !== stamp) changed.add(path);
  for (const path of before.entries.keys()) if (!after.entries.has(path)) changed.add(path);
  return [...changed].sort();
}
