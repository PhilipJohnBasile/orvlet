// The branch a workspace is on, read from Git's own files (specs/session-search.md, "Search by branch").
// No process is started: HEAD is a small text file. A linked worktree has a `.git` file that names its
// Git directory; the Git directory's HEAD holds `ref: refs/heads/<branch>`. Detached HEAD, a bare or
// missing repository and unreadable files give undefined. All I/O is asynchronous and bounded.
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const MAX_PARENT_LEVELS = 24;
const MAX_FILE_BYTES = 4096;
const HEADS_PREFIX = "ref: refs/heads/";
/** The longest branch name Orvlet records; Git itself allows more, but a longer name is not a useful search key. */
export const MAX_RECORDED_BRANCH_CHARS = 255;

async function readSmallText(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_FILE_BYTES) return undefined;
  return readFile(path, "utf8").catch(() => undefined);
}

async function gitDirectoryFor(workspacePath: string): Promise<string | undefined> {
  let directory = resolve(workspacePath);
  for (let level = 0; level < MAX_PARENT_LEVELS; level += 1) {
    const dotGit = join(directory, ".git");
    const info = await stat(dotGit).catch(() => undefined);
    if (info?.isDirectory()) return dotGit;
    if (info?.isFile()) {
      const pointer = (await readSmallText(dotGit))?.match(/^gitdir:\s*(.+?)\s*$/mu)?.[1];
      if (!pointer) return undefined;
      return isAbsolute(pointer) ? pointer : resolve(directory, pointer);
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

/** The checked-out local branch of the repository that contains `workspacePath`, or undefined. */
export async function readWorkspaceGitBranch(workspacePath: string): Promise<string | undefined> {
  const gitDirectory = await gitDirectoryFor(workspacePath);
  if (!gitDirectory) return undefined;
  const head = await readSmallText(join(gitDirectory, "HEAD"));
  const line = head?.split(/\r?\n/u)[0]?.trim();
  if (!line?.startsWith(HEADS_PREFIX)) return undefined;
  const branch = line.slice(HEADS_PREFIX.length);
  // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
  if (!branch || branch.length > MAX_RECORDED_BRANCH_CHARS || /[\u0000-\u001f\u007f]/u.test(branch)) return undefined;
  return branch;
}

const CACHE_MS = 2_000;
const cache = new Map<string, { at: number; value: Promise<string | undefined> }>();

/** `readWorkspaceGitBranch` with a two-second cache per path, for callers that run on every snapshot. */
export function readWorkspaceGitBranchCached(workspacePath: string, now: number = Date.now()): Promise<string | undefined> {
  const hit = cache.get(workspacePath);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const value = readWorkspaceGitBranch(workspacePath);
  cache.set(workspacePath, { at: now, value });
  if (cache.size > 256) cache.delete(cache.keys().next().value as string);
  return value;
}
