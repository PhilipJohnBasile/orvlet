// `core.worktree` in a repository's own configuration moves the working tree Git reads and writes
// to any folder (specs/git-hardening.md, "Moved work tree"). The real working tree is the folder
// that holds the `.git` folder or file; reads and Orvlet's own writes are pinned to it with
// GIT_WORK_TREE, and a user action is refused unless the user trusts the repository.
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RepositoryGitProfile } from "./policy.js";

/** The folder above `directory` (or itself) that holds `.git`; null for an explicit GIT_DIR or none. */
export async function realWorkTree(directory: string, explicitEnv: NodeJS.ProcessEnv): Promise<string | null> {
  if (explicitEnv.GIT_DIR || explicitEnv.GIT_WORK_TREE) return null;
  let current = directory;
  for (;;) {
    if (await lstat(join(current, ".git")).catch(() => null)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function canonical(path: string): Promise<string> {
  return await realpath(path).catch(() => path);
}

/** The real working tree when the repository's configuration points Git at another folder, else null. */
export async function movedWorkTree(profile: RepositoryGitProfile, directory: string, explicitEnv: NodeJS.ProcessEnv): Promise<string | null> {
  const configured = profile.locations?.topLevel;
  if (!configured) return null;
  const real = await realWorkTree(directory, explicitEnv);
  if (!real) return null;
  return (await canonical(real)) === (await canonical(configured)) ? null : real;
}
