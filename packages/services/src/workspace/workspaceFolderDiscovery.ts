/**
 * Bounded-depth multi-repository discovery, VS Code `.code-workspace` suggestion extraction,
 * and task-folder layout helpers (specs/multi-folder-projects.md, row 3289).
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, stat, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isPathInsideOrEqual } from "@orvlet/shared/node";
import { parseGitFile } from "@orvlet/shared/node/hardened-git";
import {
  codeWorkspaceSuggestionSchema,
  discoveredRepositorySchema,
  parseGitmodulesRelativePaths,
  stripJsoncCommentsAndTrailingCommas,
  type CodeWorkspaceSuggestion,
  type DiscoveredRepository,
} from "@orvlet/shared/task-folders";
import { z } from "zod";

export { parseGitmodulesRelativePaths, stripJsoncCommentsAndTrailingCommas };

export const DEFAULT_DISCOVERY_MAX_DEPTH = 3;
export const MAX_DISCOVERY_DEPTH = 8;
export const DEFAULT_DISCOVERY_MAX_VISITED = 2_000;
export const MAX_DISCOVERY_VISITED = 20_000;
export const DEFAULT_DISCOVERY_MAX_RESULTS = 128;
const MAX_CODE_WORKSPACE_BYTES = 2 * 1024 * 1024;

const DEFAULT_IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "Pods",
]);

export interface DiscoverProjectRepositoriesOptions {
  maxDepth?: number;
  maxVisited?: number;
  maxResults?: number;
  includeSiblings?: boolean;
  includeRoot?: boolean;
  exclusions?: readonly string[];
  homeDir?: string;
  onStats?: (stats: { visitedDirectories: number; truncated: boolean }) => void;
}

export interface ParseCodeWorkspaceSuggestionsOptions {
  workspaceRoot?: string;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

const toPosixPath = (value: string): string => value.split(sep).join("/");
const boundedName = (value: string): string => value.trim().slice(0, 128).trim() || "repository";

export function commonDirectoryAncestor(paths: readonly string[]): string {
  let ancestor = resolve(paths[0]!);
  for (const current of paths.slice(1)) {
    const resolvedCurrent = resolve(current);
    while (!isPathInsideOrEqual(ancestor, resolvedCurrent)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) return ancestor;
      ancestor = parent;
    }
  }
  return ancestor;
}

export function mapRepositoryToWorktreePath(
  rootPath: string,
  anchorPath: string,
  repositoryPath: string,
): string {
  if (isPathInsideOrEqual(anchorPath, repositoryPath)) {
    const rel = relative(anchorPath, repositoryPath);
    return rel === "" ? rootPath : join(rootPath, rel);
  }
  const suffix = createHash("sha256").update(repositoryPath).digest("hex").slice(0, 8);
  return join(rootPath, "_attached", `${basename(repositoryPath)}-${suffix}`);
}

export async function linkPlainProjectEntries(
  sourceDir: string,
  targetDir: string,
  excludedRepoRoots: ReadonlySet<string>,
): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  for (const name of await readdir(sourceDir).catch(() => [] as string[])) {
    if (name === ".git") continue;
    const sourceEntry = join(sourceDir, name);
    const realEntry = await realpath(sourceEntry).catch(() => sourceEntry);
    if (excludedRepoRoots.has(realEntry) || excludedRepoRoots.has(sourceEntry)) continue;
    const targetEntry = join(targetDir, name);
    if (await lstat(targetEntry).catch(() => null)) continue;
    const holdsTracked = [...excludedRepoRoots].some(
      (repo) => isPathInsideOrEqual(realEntry, repo) || isPathInsideOrEqual(sourceEntry, repo),
    );
    // Never follow a wrapper link back to an ancestor or outside the source tree.
    if (holdsTracked && (await lstat(sourceEntry)).isSymbolicLink()) continue;
    if (holdsTracked) await linkPlainProjectEntries(sourceEntry, targetEntry, excludedRepoRoots);
    else await symlink(sourceEntry, targetEntry);
  }
}

export async function inspectGitDirectoryMarker(
  dirPath: string,
): Promise<{ isGitRepository: boolean; isLinkedWorktree: boolean; isSubmoduleGitDir: boolean }> {
  const dotGitPath = join(dirPath, ".git");
  const info = await lstat(dotGitPath).catch(() => null);
  if (!info) return { isGitRepository: false, isLinkedWorktree: false, isSubmoduleGitDir: false };
  if (info.isDirectory()) return { isGitRepository: true, isLinkedWorktree: false, isSubmoduleGitDir: false };
  if (!info.isFile() || info.size > 8192 || info.nlink !== 1) return { isGitRepository: false, isLinkedWorktree: false, isSubmoduleGitDir: false };

  const raw = await readFile(dotGitPath, "utf8").catch(() => null);
  const pointer = raw === null ? null : parseGitFile(raw);
  if (!pointer) return { isGitRepository: false, isLinkedWorktree: false, isSubmoduleGitDir: false };

  const resolvedGitDir = resolve(dirPath, pointer);
  const realGitDir = await realpath(resolvedGitDir).catch(() => resolvedGitDir);
  if (!(await stat(realGitDir).catch(() => null))?.isDirectory()) {
    return { isGitRepository: false, isLinkedWorktree: false, isSubmoduleGitDir: false };
  }
  const segments = toPosixPath(realGitDir).split("/");
  const hasCommondir = (await stat(join(realGitDir, "commondir")).catch(() => null))?.isFile() === true;
  return {
    isGitRepository: true,
    isLinkedWorktree: segments.includes("worktrees") || hasCommondir,
    isSubmoduleGitDir: segments.includes("modules"),
  };
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      regex += ".*";
      i += 1;
    } else if (ch === "*") regex += "[^/]*";
    else if (ch === "?") regex += "[^/]";
    else if ("\\^$+?.()|[]{}".includes(ch)) regex += `\\${ch}`;
    else regex += ch;
  }
  return new RegExp(`${regex}$`, "u");
}

function compileExclusions(rootRealPath: string, exclusions: readonly string[]) {
  const pathPrefixes: string[] = [];
  const regexes: RegExp[] = [];
  for (const raw of exclusions) {
    const trimmed = raw.trim().replace(/\/+$/u, "");
    if (!trimmed) continue;
    const posixPattern = trimmed.replaceAll("\\", "/");
    if (posixPattern.includes("*") || posixPattern.includes("?")) {
      regexes.push(globToRegExp(posixPattern));
    } else if (trimmed.startsWith("/")) {
      pathPrefixes.push(resolve(trimmed));
    } else {
      pathPrefixes.push(resolve(rootRealPath, trimmed));
      if (!posixPattern.includes("/")) regexes.push(globToRegExp(posixPattern));
    }
  }
  return { pathPrefixes, regexes };
}

function isExcludedCandidate(
  candidateRealPath: string,
  candidateLexicalPath: string,
  rootRealPath: string,
  compiled: ReturnType<typeof compileExclusions>,
): boolean {
  if (
    compiled.pathPrefixes.some(
      (p) => isPathInsideOrEqual(p, candidateRealPath) || isPathInsideOrEqual(p, candidateLexicalPath),
    )
  ) {
    return true;
  }
  if (compiled.regexes.length === 0) return false;
  const relPosix = toPosixPath(relative(rootRealPath, candidateRealPath));
  const base = basename(candidateRealPath);
  return compiled.regexes.some((re) => re.test(relPosix) || re.test(base));
}

async function collectSubmoduleRealPaths(repoRealPath: string): Promise<string[]> {
  const raw = await readFile(join(repoRealPath, ".gitmodules"), "utf8").catch(() => "");
  if (!raw) return [];
  return Promise.all(
    parseGitmodulesRelativePaths(raw).map(async (relPath) => {
      const candidate = resolve(repoRealPath, relPath);
      return realpath(candidate).catch(() => candidate);
    }),
  );
}

export async function discoverProjectRepositories(
  rootPath: string,
  options: DiscoverProjectRepositoriesOptions = {},
): Promise<DiscoveredRepository[]> {
  const resolvedInput = resolve(rootPath);
  if (!(await stat(resolvedInput)).isDirectory()) {
    throw new Error(`Project discovery root is not a directory: ${rootPath}`);
  }
  const rootRealPath = await realpath(resolvedInput);
  const maxDepth = clampInt(options.maxDepth, DEFAULT_DISCOVERY_MAX_DEPTH, 1, MAX_DISCOVERY_DEPTH);
  const maxVisited = clampInt(options.maxVisited, DEFAULT_DISCOVERY_MAX_VISITED, 1, MAX_DISCOVERY_VISITED);
  const maxResults = clampInt(options.maxResults, DEFAULT_DISCOVERY_MAX_RESULTS, 1, 500);
  const compiled = compileExclusions(rootRealPath, options.exclusions ?? []);

  const results: DiscoveredRepository[] = [];
  const seenRepos = new Set<string>();
  const visitedDirs = new Set<string>([rootRealPath]);
  const submodulePaths = new Set<string>(await collectSubmoduleRealPaths(rootRealPath));
  let visitedCount = 0;
  let truncated = false;

  const pushRepo = (real: string, rel: string, depth: number, relation: "root" | "child" | "sibling") => {
    seenRepos.add(real);
    results.push(
      discoveredRepositorySchema.parse({
        path: real,
        realPath: real,
        name: boundedName(basename(real)),
        relativePath: rel,
        depth,
        relation,
      }),
    );
  };

  if (options.includeRoot === true) {
    const rootGit = await inspectGitDirectoryMarker(rootRealPath);
    if (
      rootGit.isGitRepository &&
      !rootGit.isLinkedWorktree &&
      !rootGit.isSubmoduleGitDir &&
      !isExcludedCandidate(rootRealPath, resolvedInput, rootRealPath, compiled)
    ) {
      pushRepo(rootRealPath, ".", 0, "root");
    }
  }

  const queue: Array<{ dirRealPath: string; depth: number }> = [{ dirRealPath: rootRealPath, depth: 0 }];
  while (queue.length > 0) {
    if (visitedCount >= maxVisited || results.length >= maxResults) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    visitedCount += 1;

    const entries = await readdir(current.dirRealPath, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".") || DEFAULT_IGNORED_DIRECTORIES.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const lexical = join(current.dirRealPath, entry.name);
      if (!(await stat(lexical).catch(() => null))?.isDirectory()) continue;
      const childReal = await realpath(lexical).catch(() => null);
      if (!childReal || visitedDirs.has(childReal) || !isPathInsideOrEqual(rootRealPath, childReal)) continue;
      visitedDirs.add(childReal);

      if (isExcludedCandidate(childReal, lexical, rootRealPath, compiled) || submodulePaths.has(childReal)) {
        continue;
      }
      const marker = await inspectGitDirectoryMarker(childReal);
      if (marker.isLinkedWorktree || marker.isSubmoduleGitDir) continue;

      const nextDepth = current.depth + 1;
      if (marker.isGitRepository && !seenRepos.has(childReal)) {
        for (const sub of await collectSubmoduleRealPaths(childReal)) submodulePaths.add(sub);
        pushRepo(childReal, toPosixPath(relative(rootRealPath, childReal)), nextDepth, "child");
        if (results.length >= maxResults) {
          truncated = true;
          break;
        }
      }
      if (nextDepth < maxDepth) queue.push({ dirRealPath: childReal, depth: nextDepth });
    }
  }

  const realHome = await realpath(options.homeDir ?? homedir()).catch(() => options.homeDir ?? homedir());
  const realTmp = await realpath(tmpdir()).catch(() => tmpdir());
  const parentReal = dirname(rootRealPath);
  const defaultSiblings =
    parentReal !== rootRealPath && parentReal !== "/" && parentReal !== realHome && parentReal !== realTmp;
  if ((options.includeSiblings ?? defaultSiblings) && parentReal !== rootRealPath && parentReal !== "/") {
    if (visitedCount >= maxVisited || results.length >= maxResults) {
      truncated = true;
    } else {
      visitedCount += 1;
      const sibEntries = await readdir(parentReal, { withFileTypes: true }).catch(() => null);
      sibEntries?.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sibEntries ?? []) {
        if (results.length >= maxResults || visitedCount >= maxVisited) {
          truncated = true;
          break;
        }
        if (entry.name.startsWith(".") || DEFAULT_IGNORED_DIRECTORIES.has(entry.name)) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const lexical = join(parentReal, entry.name);
        if (!(await stat(lexical).catch(() => null))?.isDirectory()) continue;
        const sibReal = await realpath(lexical).catch(() => null);
        if (!sibReal || dirname(sibReal) !== parentReal || sibReal === rootRealPath || seenRepos.has(sibReal)) continue;
        if (isPathInsideOrEqual(sibReal, rootRealPath)) continue;
        if (isExcludedCandidate(sibReal, lexical, rootRealPath, compiled)) continue;

        const marker = await inspectGitDirectoryMarker(sibReal);
        if (!marker.isGitRepository || marker.isLinkedWorktree || marker.isSubmoduleGitDir) continue;
        pushRepo(sibReal, toPosixPath(relative(rootRealPath, sibReal)), 1, "sibling");
      }
    }
  }

  options.onStats?.({ visitedDirectories: visitedCount, truncated });
  return results;
}

const rawCodeWorkspaceSchema = z.object({
  folders: z.array(z.object({ path: z.string().optional(), name: z.string().optional() })).optional(),
});

export async function parseCodeWorkspaceSuggestions(
  codeWorkspaceFilePath: string,
  options: ParseCodeWorkspaceSuggestionsOptions = {},
): Promise<CodeWorkspaceSuggestion[]> {
  const absWorkspaceFile = resolve(codeWorkspaceFilePath);
  const fileInfo = await stat(absWorkspaceFile);
  if (!fileInfo.isFile()) throw new Error(`Code workspace path is not a regular file: ${codeWorkspaceFilePath}`);
  if (fileInfo.size > MAX_CODE_WORKSPACE_BYTES) {
    throw new Error(`Code workspace file exceeds maximum supported size (${MAX_CODE_WORKSPACE_BYTES} bytes).`);
  }
  const rawText = await readFile(absWorkspaceFile, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripJsoncCommentsAndTrailingCommas(rawText));
  } catch (error) {
    throw new Error(
      `Failed to parse .code-workspace file ${absWorkspaceFile}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const document = rawCodeWorkspaceSchema.parse(parsedJson);
  const baseDir = dirname(absWorkspaceFile);
  const rootDir = resolve(options.workspaceRoot ?? baseDir);
  const realWorkspaceRoot = await realpath(rootDir).catch(() => rootDir);

  const seen = new Set<string>();
  const suggestions: CodeWorkspaceSuggestion[] = [];
  for (const entry of document.folders ?? []) {
    const rawPath = entry.path?.trim();
    if (!rawPath || rawPath.includes("\0")) continue;
    const resolvedPath = resolve(baseDir, rawPath);
    const info = await stat(resolvedPath).catch(() => null);
    const exists = info !== null;
    const isDirectory = info?.isDirectory() === true;
    const real = exists ? await realpath(resolvedPath).catch(() => null) : null;
    const dedupeKey = real ?? resolvedPath;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const gitInfo = isDirectory
      ? await inspectGitDirectoryMarker(real ?? resolvedPath)
      : { isGitRepository: false, isLinkedWorktree: false };
    suggestions.push(
      codeWorkspaceSuggestionSchema.parse({
        name: boundedName(entry.name?.trim() || basename(resolvedPath)),
        rawPath,
        resolvedPath,
        realPath: real,
        exists,
        isDirectory,
        isGitRepository: gitInfo.isGitRepository,
        isLinkedWorktree: gitInfo.isLinkedWorktree,
        insideWorkspaceRoot: isPathInsideOrEqual(realWorkspaceRoot, real ?? resolvedPath),
        sourceWorkspaceFile: absWorkspaceFile,
      }),
    );
  }
  return suggestions;
}
