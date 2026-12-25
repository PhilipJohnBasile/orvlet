// Computes the folders a sandboxed command may write (specs/command-sandbox.md, "Writable paths").
// All file system access is asynchronous; every returned path is absolute and, where it exists,
// resolved to its real path because Seatbelt matches real paths (for example /private/tmp).

import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CommandSandboxMode } from "../command-sandbox.js";

/** Tool cache folders below the home folder that Workspace write may modify. */
export const COMMAND_SANDBOX_HOME_CACHE_SEGMENTS: readonly (readonly string[])[] = [
  [".npm"],
  [".cache"],
  ["Library", "Caches"],
  ["Library", "pnpm"],
  [".local", "share", "pnpm"],
  [".pnpm-store"],
  [".yarn", "berry"],
  [".bun", "install", "cache"],
  [".cargo", "registry"],
  [".cargo", "git"],
  ["go", "pkg", "mod"],
  [".gradle", "caches"],
  [".m2", "repository"],
  [".node-gyp"],
  [".deno"],
];

/** How far up from the workspace root a containing Git repository is looked for. */
const MAX_GIT_ANCESTOR_DEPTH = 32;

export interface CommandSandboxPathPlanInput {
  mode: Exclude<CommandSandboxMode, "full-access">;
  workspaceRoot?: string;
  /**
   * Additional folders of a multi-folder project (specs/multi-folder-projects.md). Each is treated
   * exactly like the workspace root: protected in Read only; writable, with its Git directories and
   * their protected hooks and config, in Workspace write.
   */
  additionalWorkspaceRoots?: readonly string[];
  extraWritableRoots?: readonly string[];
  /**
   * Folders the user granted for one turn (specs/request-permissions-tool.md): writable in both
   * sandboxed modes. In Read only, a granted folder inside the project stays protected.
   */
  grantedWritableRoots?: readonly string[];
  /** Folders that stay protected whatever else is writable (a dry run's original project). */
  protectedRoots?: readonly string[];
  /**
   * A private scratch folder (a dry run's): it replaces the shared temporary folders and the home
   * tool caches, so nothing the command writes outside the project outlives the folder.
   */
  privateTemporaryRoot?: string;
  /**
   * Paths the command can neither read nor write (`orvlet sandbox --hide`, specs/cli-sandbox.md).
   * Paths that do not exist are skipped.
   */
  hiddenPaths?: readonly string[];
  homeDir?: string;
  tmpDir?: string;
  platform?: NodeJS.Platform;
}

export interface CommandSandboxPathPlan {
  /** Folders (and everything below them) that may be written. */
  writableRoots: string[];
  /** Folders below a writable root that stay protected. */
  protectedSubpaths: string[];
  /** Single files below a writable root that stay protected. */
  protectedLiterals: string[];
  /** Existing folders the command can neither read nor write. */
  hiddenFolders?: string[];
  /** Existing files the command can neither read nor write. */
  hiddenFiles?: string[];
}

/** The environment of a command whose temporary folders are a private scratch folder. */
export function privateTemporaryEnv(root: string | undefined): Record<string, string> {
  if (!root) return {};
  return {
    TMPDIR: `${root}/`,
    TMP: root,
    TEMP: root,
    XDG_CACHE_HOME: join(root, "cache"),
    npm_config_cache: join(root, "npm-cache"),
  };
}

async function hiddenEntries(paths: readonly string[]): Promise<{ folders: string[]; files: string[] }> {
  const folders = new OrderedSet();
  const files = new OrderedSet();
  for (const path of paths) {
    if (!isAbsolute(path)) continue;
    const real = await realOrSelf(resolve(path));
    const info = await lstat(real).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) folders.add(real);
    else files.add(real);
  }
  return { folders: folders.values(), files: files.values() };
}

export async function planCommandSandboxPaths(
  input: CommandSandboxPathPlanInput,
): Promise<CommandSandboxPathPlan> {
  const platform = input.platform ?? process.platform;
  const home = await realOrSelf(input.homeDir ?? homedir());
  const writable = new OrderedSet();
  const protectedSubpaths = new OrderedSet();
  const protectedLiterals = new OrderedSet();

  if (input.privateTemporaryRoot && isAbsolute(input.privateTemporaryRoot)) {
    writable.add(await realOrSelf(resolve(input.privateTemporaryRoot)));
  } else {
    for (const path of await temporaryRoots(input.tmpDir ?? tmpdir(), platform)) writable.add(path);
  }

  const projectRoots = [
    ...(input.workspaceRoot ? [input.workspaceRoot] : []),
    ...(input.additionalWorkspaceRoots ?? []),
  ].filter((root) => isAbsolute(root));

  if (input.mode === "read-only") {
    // A project folder that lives in a temporary folder must still be read only.
    for (const root of projectRoots) protectedSubpaths.add(await realOrSelf(resolve(root)));
  }

  for (const root of input.grantedWritableRoots ?? []) {
    if (isAbsolute(root)) writable.add(await realOrSelf(resolve(root)));
  }

  if (input.mode === "workspace-write") {
    const roots = [...projectRoots, ...(input.extraWritableRoots ?? [])];
    for (const root of roots) {
      if (!isAbsolute(root)) continue;
      const realRoot = await realOrSelf(resolve(root));
      writable.add(realRoot);
    }
    for (const root of projectRoots) {
      const git = await resolveGitDirectories(await realOrSelf(resolve(root)));
      for (const dir of git.writable) writable.add(dir);
      for (const dir of git.protectedSubpaths) protectedSubpaths.add(dir);
      for (const file of git.protectedLiterals) protectedLiterals.add(file);
    }
    if (!input.privateTemporaryRoot) {
      for (const segments of COMMAND_SANDBOX_HOME_CACHE_SEGMENTS) {
        writable.add(await realOrSelf(join(home, ...segments)));
      }
    }
  }

  for (const root of input.protectedRoots ?? []) {
    if (isAbsolute(root)) protectedSubpaths.add(await realOrSelf(resolve(root)));
  }

  const hidden = await hiddenEntries(input.hiddenPaths ?? []);
  return {
    writableRoots: writable.values(),
    protectedSubpaths: protectedSubpaths.values(),
    protectedLiterals: protectedLiterals.values(),
    ...(hidden.folders.length > 0 ? { hiddenFolders: hidden.folders } : {}),
    ...(hidden.files.length > 0 ? { hiddenFiles: hidden.files } : {}),
  };
}

async function temporaryRoots(tmpDir: string, platform: NodeJS.Platform): Promise<string[]> {
  const roots: string[] = [];
  const realTmp = await realOrSelf(tmpDir);
  roots.push(stripTrailingSlash(realTmp));
  if (platform === "darwin") {
    // os.tmpdir() is the per-user .../T folder; its sibling .../C is the per-user cache folder
    // (DARWIN_USER_CACHE_DIR) that compilers and Apple tools use.
    const parent = dirname(stripTrailingSlash(realTmp));
    if (parent.startsWith("/private/var/folders/")) {
      const cacheDir = join(parent, "C");
      if (await isDirectory(cacheDir)) roots.push(cacheDir);
    }
    roots.push(await realOrSelf("/tmp"), await realOrSelf("/var/tmp"));
  } else {
    roots.push(await realOrSelf("/tmp"), await realOrSelf("/var/tmp"));
  }
  return roots;
}

interface GitDirectories {
  writable: string[];
  protectedSubpaths: string[];
  protectedLiterals: string[];
}

/**
 * Finds the Git directory for a workspace (at the root or in an ancestor, or a `.git` file of a
 * worktree/submodule) and returns what must be writable for `git add`/`commit` to work, plus the
 * hook folder and config file that stay protected.
 */
export async function resolveGitDirectories(workspaceRoot: string): Promise<GitDirectories> {
  const result: GitDirectories = { writable: [], protectedSubpaths: [], protectedLiterals: [] };
  let current = workspaceRoot;
  for (let depth = 0; depth <= MAX_GIT_ANCESTOR_DEPTH; depth += 1) {
    const dotGit = join(current, ".git");
    const info = await statOrUndefined(dotGit);
    if (info?.isDirectory()) {
      const gitDir = await realOrSelf(dotGit);
      result.writable.push(gitDir);
      addProtection(result, gitDir);
      return result;
    }
    if (info?.isFile()) {
      const gitDir = await readGitFilePointer(dotGit, current);
      if (!gitDir) return result;
      result.writable.push(gitDir);
      addProtection(result, gitDir);
      const commonDir = await readCommonDir(gitDir);
      if (commonDir && commonDir !== gitDir) {
        result.writable.push(commonDir);
        addProtection(result, commonDir);
      }
      return result;
    }
    const parent = dirname(current);
    if (parent === current) return result;
    current = parent;
  }
  return result;
}

function addProtection(result: GitDirectories, gitDir: string): void {
  result.protectedSubpaths.push(join(gitDir, "hooks"));
  result.protectedLiterals.push(join(gitDir, "config"));
}

async function readGitFilePointer(dotGitFile: string, base: string): Promise<string | undefined> {
  const text = await readFile(dotGitFile, "utf8").catch(() => undefined);
  const match = text?.match(/^gitdir:\s*(.+?)\s*$/mu);
  if (!match?.[1]) return undefined;
  const target = isAbsolute(match[1]) ? match[1] : resolve(base, match[1]);
  return realOrSelf(target);
}

async function readCommonDir(gitDir: string): Promise<string | undefined> {
  const text = await readFile(join(gitDir, "commondir"), "utf8").catch(() => undefined);
  const value = text?.trim();
  if (!value) return undefined;
  return realOrSelf(isAbsolute(value) ? value : resolve(gitDir, value));
}

async function statOrUndefined(path: string) {
  return stat(path).catch(() => undefined);
}

async function isDirectory(path: string): Promise<boolean> {
  return (await statOrUndefined(path))?.isDirectory() === true;
}

/** Real path of `path`, or of its closest existing ancestor joined with the rest. */
export async function realOrSelf(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return stripTrailingSlash(await realpath(absolute));
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    const realParent = await realOrSelf(parent);
    return join(realParent, absolute.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
  }
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

class OrderedSet {
  private readonly items = new Set<string>();

  add(value: string): void {
    if (value) this.items.add(value);
  }

  values(): string[] {
    return [...this.items];
  }
}
