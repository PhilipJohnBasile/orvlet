// Git of `orvlet migrate` (specs/multi-repo-migration-pipeline.md). Every call goes through the
// hardened Git helper at `internal-write`: the repository's hooks, filters, signing and helper
// programs never run and inherited GIT_* variables are ignored (specs/git-hardening.md).
import { realpath } from "node:fs/promises";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";

export class MigrationGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationGitError";
  }
}

async function git(repo: string, args: readonly string[], env: NodeJS.ProcessEnv, input?: Buffer): Promise<string> {
  const result = await runHardenedGit(repo, args, { trust: "internal-write", baseEnv: env, timeoutMs: 120_000, ...(input ? { input } : {}) });
  if (result.exitCode !== 0 || result.abnormal) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
    throw new MigrationGitError(`git ${args[0]} failed in ${repo}${detail ? `: ${detail}` : "."}`);
  }
  return result.stdout;
}

/** The work tree's top folder; refuses a folder that is not the top of a Git work tree. */
export async function requireRepositoryTop(path: string, env: NodeJS.ProcessEnv): Promise<string> {
  const real = await realpath(path).catch(() => {
    throw new MigrationGitError(`${path} does not exist.`);
  });
  let top: string;
  try {
    top = (await git(real, ["rev-parse", "--show-toplevel"], env)).trim();
  } catch {
    throw new MigrationGitError(`${real} is not a Git repository.`);
  }
  if ((await realpath(top)) !== real) throw new MigrationGitError(`${real} is inside ${top}; name the repository's top folder.`);
  return real;
}

/** Paths with changes (staged, unstaged or untracked), from porcelain v1. */
export async function changedPaths(repo: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const output = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], env);
  const entries = output.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    paths.push(entry.slice(3));
    // A rename or copy is followed by its source path.
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return paths.sort();
}

/** Paths changed since the base commit: committed on the branch, staged, unstaged or untracked. */
export async function changedSinceBase(repo: string, base: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const committed = (await git(repo, ["diff", "--name-only", "-z", base, "HEAD"], env)).split("\0").filter(Boolean);
  return [...new Set([...committed, ...(await changedPaths(repo, env))])].sort();
}

export async function headCommit(repo: string, env: NodeJS.ProcessEnv): Promise<string> {
  return (await git(repo, ["rev-parse", "HEAD"], env)).trim();
}

export async function currentBranch(repo: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const name = (await git(repo, ["branch", "--show-current"], env)).trim();
  return name || undefined;
}

export async function branchExists(repo: string, branch: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const result = await runHardenedGit(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    trust: "internal-write",
    baseEnv: env,
  });
  return result.exitCode === 0;
}

export async function createBranch(repo: string, branch: string, env: NodeJS.ProcessEnv): Promise<void> {
  await git(repo, ["switch", "-c", branch], env);
}

/**
 * Stages exactly `paths` (literal pathspecs, additions, changes and removals) and commits them;
 * returns the new commit. Anything else in the working tree stays unstaged and uncommitted.
 */
export async function commitPaths(repo: string, paths: readonly string[], message: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (paths.length === 0) throw new MigrationGitError("There is nothing to commit.");
  // Start from an index equal to HEAD, so nothing staged by anyone else is committed.
  await git(repo, ["reset", "-q"], env);
  const pathspecs = Buffer.from(paths.map((path) => `:(literal)${path}`).join("\0"), "utf8");
  await git(repo, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], env, pathspecs);
  await git(repo, ["commit", "--no-verify", "-m", message], env);
  return await headCommit(repo, env);
}
