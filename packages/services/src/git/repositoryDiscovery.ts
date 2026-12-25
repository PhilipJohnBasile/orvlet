/**
 * Find Git repositories under folders the user chose (specs/repository-clone-and-discovery.md).
 * Runs only when the user presses Scan: a bounded breadth-first walk, no symlinks, no watcher.
 */
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  clampRepositorySearchDepth,
  type DiscoveredRepository,
  type RepositorySearchRequest,
  type RepositorySearchResult,
} from "@orvlet/shared";
import { runGuardedGit } from "./providers/gitCommandProvider.js";
import { createGitEnvironmentProvider, type GitEnvironmentProvider } from "./providers/gitEnvironmentProvider.js";

export const REPOSITORY_SEARCH_MAX_FOLDERS = 20_000;
export const REPOSITORY_SEARCH_MAX_RESULTS = 500;
const METADATA_CONCURRENCY = 4;
const METADATA_TIMEOUT_MS = 5_000;
// A scanned folder is not a project the user opened, so its own `.git/config` must not name a
// program Git runs while we read metadata: every call is hardened at `read` (specs/git-hardening.md).

const SKIPPED_FOLDER_NAMES = new Set([
  "node_modules",
  "vendor",
  "Library",
  "build",
  "dist",
  "target",
  "Pods",
]);

export interface RepositoryDiscoveryService {
  getDefaultRepositorySearchFolders(): Promise<string[]>;
  findRepositories(request: RepositorySearchRequest): Promise<RepositorySearchResult>;
}

export interface RepositoryDiscoveryOptions {
  environmentProvider?: GitEnvironmentProvider;
  homeDir?: string;
  maxFolders?: number;
  maxResults?: number;
}

function isSkippedFolder(name: string): boolean {
  return name.startsWith(".") || SKIPPED_FOLDER_NAMES.has(name);
}

/** Pure walk result (paths of repositories), exported for tests. */
export async function walkForRepositories(
  roots: readonly string[],
  maxDepth: number,
  limits: { maxFolders: number; maxResults: number },
): Promise<{ repositories: string[]; skippedRoots: string[]; truncated: boolean; visitedFolders: number }> {
  const repositories: string[] = [];
  const skippedRoots: string[] = [];
  const seen = new Set<string>();
  let visitedFolders = 0;
  let truncated = false;
  const queue: Array<{ path: string; depth: number }> = [];

  for (const root of roots) {
    const absolute = resolve(root);
    try {
      const info = await stat(absolute);
      if (!info.isDirectory()) {
        skippedRoots.push(root);
        continue;
      }
    } catch {
      skippedRoots.push(root);
      continue;
    }
    if (!seen.has(absolute)) {
      seen.add(absolute);
      queue.push({ path: absolute, depth: 0 });
    }
  }

  while (queue.length > 0) {
    if (visitedFolders >= limits.maxFolders || repositories.length >= limits.maxResults) {
      truncated = true;
      break;
    }
    const { path, depth } = queue.shift()!;
    visitedFolders += 1;
    let entries: Dirent[];
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      continue;
    }
    // `.git` as a folder (normal clone) or a file (linked worktree, submodule) marks a repository.
    if (entries.some((entry) => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) {
      repositories.push(path);
      continue;
    }
    if (depth >= maxDepth) continue;
    for (const entry of entries) {
      // Dirent from readdir never follows symlinks: a symlink is neither a directory nor walked.
      if (!entry.isDirectory() || isSkippedFolder(entry.name)) continue;
      const child = join(path, entry.name);
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push({ path: child, depth: depth + 1 });
    }
  }
  return { repositories, skippedRoots, truncated, visitedFolders };
}

async function runGit(
  gitBinary: string,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string }> {
  // Hardened at `read` and under the private-state guard (specs/git-hardening.md).
  const result = await runGuardedGit(cwd, args, {
    trust: "read",
    baseEnv: env,
    gitBinary,
    timeoutMs: METADATA_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
  }).catch(() => null);
  if (!result || result.abnormal) return { code: null, stdout: "" };
  return { code: result.exitCode, stdout: result.stdout };
}

async function readRepositoryMetadata(
  gitBinary: string | null,
  env: NodeJS.ProcessEnv,
  path: string,
): Promise<DiscoveredRepository> {
  const base: DiscoveredRepository = { path, name: basename(path), branch: null, isDetached: false, lastCommit: null };
  if (!gitBinary) return base;
  const branch = await runGit(gitBinary, path, ["symbolic-ref", "--short", "-q", "HEAD"], env);
  const log = await runGit(gitBinary, path, ["log", "-1", "--no-show-signature", "--format=%h%x00%ct%x00%s"], env);
  const branchName = branch.code === 0 ? branch.stdout.trim() : "";
  let lastCommit: DiscoveredRepository["lastCommit"] = null;
  if (log.code === 0 && log.stdout.trim()) {
    const [shortHash = "", time = "0", subject = ""] = log.stdout.replace(/\n$/, "").split("\0");
    lastCommit = { shortHash, subject, timeMs: Number(time) * 1000 };
  }
  return {
    ...base,
    branch: branchName || null,
    isDetached: !branchName && lastCommit !== null,
    lastCommit,
  };
}

export function createRepositoryDiscoveryService(options: RepositoryDiscoveryOptions = {}): RepositoryDiscoveryService {
  const environment = options.environmentProvider ?? createGitEnvironmentProvider();
  return {
    async getDefaultRepositorySearchFolders() {
      const home = options.homeDir ?? homedir();
      const candidates = [join(home, "git"), join(home, "Developer")];
      const existing: string[] = [];
      for (const candidate of candidates) {
        try {
          if ((await stat(candidate)).isDirectory()) existing.push(candidate);
        } catch {
          // Not present.
        }
      }
      return existing;
    },

    async findRepositories(request) {
      const roots = (request.roots ?? []).filter((root) => typeof root === "string" && root.trim().length > 0);
      const walk = await walkForRepositories(roots, clampRepositorySearchDepth(request.maxDepth), {
        maxFolders: options.maxFolders ?? REPOSITORY_SEARCH_MAX_FOLDERS,
        maxResults: options.maxResults ?? REPOSITORY_SEARCH_MAX_RESULTS,
      });
      const gitBinary = await environment.resolveGitBinary();
      const env = environment.createCommandEnv();
      const repositories: DiscoveredRepository[] = [];
      let next = 0;
      const worker = async () => {
        while (next < walk.repositories.length) {
          const index = next++;
          repositories[index] = await readRepositoryMetadata(gitBinary, env, walk.repositories[index]!);
        }
      };
      await Promise.all(Array.from({ length: Math.min(METADATA_CONCURRENCY, walk.repositories.length) }, worker));
      repositories.sort((a, b) => (b.lastCommit?.timeMs ?? 0) - (a.lastCommit?.timeMs ?? 0) || a.path.localeCompare(b.path));
      return {
        repositories,
        skippedRoots: walk.skippedRoots,
        truncated: walk.truncated,
        visitedFolders: walk.visitedFolders,
      };
    },
  };
}
