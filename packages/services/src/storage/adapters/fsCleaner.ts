/**
 * Cleanup executor: candidate lists (referenced / uncommitted, two scopes) and unbounded.
 * After deletion, remove empty directories from the bottom up, but preserve keepDirectories (category top-level directories) to avoid re-running mkdir.
 */
import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { FsCleanerPort, StorageDeleteResult } from "../app/ports.js";
import type { StorageCleanCandidate } from "../domain/cleanPlan.js";
import { isUnchangedSincePreview } from "../domain/cleanupPlan.js";
import type { StorageCleanScope } from "../domain/storageCatalog.js";
import { normalizeStorageRelativePath } from "../domain/storageCatalog.js";
import { walkStorageRoot } from "./fsWalker.js";

const DELETE_CONCURRENCY = 8;

function isOutsideRoot(rootPath: string, absolutePath: string): boolean {
  const back = relative(rootPath, absolutePath);
  return back.startsWith("..") || back.split(sep).includes("..");
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "UNKNOWN";
}

async function listShallow(rootPath: string, prefix: string): Promise<StorageCleanCandidate[]> {
  const directoryPath = join(rootPath, prefix);
  let names: string[];
  try {
    names = await readdir(directoryPath);
  } catch {
    return [];
  }
  const candidates: StorageCleanCandidate[] = [];
  for (const name of names) {
    try {
      const stats = await lstat(join(directoryPath, name));
      if (!stats.isFile()) continue;
      candidates.push({
        relativePath: `${prefix}/${name}`,
        bytes: stats.size,
        mtimeMs: stats.mtimeMs,
      });
    } catch {
      // The files that have been deleted during the recording can be passed
    }
  }
  return candidates;
}

async function listRecursive(rootPath: string, prefix: string): Promise<StorageCleanCandidate[]> {
  const candidates: StorageCleanCandidate[] = [];
  await walkStorageRoot({
    rootPath: join(rootPath, prefix),
    onEntry: (entry) =>
      candidates.push({ ...entry, relativePath: `${prefix}/${entry.relativePath}` }),
  });
  return candidates;
}

async function pruneEmptyParents(
  rootPath: string,
  deletedRelativePaths: string[],
  keepDirectories: Set<string>,
): Promise<void> {
  // First to deal with the deepest directory, the father’s directory has the opportunity to be empty.
  const directories = new Set<string>();
  for (const path of deletedRelativePaths) {
    let current = dirname(path);
    while (current && current !== "." && !keepDirectories.has(current)) {
      directories.add(current);
      current = dirname(current);
    }
  }
  const ordered = [...directories].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const directory of ordered) {
    await rmdir(join(rootPath, directory)).catch(() => {});
  }
}

export function createFsStorageCleaner(): FsCleanerPort {
  return {
    async listCandidates(rootPath: string, scopes: StorageCleanScope[]) {
      const lists = await Promise.all(
        scopes.map((scope) =>
          scope.recursive
            ? listRecursive(rootPath, scope.prefix)
            : listShallow(rootPath, scope.prefix),
        ),
      );
      // It is possible that the scope and the scope of non-reference may be overlaped ( cli/db/backup and cli/db), Weight according to the path.
      const byPath = new Map<string, StorageCleanCandidate>();
      for (const candidate of lists.flat()) {
        byPath.set(normalizeStorageRelativePath(candidate.relativePath), candidate);
      }
      return [...byPath.values()];
    },

    async deleteFiles(rootPath, targets, options): Promise<StorageDeleteResult> {
      const result: StorageDeleteResult = { deletedCount: 0, freedBytes: 0, failures: [] };
      const deleted: string[] = [];
      const queue = [...targets];
      const worker = async () => {
        for (let target = queue.shift(); target; target = queue.shift()) {
          const relativePath = normalizeStorageRelativePath(target.relativePath);
          const absolutePath = join(rootPath, relativePath);
          const back = relative(rootPath, absolutePath);
          if (back.startsWith("..") || back.split(sep).includes("..")) {
            result.failures.push({ path: relativePath, code: "EOUTSIDE" });
            continue;
          }
          try {
            await rm(absolutePath, { force: false });
            result.deletedCount += 1;
            result.freedBytes += target.bytes;
            deleted.push(relativePath);
          } catch (error) {
            result.failures.push({ path: relativePath, code: errorCode(error) });
          }
        }
      };
      await Promise.all(Array.from({ length: DELETE_CONCURRENCY }, worker));
      await pruneEmptyParents(rootPath, deleted, new Set(options.keepDirectories));
      return result;
    },

    async deleteFilesIfUnchanged(rootPath, targets, options) {
      const deleted: string[] = [];
      for (const target of targets) {
        if (options.signal.aborted) break;
        const relativePath = normalizeStorageRelativePath(target.relativePath);
        const absolutePath = join(rootPath, relativePath);
        if (isOutsideRoot(rootPath, absolutePath)) {
          options.onItem("failed", target, { path: relativePath, code: "EOUTSIDE" });
          continue;
        }
        // Re-check just before deleting: a file that grew, was replaced or touched since the preview is in use.
        const stats = await lstat(absolutePath).catch(() => null);
        const current = stats?.isFile() ? { bytes: stats.size, mtimeMs: stats.mtimeMs } : null;
        if (!isUnchangedSincePreview(target, current)) {
          options.onItem("skipped", target);
          continue;
        }
        try {
          await rm(absolutePath, { force: false });
          deleted.push(relativePath);
          options.onItem("deleted", target);
        } catch (error) {
          options.onItem("failed", target, { path: relativePath, code: errorCode(error) });
        }
      }
      await pruneEmptyParents(rootPath, deleted, new Set(options.keepDirectories));
    },
  };
}
