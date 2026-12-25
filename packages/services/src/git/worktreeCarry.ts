// Bringing a checkout's uncommitted changes into a new worktree (specs/worktrees.md, "Continue a task
// in a new worktree"). The source checkout is only read: `git stash create` writes a commit object
// and changes neither the working tree, the index nor the stash list.
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { GitWorktreeCarryResult } from "@orvlet/shared";
import type { GitCommandExecutionResult } from "./providers/gitCommandProvider.js";

export type WorktreeGitRunner = (
  cwd: string,
  args: string[],
  extra?: { timeoutMs?: number; maxOutputBytes?: number; env?: NodeJS.ProcessEnv },
) => Promise<GitCommandExecutionResult>;

export const CARRY_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const CARRY_MAX_UNTRACKED_FILES = 500;

export interface CapturedChanges {
  /** The `git stash create` commit, or null when no tracked file changed. */
  stashCommit: string | null;
  /** Untracked, non-ignored files relative to the repository root. */
  untracked: string[];
}

export class WorktreeCarryRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeCarryRefusal";
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function failure(result: GitCommandExecutionResult): string {
  if (result.timedOut) return "Git timed out.";
  return (result.stderr || result.stdout).trim() || `Git exited with code ${String(result.exitCode)}.`;
}

/** Records the checkout's changes without modifying it. Refuses while an operation is in progress. */
export async function captureUncommittedChanges(
  run: WorktreeGitRunner,
  repoRoot: string,
  operationInProgress: string | null,
): Promise<CapturedChanges> {
  if (operationInProgress) {
    throw new WorktreeCarryRefusal(
      `A ${operationInProgress} is in progress in this checkout. Finish or abort it before bringing its changes to a new worktree.`,
    );
  }
  const conflicts = await run(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  if (conflicts.stdout.split("\0").some(Boolean)) {
    throw new WorktreeCarryRefusal("This checkout has conflicted files. Resolve them before bringing its changes to a new worktree.");
  }
  const stash = await run(repoRoot, ["stash", "create", "Orvlet: changes brought to a new worktree"]);
  if (stash.exitCode !== 0) {
    throw new WorktreeCarryRefusal(`Could not record the uncommitted changes: ${failure(stash)}`);
  }
  const stashCommit = stash.stdout.trim();
  if (stashCommit && !/^[0-9a-f]{40,64}$/u.test(stashCommit)) {
    throw new WorktreeCarryRefusal("Could not record the uncommitted changes: Git returned an unexpected commit id.");
  }
  const listed = await run(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], {
    maxOutputBytes: 4 * 1024 * 1024,
  });
  if (listed.exitCode !== 0) {
    throw new WorktreeCarryRefusal(`Could not list untracked files: ${failure(listed)}`);
  }
  return { stashCommit: stashCommit || null, untracked: listed.stdout.split("\0").filter(Boolean) };
}

/** Applies captured changes in the new worktree. Never touches the source checkout. */
export async function restoreUncommittedChanges(
  run: WorktreeGitRunner,
  input: { repoRoot: string; worktreePath: string; captured: CapturedChanges },
): Promise<GitWorktreeCarryResult> {
  const { repoRoot, worktreePath, captured } = input;
  let trackedFiles = 0;
  if (captured.stashCommit) {
    const names = await run(repoRoot, ["diff", "--name-only", "-z", `${captured.stashCommit}^1`, captured.stashCommit]);
    trackedFiles = names.stdout.split("\0").filter(Boolean).length;
    const applied = await run(worktreePath, ["stash", "apply", "--index", captured.stashCommit], { timeoutMs: 120_000 });
    if (applied.exitCode !== 0) {
      return {
        status: "failed",
        message: `The worktree was created, but its changes could not be applied: ${failure(applied)} The changes are still in the original checkout.`,
        trackedFiles: 0,
        copiedUntrackedFiles: [],
        skippedUntrackedFiles: [],
      };
    }
  }
  const copiedUntrackedFiles: string[] = [];
  const skippedUntrackedFiles: Array<{ path: string; reason: string }> = [];
  const root = await realpath(repoRoot).catch(() => resolve(repoRoot));
  for (const file of captured.untracked) {
    if (copiedUntrackedFiles.length >= CARRY_MAX_UNTRACKED_FILES) {
      skippedUntrackedFiles.push({ path: file, reason: `more than ${CARRY_MAX_UNTRACKED_FILES} files` });
      continue;
    }
    const source = join(repoRoot, file);
    const target = join(worktreePath, file);
    try {
      const info = await lstat(source);
      if (!info.isFile()) {
        skippedUntrackedFiles.push({ path: file, reason: "not a regular file" });
        continue;
      }
      if (info.size > CARRY_MAX_FILE_BYTES) {
        skippedUntrackedFiles.push({ path: file, reason: "larger than 5 MiB" });
        continue;
      }
      const resolvedSource = await realpath(source);
      if (!isInside(root, resolvedSource) || !isInside(worktreePath, resolve(target))) {
        skippedUntrackedFiles.push({ path: file, reason: "outside the repository" });
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
      copiedUntrackedFiles.push(file);
    } catch (error) {
      skippedUntrackedFiles.push({ path: file, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const total = trackedFiles + copiedUntrackedFiles.length;
  return {
    status: total > 0 ? "carried" : "nothing-to-carry",
    message:
      total > 0
        ? `Brought ${total} changed ${total === 1 ? "file" : "files"} into the worktree.${skippedUntrackedFiles.length > 0 ? ` Skipped ${skippedUntrackedFiles.length}.` : ""}`
        : "There were no uncommitted changes to bring.",
    trackedFiles,
    copiedUntrackedFiles,
    skippedUntrackedFiles,
  };
}
