// Finding every nested repository Git may enter from a working tree (specs/git-hardening.md,
// "Submodules"): absorbed modules under `<common dir>/modules`, and every gitlink of the index
// (mode 160000, with or without `.gitmodules`) whose folder holds a `.git` folder or a `.git` file
// that points anywhere (`gitdir:`, then `commondir`). Nothing here runs a program: `ls-files` runs
// with fsmonitor off, everything else is read from the file system.
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gitConfigEnvironment, NO_AUTO_MAINTENANCE } from "./policy.js";
import type { GitExec } from "./profile.js";

/** Nested repositories read per repository, and how deep gitlinks are followed. */
export const MAX_SUBMODULES = 64;
const MAX_SUBMODULE_DEPTH = 5;
const LIST_TIMEOUT_MS = 20_000;
const LIST_MAX_BYTES = 256 * 1024 * 1024;

export interface SubmoduleDiscovery {
  /** Configuration files of nested repositories (a missing one is simply not read). */
  configFiles: string[];
  /** Files and folders whose change can add, move or retarget a nested repository. */
  watched: string[];
  /** False when a nested repository could not be read or a limit was reached. */
  complete: boolean;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() === true;
}

async function readText(path: string): Promise<string | null> {
  return await readFile(path, "utf8").catch(() => null);
}

function hasLineOrNul(path: string): boolean {
  return path.includes("\n") || path.includes("\r") || path.includes("\u0000");
}

/** Removes trailing line ends only, as Git does (`\n` and `\r`; spaces belong to the path). */
function withoutLineEnds(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end -= 1;
  return text.slice(0, end);
}

/**
 * The path a `.git` file names, read as Git's `read_gitfile_gently` does: the file must start with
 * exactly `gitdir: `, the rest up to the trailing line ends is the path, spaces included. Anything
 * else (a later line, another spacing, an empty or multi-line path) is null: ambiguous, so the
 * caller fails closed.
 */
export function parseGitFile(text: string): string | null {
  if (!text.startsWith("gitdir: ")) return null;
  const path = withoutLineEnds(text.slice("gitdir: ".length));
  return path && !hasLineOrNul(path) ? path : null;
}

/** The path in a `commondir` file, read as Git's `get_common_dir_noenv` does (line ends removed only). */
export function parseCommonDirectory(text: string): string | null {
  const path = withoutLineEnds(text);
  return path && !hasLineOrNul(path) ? path : null;
}

/** The git directory a working tree's `.git` names: the folder itself, or where a `.git` file points. */
export async function gitDirectoryOf(worktree: string): Promise<{ gitDirectory: string | null; readable: boolean }> {
  const dotGit = join(worktree, ".git");
  const info = await lstat(dotGit).catch(() => null);
  if (!info) return { gitDirectory: null, readable: true };
  if (info.isDirectory()) return { gitDirectory: dotGit, readable: true };
  const text = await readText(dotGit);
  const path = text === null ? null : parseGitFile(text);
  if (path === null) return { gitDirectory: null, readable: false };
  const gitDirectory = resolve(worktree, path);
  return (await isDirectory(gitDirectory)) ? { gitDirectory, readable: true } : { gitDirectory: null, readable: false };
}

/**
 * The configuration files of a git directory: its common directory's `config` and its own
 * `config.worktree`; null when a `commondir` file is there but ambiguous.
 */
async function configFilesOf(gitDirectory: string, watched: string[]): Promise<string[] | null> {
  const commonFile = join(gitDirectory, "commondir");
  watched.push(commonFile, join(gitDirectory, "HEAD"));
  const common = await readText(commonFile);
  let commonDirectory = gitDirectory;
  if (common !== null) {
    const path = parseCommonDirectory(common);
    if (path === null) return null;
    commonDirectory = resolve(gitDirectory, path);
  }
  const files = [join(commonDirectory, "config"), join(gitDirectory, "config.worktree")];
  watched.push(...files);
  return files;
}

/** Gitlink paths of the index in `worktree` (`ls-files -s`, mode 160000); null when it cannot be listed. */
async function gitlinks(gitBinary: string, worktree: string, gitDirectory: string, env: NodeJS.ProcessEnv, exec: GitExec): Promise<string[] | null> {
  const result = await exec(gitBinary, ["ls-files", "--stage", "-z"], {
    cwd: worktree,
    // The repository and working tree are named explicitly (a moved work tree is not discoverable
    // from the real folder's point of view). `ls-files` refreshes nothing, but would still start a
    // configured fsmonitor.
    env: { ...env, GIT_DIR: gitDirectory, GIT_WORK_TREE: worktree, ...gitConfigEnvironment([["core.fsmonitor", "false"], ...NO_AUTO_MAINTENANCE]) },
    timeoutMs: LIST_TIMEOUT_MS,
    maxOutputBytes: LIST_MAX_BYTES,
  });
  if (result.abnormal || result.exitCode !== 0) return null;
  const paths: string[] = [];
  for (const record of result.stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const tab = record.indexOf("\t");
    if (tab > 0) paths.push(record.slice(tab + 1));
  }
  return paths;
}

export async function discoverSubmodules(
  gitBinary: string,
  locations: { gitDirectory: string; commonDirectory: string; topLevel: string | null; otherTopLevels?: string[] },
  env: NodeJS.ProcessEnv,
  exec: GitExec,
): Promise<SubmoduleDiscovery> {
  const configFiles = new Set<string>();
  const watched: string[] = [];
  let complete = true;
  const add = (files: string[] | null) => {
    if (files === null) {
      complete = false;
      return;
    }
    for (const file of files) configFiles.add(file);
  };
  const full = () => configFiles.size >= MAX_SUBMODULES * 2;

  const walkModules = async (modules: string, depth: number): Promise<void> => {
    if (!(await isDirectory(modules))) return;
    if (depth > MAX_SUBMODULE_DEPTH) {
      complete = false;
      return;
    }
    watched.push(modules);
    for (const name of await readdir(modules).catch(() => [] as string[])) {
      const module = join(modules, name);
      if (!(await isDirectory(module))) continue;
      if ((await stat(join(module, "HEAD")).catch(() => null))?.isFile()) {
        if (full()) {
          complete = false;
          return;
        }
        add(await configFilesOf(module, watched));
        await walkModules(join(module, "modules"), depth + 1);
      } else {
        // Submodule names may contain slashes: `modules/a/b` holds the module `a/b`.
        await walkModules(module, depth + 1);
      }
    }
  };

  const visit = async (worktree: string, gitDirectory: string, depth: number): Promise<void> => {
    watched.push(join(gitDirectory, "index"));
    const paths = await gitlinks(gitBinary, worktree, gitDirectory, env, exec);
    if (paths === null) {
      complete = false;
      return;
    }
    for (const path of paths) {
      const nested = join(worktree, path);
      watched.push(join(nested, ".git"));
      const { gitDirectory, readable } = await gitDirectoryOf(nested);
      if (!readable) complete = false;
      // Not checked out: Git does not enter it.
      if (!gitDirectory) continue;
      if (full() || depth >= MAX_SUBMODULE_DEPTH) {
        complete = false;
        continue;
      }
      add(await configFilesOf(gitDirectory, watched));
      await walkModules(join(gitDirectory, "modules"), depth + 1);
      await visit(nested, gitDirectory, depth + 1);
    }
  };

  await walkModules(join(locations.commonDirectory, "modules"), 1);
  // Every working tree Git may use: the one it reports and, when core.worktree moved it, the real one.
  for (const top of new Set([locations.topLevel, ...(locations.otherTopLevels ?? [])])) {
    if (top) await visit(top, locations.gitDirectory, 1);
  }
  return { configFiles: [...configFiles], watched, complete };
}
