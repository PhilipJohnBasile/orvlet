import { copyFile, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  GitCheckpointConflict,
  GitCheckpointDiff,
  GitCheckpointMeta,
  GitCheckpointRestoreResult,
} from "@orvlet/shared";
import { getGitCheckpointIndexRootDir } from "../../paths.js";
import { toWorkspaceRelativeGitPath } from "../config.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../providers/gitCommandProvider.js";
import { createGitCliRepo, type GitCliRepo } from "./gitCliRepo.js";
import {
  buildAffectedRepoPaths,
  buildCheckpointEnv,
  getCheckpointRefName,
  getWorkspacePathspec,
  mergeCheckpointDiff,
  normalizeAffectedRepoPath,
  parseLsTree,
  parseNameStatus,
  parseNumstat,
  removeFileIfExists,
  toAbsolutePath,
} from "./gitCheckpointHelpers.js";
import { ensureGitCommandSucceeded } from "./gitCliHelpers.js";

interface GitCheckpointRepo {
  createCheckpoint(params: {
    workspacePath: string;
    checkpointId: string;
  }): Promise<GitCheckpointMeta>;
  diffCheckpoints(params: {
    workspacePath: string;
    from: GitCheckpointMeta;
    to: GitCheckpointMeta;
  }): Promise<GitCheckpointDiff>;
  restoreBetweenCheckpoints(params: {
    workspacePath: string;
    from: GitCheckpointMeta;
    to: GitCheckpointMeta;
    force?: boolean;
  }): Promise<GitCheckpointRestoreResult>;
  deleteCheckpoint(params: { workspacePath: string; checkpoint: GitCheckpointMeta }): Promise<void>;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export function createGitCheckpointRepo(options?: {
  commandProvider?: GitCommandProvider;
  gitRepo?: Pick<GitCliRepo, "resolveRepository">;
}): GitCheckpointRepo {
  const commandProvider = options?.commandProvider ?? createGitCommandProvider();
  const gitRepo = options?.gitRepo ?? createGitCliRepo({ commandProvider });

  async function ensureRepository(
    workspacePath: string,
  ): Promise<Awaited<ReturnType<typeof gitRepo.resolveRepository>>> {
    // All checkpoint operations must be built on the condition that the "current" workspace matches a real Git repository.
    // Here we unify storage parsing and capacity pre-checks, so the different methods don't each judge on their own and cause incorrect literal disconnects.
    const resolution = await gitRepo.resolveRepository(workspacePath);
    if (!resolution.isGitAvailable) {
      throw new Error("Git binary is not available in the current environment.");
    }
    if (!resolution.isRepository) {
      throw new Error("Workspace is not inside a Git repository.");
    }
    return resolution;
  }

  async function computeCheckpointDiff(params: {
    workspacePath: string;
    from: GitCheckpointMeta;
    to: GitCheckpointMeta;
  }): Promise<GitCheckpointDiff> {
    // Diffs between checkpoints are computed only within the current workspace scope, not the entire repository.
    // This way, when a monorepo subscription is enabled, restore / summary / conflict detection naturally stay within the current workspace boundary.
    const resolution = await ensureRepository(params.workspacePath);
    const pathspec = getWorkspacePathspec(resolution.workspaceInRepoPath);
    const [nameStatusResult, numstatResult] = await Promise.all([
      commandProvider.run({
        trust: "internal-write",
        cwd: resolution.repoRoot,
        args: [
          "diff",
          "--name-status",
          "--find-renames",
          "-z",
          params.from.commitOid,
          params.to.commitOid,
          "--",
          pathspec,
        ],
      }),
      commandProvider.run({
        trust: "internal-write",
        cwd: resolution.repoRoot,
        args: [
          "diff",
          "--numstat",
          "--find-renames",
          "-z",
          params.from.commitOid,
          params.to.commitOid,
          "--",
          pathspec,
        ],
      }),
    ]);
    ensureGitCommandSucceeded("git diff --name-status checkpoint", nameStatusResult);
    ensureGitCommandSucceeded("git diff --numstat checkpoint", numstatResult);

    // name-status determines "which files changed and how", while numstat provides added/removed line statistics.
    // Both are combined for the upper-layer checkpoint diff, not as raw Git text output.
    return mergeCheckpointDiff({
      repoRoot: resolution.repoRoot,
      workspaceInRepoPath: resolution.workspaceInRepoPath,
      fromCheckpointId: params.from.checkpointId,
      toCheckpointId: params.to.checkpointId,
      nameStatusEntries: parseNameStatus(nameStatusResult.stdout),
      numstat: parseNumstat(numstatResult.stdout),
    });
  }

  async function collectWorkspaceConflicts(params: {
    repoRoot: string;
    workspaceInRepoPath: string;
    from: GitCheckpointMeta;
    affectedRepoPaths: string[];
  }): Promise<GitCheckpointConflict[]> {
    if (params.affectedRepoPaths.length === 0) {
      return [];
    }

    // Conflict detection does not determine whether the whole workspace is dirty; instead, it checks the paths that restore will touch,
    // The current on-disk state remains the same as the caller declared via fromCheckpoint.
    // Only this way can the underlying capability keep working safely when there are no changes, without making the entire repository unrecoverable.
    const treeResult = await commandProvider.run({
        trust: "internal-write",
      cwd: params.repoRoot,
      args: ["ls-tree", "-r", "-z", params.from.commitOid, "--", ...params.affectedRepoPaths],
    });
    ensureGitCommandSucceeded("git ls-tree checkpoint paths", treeResult);
    const treeEntries = parseLsTree(treeResult.stdout);

    const conflicts: GitCheckpointConflict[] = [];
    for (const repoRelativePath of params.affectedRepoPaths) {
      const absolutePath = toAbsolutePath(params.repoRoot, repoRelativePath);
      const expectedEntry = treeEntries.get(repoRelativePath);

      if (!expectedEntry) {
        // If fromCheckpoint has no path, that means it should not exist on disk at the baseline.
        // If it exists now, the user or another process added the file after the checkpoint, which falls under risk coverage.
        if (!(await pathExists(absolutePath))) {
          continue;
        }
        conflicts.push({
          path: absolutePath,
          repoRelativePath,
          workspaceRelativePath: toWorkspaceRelativeGitPath(
            repoRelativePath,
            params.workspaceInRepoPath,
          ),
          reason: "unexpected-file-in-worktree",
        });
        continue;
      }

      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(absolutePath);
      } catch {
        // The file is required by fromCheckpoint but no longer exists on disk; if restore writes it back directly,
        // It would mask real user actions around "why the file disappeared", so report conflicts clearly first.
        conflicts.push({
          path: absolutePath,
          repoRelativePath,
          workspaceRelativePath: toWorkspaceRelativeGitPath(
            repoRelativePath,
            params.workspaceInRepoPath,
          ),
          reason: "missing-in-worktree",
        });
        continue;
      }

      const expectsSymlink = expectedEntry.mode === "120000";
      if (stats.isDirectory() || (expectsSymlink && !stats.isSymbolicLink())) {
        // Currently only file states that Git can express are handled; if the checkpoint expects a file or symlink,
        // If the disk entry is now a directory or another type, restoring directly is likely to cause errors, so it is handled according to the conflict type.
        conflicts.push({
          path: absolutePath,
          repoRelativePath,
          workspaceRelativePath: toWorkspaceRelativeGitPath(
            repoRelativePath,
            params.workspaceInRepoPath,
          ),
          reason: "type-mismatch",
        });
        continue;
      }

      const hashResult = await commandProvider.run({
        trust: "internal-write",
        cwd: params.repoRoot,
        args: ["hash-object", "--no-filters", absolutePath],
      });
      ensureGitCommandSucceeded("git hash-object checkpoint verify", hashResult);
      if (hashResult.stdout.trim() === expectedEntry.objectId) {
        continue;
      }

      // This is not a comparison of time, size, or weak signals, but a direct comparison of blob hashes.
      // Only when the content is fully consistent is it considered that "the current disk is still on the fromCheckpoint line".
      conflicts.push({
        path: absolutePath,
        repoRelativePath,
        workspaceRelativePath: toWorkspaceRelativeGitPath(
          repoRelativePath,
          params.workspaceInRepoPath,
        ),
        reason: "content-mismatch",
      });
    }

    const deduped = new Map<string, GitCheckpointConflict>();
    for (const conflict of conflicts) {
      deduped.set(conflict.repoRelativePath, conflict);
    }
    return [...deduped.values()];
  }

  return {
    /**
     * Creating an unchanged workspace The document is fast.
     *
     * The whole process:
     * 1. Analysis workspace The corresponding Git The warehouse and scope
     * 2. Use of temporary GIT_INDEX_FILE The current collection live worktree state
     * 3. through write-tree / commit-tree Create an internal hiding commit
     * 4. using hidden ref Hang this commit, to prevent Git GC Clean up in advance
     * 5. return manifest Required information
     *
     * The key limitations:
     * - Do not contaminate the user index
     * - Not generating users visible branches or ordinary commit
     * - scope Always follow the present workspace, Not the whole repo No Difference in Photo
     */
    async createCheckpoint(params) {
      const resolution = await ensureRepository(params.workspacePath);
      const refName = getCheckpointRefName(params.workspacePath, params.checkpointId);
      const tempIndexRootDir = getGitCheckpointIndexRootDir();
      await mkdir(tempIndexRootDir, { recursive: true });
      const tempIndexDir = await mkdtemp(resolve(tempIndexRootDir, "index-"));
      const tempIndexPath = resolve(tempIndexDir, "index");
      const env = buildCheckpointEnv(tempIndexPath);
      const pathspec = getWorkspacePathspec(resolution.workspaceInRepoPath);

      try {
        // Temporary Preheat index: Priority Copy User Reality index, to lower read-tree HEAD, The worst is back index.
        // The background: empty index down git add -A will be right workspace The full amount of documents open/read/hash and write object store,
        // in Windows + Defender Environmental documents expenditure is increased 5-15ms, The store is easily broken 15s over time.
        // Repeated users index of stat cache After not changing the document stat-match The fast path, directly over the reading and writing objects,
        // Mac/Linux The same benefit (the large warehouse add from a few seconds to a sub-second) and finally tree by worktree Decide, the word is completely equal to the price.
        // using rev-parse --git-path index Analysis is real index Route and compatibility worktree / submodule The scene.
        const indexPathResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: ["rev-parse", "--git-path", "index"],
        });
        let primed = false;
        if (indexPathResult.exitCode === 0) {
          const indexRelPath = indexPathResult.stdout.trim();
          if (indexRelPath.length > 0) {
            const userIndexPath = resolve(resolution.repoRoot, indexRelPath);
            try {
              await copyFile(userIndexPath, tempIndexPath);
              primed = true;
            } catch {
              // user index There is no (only) init The empty warehouse) or no authorization, lower-level treatment.
            }
          }
        }
        if (!primed) {
          // No copying index At the time, use HEAD tree Filled temporary index, At least let the tracked documents go hash-match The path.
          // HEAD When there is no (new warehouse) read-tree It will fail, allowing the silence to fall back to the empty index.
          const readTreeResult = await commandProvider.run({
        trust: "internal-write",
            cwd: resolution.repoRoot,
            args: ["read-tree", "HEAD"],
            env,
          });
          if (readTreeResult.exitCode === 0) {
            primed = true;
          }
        }

        // Core implementation: with temporary GIT_INDEX_FILE Take the present workspace of live The state is hidden commit,
        // This can be reused Git The object storage capacity, and does not contaminate the user’s real index / staged The state.
        const addResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: ["add", "-A", "--", pathspec],
          env,
        });
        ensureGitCommandSucceeded("git add checkpoint", addResult);

        // The temporary index The current has been collected workspace scope The next step is to freeze it tree object.
        const treeResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: ["write-tree"],
          env,
        });
        ensureGitCommandSucceeded("git write-tree checkpoint", treeResult);

        // checkpoint No need for user access branch History, but Git object There must be a stable point.
        // It is created inside commit, Again by followers hidden ref indicate to it.
        const commitResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: [
            "commit-tree",
            treeResult.stdout.trim(),
            "-m",
            `orvlet checkpoint ${params.checkpointId}`,
          ],
          env,
        });
        ensureGitCommandSucceeded("git commit-tree checkpoint", commitResult);
        const commitOid = commitResult.stdout.trim();

        // Hidden ref provides a durable reference to the checkpoint commit:
        // 1. Prevents git garbage collection from pruning the commit object
        // 2. Enables subsequent diff / restore / delete operations to locate the commit by refName
        const updateRefResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: ["update-ref", refName, commitOid],
        });
        ensureGitCommandSucceeded("git update-ref checkpoint", updateRefResult);

        return {
          checkpointId: params.checkpointId,
          workspacePath: params.workspacePath,
          repoRoot: resolution.repoRoot,
          workspaceInRepoPath: resolution.workspaceInRepoPath,
          createdAt: Date.now(),
          refName,
          commitOid,
          scope: "workspace",
        };
      } finally {
        // Clean up temporary index directory to avoid leaking files into the host environment.
        await rm(tempIndexDir, { recursive: true, force: true });
      }
    },

    /**
     * Compares two checkpoints within the current workspace scope.
     * Answers: "What files changed in this workspace between fromCheckpoint and toCheckpoint?"
     * Pure read operation with no side effects.
     */
    async diffCheckpoints(params) {
      return await computeCheckpointDiff(params);
    },

    /**
     * Safely restores the active workspace from fromCheckpoint back to toCheckpoint.
     *
     * Core checkout method: restores working tree to target checkpoint commit
     * using a three-way comparison:
     * - Calling party declares: the current disk should remain on fromCheckpoint
     * - Real goal: want to restore the file status to toCheckpoint
     * - Current reality: the disk may have been changed by the user or other processes
     *
     * Therefore, the execution order is:
     * 1. First counting from -> to The influenced path
     * 2. Check if these routes are still equal fromCheckpoint
     * 3. The conflict returns, not directly covered
     * 4. No conflict or force=true And then, again toCheckpoint The content is written back worktree
     * 5. Finally, re-calculate to make sure that the real disk has been equal after recovery toCheckpoint
     */
    async restoreBetweenCheckpoints(params) {
      const resolution = await ensureRepository(params.workspacePath);
      const diff = await computeCheckpointDiff({
        workspacePath: params.workspacePath,
        from: params.from,
        to: params.to,
      });
      // diff There may be both the current path and there may be rename The Old Road.
      // The unification is overlaped to the end of the impact path The set, the conflict detection and deletion logic behind work according to this set.
      const affectedRepoPaths = buildAffectedRepoPaths(diff.files).map((path) =>
        normalizeAffectedRepoPath(resolution.repoRoot, path),
      );

      if (affectedRepoPaths.length === 0) {
        return {
          success: true,
          restoredPaths: [],
        };
      }

      const conflicts = await collectWorkspaceConflicts({
        repoRoot: resolution.repoRoot,
        workspaceInRepoPath: resolution.workspaceInRepoPath,
        from: params.from,
        affectedRepoPaths,
      });
      if (conflicts.length > 0 && params.force !== true) {
        // Under the default mode, once the corresponding route has been disconnected fromCheckpoint, I refused to write.
        // This allows the upper layer to throw conflict information to the user, rather than the bottom layer to secretly cover their new changes.
        return {
          success: false,
          conflicts,
        };
      }

      const restoreRepoPaths = diff.files
        .filter((file) => file.kind !== "deleted")
        .map((file) => file.repoRelativePath);
      if (restoreRepoPaths.length > 0) {
        // restore only touches the worktree without altering the actual index.
        // Instead of secretly changing the destructive operations of the user’s temporary storage area.
        const restoreResult = await commandProvider.run({
        trust: "internal-write",
          cwd: resolution.repoRoot,
          args: [
            "restore",
            `--source=${params.to.commitOid}`,
            "--worktree",
            "--",
            ...restoreRepoPaths,
          ],
        });
        ensureGitCommandSucceeded("git restore checkpoint", restoreResult);
      }

      const deleteAbsolutePaths = new Set<string>();
      for (const file of diff.files) {
        if (file.kind === "deleted") {
          // toCheckpoint No longer include these routes restore Then we need to take live worktree The remaining entity is removed.
          deleteAbsolutePaths.add(file.path);
          continue;
        }
        if (file.kind === "renamed" && file.originalPath) {
          // rename in the scene, git restore It will only restore the content of the new route;
          // Cleanly remove obsolete files to prevent old and new files from coexisting.
          deleteAbsolutePaths.add(file.originalPath);
        }
      }
      for (const path of deleteAbsolutePaths) {
        await removeFileIfExists(path);
      }

      const verifyConflicts = await collectWorkspaceConflicts({
        repoRoot: resolution.repoRoot,
        workspaceInRepoPath: resolution.workspaceInRepoPath,
        from: params.to,
        affectedRepoPaths,
      });
      if (verifyConflicts.length > 0) {
        // There should no longer be a deviation here in theory; if there is, explain restore The process does not really bring the disk to the target state,
        // Continue to go back to the top success It will only solidify the error state, so directly throw the mistake so that the caller perceives abnormality.
        throw new Error("Checkpoint restore verification failed.");
      }

      return {
        success: true,
        restoredPaths: diff.files.map((file) => file.path),
      };
    },

    /**
     * Remove one checkpoint of Git and citation.
     *
     * It is only responsible for deletion hidden ref; manifest Removing from the top store/service and completed.
     * This way repo The level focuses on Git the object of management, store The layer focuses on local metadata file management, and the responsibilities are clearer.
     */
    async deleteCheckpoint(params) {
      const resolution = await ensureRepository(params.workspacePath);
      const deleteRefResult = await commandProvider.run({
        trust: "internal-write",
        cwd: resolution.repoRoot,
        args: ["update-ref", "-d", params.checkpoint.refName],
      });
      ensureGitCommandSucceeded("git update-ref -d checkpoint", deleteRefResult, [0, 1]);
    },
  };
}

export type { GitCheckpointRepo };
