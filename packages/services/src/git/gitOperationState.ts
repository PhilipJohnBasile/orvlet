// Shared checks for history-rewriting Git operations (specs/visual-interactive-rebase.md,
// specs/git-undo-journal.md, specs/git-conflict-preview.md "Cherry-pick dry run").
// Git's own files in the Git directory are the only operation state; nothing is cached.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { gitBackupRefName } from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRun } from "./gitLocalRepository.js";

export type GitOperationInProgress = "rebase" | "merge" | "cherry-pick" | "revert" | "bisect";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The operation Git reports as in progress in this worktree's Git directory, or null. */
export async function readOperationInProgress(gitDirectory: string): Promise<GitOperationInProgress | null> {
  if ((await exists(join(gitDirectory, "rebase-merge"))) || (await exists(join(gitDirectory, "rebase-apply")))) {
    return "rebase";
  }
  if (await exists(join(gitDirectory, "MERGE_HEAD"))) return "merge";
  if (
    (await exists(join(gitDirectory, "CHERRY_PICK_HEAD"))) ||
    (await exists(join(gitDirectory, "sequencer", "todo")))
  ) {
    return (await exists(join(gitDirectory, "REVERT_HEAD"))) ? "revert" : "cherry-pick";
  }
  if (await exists(join(gitDirectory, "REVERT_HEAD"))) return "revert";
  if (await exists(join(gitDirectory, "BISECT_LOG"))) return "bisect";
  return null;
}

export async function requireNoOperation(gitDirectory: string): Promise<void> {
  const operation = await readOperationInProgress(gitDirectory);
  if (operation) {
    throw new Error(`A ${operation} is already in progress. Finish or abort it first.`);
  }
}

/** Conflicted (unmerged) paths, repository-relative. */
export async function readConflictedPaths(run: GitLocalRun): Promise<string[]> {
  const result = await run(["diff", "--name-only", "--diff-filter=U", "-z"], 1024 * 1024);
  gitLocalSuccess(result, "listing conflicted files");
  return [...new Set(result.stdout.split("\0").filter(Boolean))];
}

/** True when tracked files and the index have no changes (untracked files are allowed). */
export async function isTrackedTreeClean(run: GitLocalRun): Promise<boolean> {
  const result = await run(["status", "--porcelain=v1", "-z", "--untracked-files=no"], 1024 * 1024);
  gitLocalSuccess(result, "checking for uncommitted changes");
  return result.stdout.length === 0;
}

export async function requireCleanTree(run: GitLocalRun, action: string): Promise<void> {
  if (!(await isTrackedTreeClean(run))) {
    throw new Error(`Commit or stash your changes before ${action}.`);
  }
}

export async function readHeadCommit(run: GitLocalRun): Promise<string> {
  const result = await run(["rev-parse", "--verify", "HEAD^{commit}"]);
  gitLocalSuccess(result, "reading HEAD (an initial commit is required)");
  return result.stdout.trim();
}

/** The checked-out branch name (without refs/heads/), or null for a detached HEAD. */
export async function readCurrentBranch(run: GitLocalRun): Promise<string | null> {
  const result = await run(["symbolic-ref", "--quiet", "HEAD"]);
  if (result.exitCode === 1) return null;
  gitLocalSuccess(result, "reading the current branch");
  const ref = result.stdout.trim();
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/** Creates a new backup ref at `commitId` (create-only) and returns its name. */
export async function createBackupRef(run: GitLocalRun, kind: string, commitId: string): Promise<string> {
  let ref = gitBackupRefName(kind);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const created = await run([
      "update-ref",
      "--no-deref",
      "--create-reflog",
      "-m",
      `Orvlet backup before ${kind}`,
      ref,
      commitId,
      "0".repeat(commitId.length),
    ], undefined, undefined, "internal-write");
    if (created.exitCode === 0) return ref;
    if (created.timedOut || created.outputTruncated) gitLocalSuccess(created, "saving a backup ref");
    ref = `${gitBackupRefName(kind)}-${attempt + 1}`;
  }
  throw new Error("Could not save a backup ref. Nothing was changed.");
}

export async function deleteRefIfAt(run: GitLocalRun, ref: string, commitId: string): Promise<void> {
  await run(["update-ref", "-d", ref, commitId], undefined, undefined, "internal-write");
}

/** Quotes a path for a POSIX shell command line (Git runs editors and `exec` through `sh`). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function describeGitFailure(stderr: string, stdout = ""): string {
  const text = gitLocalText(`${stderr.trim()} ${stdout.trim()}`.trim());
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
