// Git operations of the evaluation engine (specs/evaluations.md, "Running"). Worktrees live in a
// private directory and are always removed; nothing touches the project's own working tree. Every
// call is hardened at `internal-write` (specs/git-hardening.md): the repository's hooks, filters and
// drivers never run, so checking out a fixture runs no post-checkout hook or smudge filter.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(cwd: string, args: readonly string[]) {
  return await runHardenedGit(cwd, args, { trust: "internal-write", timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: GIT_MAX_BUFFER });
}

export async function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  try {
    const result = await run(cwd, args);
    const code = result.exitCode === 0 && !result.abnormal ? 0 : typeof result.exitCode === "number" && result.exitCode > 0 ? result.exitCode : 1;
    return { code, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

/** The commit a fixture ref names, or an error message. */
export async function resolveFixtureCommit(
  projectRoot: string,
  ref: string,
): Promise<{ commit: string } | { error: string }> {
  if (ref.startsWith("-")) return { error: `Invalid fixture ref: ${ref}` };
  const result = await runGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const commit = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40,64}$/u.test(commit)) {
    return { error: `The fixture ${ref} is not a commit of this repository.` };
  }
  return { commit };
}

export async function isGitRepository(projectRoot: string): Promise<boolean> {
  const result = await runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  return result.code === 0 && result.stdout.trim() === "true";
}

export async function createEvaluationWorktree(
  projectRoot: string,
  path: string,
  commit: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const result = await runGit(projectRoot, ["worktree", "add", "--detach", path, commit]);
  if (result.code !== 0) {
    throw new Error(`Could not create a worktree: ${result.stderr.trim() || `git exited ${result.code}`}`);
  }
}

/** Removes the worktree and its directory; every step runs even if an earlier one failed. */
export async function removeEvaluationWorktree(projectRoot: string, path: string): Promise<string | null> {
  const removal = await runGit(projectRoot, ["worktree", "remove", "--force", path]);
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
  const prune = await runGit(projectRoot, ["worktree", "prune"]);
  if (removal.code !== 0 && prune.code !== 0) {
    return `Worktree cleanup reported: ${removal.stderr.trim() || prune.stderr.trim()}`;
  }
  return null;
}

/** The file's content at `commit`, or null when the file does not exist there. */
export async function readFileAtCommit(
  projectRoot: string,
  commit: string,
  relativePath: string,
): Promise<Buffer | null> {
  const result = await run(projectRoot, ["show", `${commit}:${relativePath.split("\\").join("/")}`]).catch(() => null);
  return result && result.exitCode === 0 && !result.abnormal ? result.stdoutBytes : null;
}
