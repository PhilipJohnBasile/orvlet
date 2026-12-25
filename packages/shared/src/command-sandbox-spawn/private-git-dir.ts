// A project clone (a dry run, an isolated subagent) must not reach the original's Git data
// (specs/command-dry-run.md, specs/subagent-isolation.md). A plain repository's `.git` folder is
// copied with the project. A worktree or submodule has a `.git` file that points at a Git folder
// outside the project (the main repository's `.git/worktrees/<name>`, or `.git/modules/<name>`), and
// the sandbox makes the folder a `.git` file points at writable: a clone that kept the pointer
// could commit to the original branch. This replaces the pointer with a private copy.

import { readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { resolveGitDirectories } from "./sandbox-paths.js";

export interface PrivateGitDirResult {
  /**
   * The original's Git folders (the pointed-to folder and its common folder, or the repository's
   * `.git` folder): pass them as protected roots so no command in the clone can write them.
   */
  protectedRoots: string[];
  /** The private copy the clone's `.git` file now points at, when one was made. */
  privateGitDir?: string;
}

/**
 * Makes the clone's Git data its own. `copyTree(source, target)` copies a folder (APFS clonefile
 * where available); `scratchRoot` is a folder outside the clone that is removed with it.
 */
export async function makeCloneGitPrivate(input: {
  originalRoot: string;
  cloneRoot: string;
  scratchRoot: string;
  copyTree: (source: string, target: string) => Promise<void>;
}): Promise<PrivateGitDirResult> {
  const original = await resolveGitDirectories(input.originalRoot);
  const protectedRoots = [...original.writable];
  // Only a `.git` file in the clone's own root points elsewhere; a copied `.git` folder is private,
  // and a repository in an ancestor of the clone is not the project's.
  const dotGit = await stat(join(input.cloneRoot, ".git")).catch(() => undefined);
  if (!dotGit?.isFile()) return { protectedRoots };
  // The pointer is the original's (relative pointers resolve from the original's folder).
  const originalDotGit = await stat(join(input.originalRoot, ".git")).catch(() => undefined);
  if (!originalDotGit?.isFile() || original.writable.length === 0) return { protectedRoots };
  const [gitDir, commonDir = gitDir] = original.writable as [string, string?];
  const copyRoot = join(input.scratchRoot, ".orvlet-private-git");
  await input.copyTree(commonDir, copyRoot);
  const insideCommon = relative(commonDir, gitDir);
  const privateGitDir =
    gitDir === commonDir ? copyRoot : insideCommon.startsWith("..") || isAbsolute(insideCommon) ? undefined : join(copyRoot, insideCommon);
  if (!privateGitDir) {
    // A layout this does not know: keep the pointer, but the original stays protected.
    return { protectedRoots };
  }
  if (gitDir !== commonDir) {
    // A worktree's folder names its common folder; point it at the copy.
    await writeFile(join(privateGitDir, "commondir"), `${copyRoot}\n`);
  } else {
    // A submodule's Git folder names its work tree (relative to the original location): the clone.
    const configPath = join(privateGitDir, "config");
    const config = await readFile(configPath, "utf8").catch(() => undefined);
    if (config !== undefined && /^\s*worktree\s*=/mu.test(config)) {
      await writeFile(configPath, config.replace(/^(\s*)worktree\s*=.*$/mu, `$1worktree = ${input.cloneRoot}`));
    }
  }
  await writeFile(join(input.cloneRoot, ".git"), `gitdir: ${privateGitDir}\n`);
  return { protectedRoots, privateGitDir };
}
