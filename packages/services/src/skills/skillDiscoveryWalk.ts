import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_SKILL_SCAN_DEPTH,
  SKILL_FILE_NAME,
  shouldWalkSkillDirectoryEntry,
} from "@orvlet/shared";

// The scanning strategy comes from @orvlet/shared so the table (the package) and the agent side (@orvlet/adapters) share it,
// To avoid a conflict between the two ends over "which directory to enter", we branch here while keeping both import paths unchanged.
export {
  MAX_SKILL_SCAN_DEPTH,
  SKILL_FILE_NAME,
  SKILL_SCAN_EXCLUDED_DIRECTORY_NAMES,
  shouldWalkSkillDirectoryEntry,
} from "@orvlet/shared";

interface WalkSkillMarkdownOptions {
  /** readdir / stat failures are rethrown; non-rethrown failures silently skip the directory, and the caller collects diagnostics on request. */
  onError?: (path: string, error: unknown) => void;
}

/**
 * Traverse from the root directory depth-first, producing the absolute path of each SKILL.md.
 *
 * Per the @orvlet/shared scan-strategy constraints:
 * - skip the contents listed by node_modules and the outer .system (dot) directory;
 * - maximum depth (MAX_SKILL_SCAN_DEPTH) stops overly deep directory chains;
 * - only resolve realpath for symlinked directories, avoiding repeated or unlimited scans from Windows junctions / loops;
 *   ordinary directory trees are not walked, so no extra realpath calls are needed.
 *
 */
export async function* walkSkillMarkdownPaths(
  rootPath: string,
  options: WalkSkillMarkdownOptions = {},
): AsyncGenerator<string> {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }];
  const visitedSymlinkTargets = new Set<string>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    const { dir, depth } = current;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      options.onError?.(dir, error);
      continue;
    }

    let hasSkillFile = false;
    const childDirectories: string[] = [];
    const childSymlinks: string[] = [];
    for (const entry of entries) {
      // A regular file, or a symlink pointing to one, named SKILL.md is considered a skill definition.
      if (entry.name === SKILL_FILE_NAME && !entry.isDirectory()) {
        hasSkillFile = true;
        continue;
      }
      if (!shouldWalkSkillDirectoryEntry(entry.name)) {
        continue;
      }
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        childDirectories.push(entryPath);
      } else if (entry.isSymbolicLink()) {
        childSymlinks.push(entryPath);
      }
    }

    if (hasSkillFile) {
      yield join(dir, SKILL_FILE_NAME);
    }

    if (depth >= MAX_SKILL_SCAN_DEPTH) {
      continue;
    }

    for (const childDirectory of childDirectories) {
      stack.push({ dir: childDirectory, depth: depth + 1 });
    }

    // Symlink directory: first confirm it points to a directory, then resolve realpath, avoiding junctions / repeated or unlimited scans.
    for (const childSymlink of childSymlinks) {
      let targetStat;
      try {
        targetStat = await stat(childSymlink);
      } catch (error) {
        options.onError?.(childSymlink, error);
        continue;
      }
      if (!targetStat.isDirectory()) {
        continue;
      }
      const canonical = await realpath(childSymlink).catch(() => childSymlink);
      if (visitedSymlinkTargets.has(canonical)) {
        continue;
      }
      visitedSymlinkTargets.add(canonical);
      stack.push({ dir: childSymlink, depth: depth + 1 });
    }
  }
}
