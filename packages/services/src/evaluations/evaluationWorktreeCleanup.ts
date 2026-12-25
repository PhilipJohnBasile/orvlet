import { realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, sep } from "node:path";
import { runGuardedGit } from "#src/git/providers/gitCommandProvider.js";

const GIT_TIMEOUT_MS = 30_000;

/**
 * Removes the Git worktrees `orvlet eval` created for a run (`…/eval-worktrees/<run id>/<n>`) when
 * the CLI could not: it crashed, was killed, or its Host stopped. Found through the project's own
 * `git worktree list`, so the Host needs no knowledge of the CLI's storage folder.
 */
export async function removeEvaluationRunWorktrees(workspacePath: string, runId: string): Promise<number> {
  // Orvlet-owned worktrees (specs/git-hardening.md): hardened at `internal-write`.
  const git = async (args: string[]) => {
    const result = await runGuardedGit(workspacePath, args, { trust: "internal-write", timeoutMs: GIT_TIMEOUT_MS });
    if (result.exitCode !== 0 || result.abnormal) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
    return { stdout: result.stdout };
  };
  let listing: string;
  try {
    listing = (await git(["worktree", "list", "--porcelain"])).stdout;
  } catch {
    return 0;
  }
  const marker = `${sep}eval-worktrees${sep}${runId}${sep}`;
  const paths = listing
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter((path) => path.includes(marker));
  if (paths.length === 0) return 0;
  for (const path of paths) {
    await git(["worktree", "remove", "--force", path]).catch(() => undefined);
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const runRoot of new Set(paths.map(dirname))) {
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
    const worktreeContainer = dirname(runRoot), temporaryRoot = dirname(worktreeContainer);
    await rmdir(worktreeContainer).catch(() => undefined);
    // Remove only the generated temporary root when it is empty.
    const generatedRoot = basename(temporaryRoot).startsWith("orvlet-eval-worktrees-");
    const parent = await realpath(dirname(temporaryRoot)).catch(() => null);
    const temporaryDirectory = await realpath(tmpdir()).catch(() => null);
    if (generatedRoot && parent !== null && parent === temporaryDirectory)
      await rmdir(temporaryRoot).catch(() => undefined);
  }
  await git(["worktree", "prune"]).catch(() => undefined);
  return paths.length;
}
