// Workspace walk for one wiki run (specs/repo-wiki.md, "Walk"). Read-only: prunes VCS /
// dependency / build-output and gitignored directories, never follows a symlinked directory,
// and never reads the bytes of a symlinked or name-refused file — those reach the pure builder
// as empty records so it reports them in `excluded[]` without their contents.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import {
  REPO_WIKI_FILE_MAX_CHARS,
  repoWikiExclusionReason,
  type RepoWikiFile,
} from "@orvlet/shared/repo-wiki";

// The package's default export is callable at runtime; its typings describe a namespace.
const createIgnoreMatcher: () => Ignore = ignoreFactory as unknown as () => Ignore;

const PRUNED_DIRECTORIES = new Set([".git", "node_modules", "dist", "build", "out", "target"]);
const MAX_DIRECTORIES = 20_000;

export interface RepoWikiWalkResult {
  files: RepoWikiFile[];
  /** Root `.gitignore` lines, passed to the builder/planner as the second line of defence. */
  gitignorePatterns: string[];
}

export interface RepoWikiWalkOptions {
  signal: AbortSignal;
  /** Test seam: awaited before each included-candidate file is read. */
  onFileRead?: (path: string) => Promise<void>;
}

interface IgnoreScope {
  base: string;
  matcher: Ignore;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Building the repository wiki was cancelled.");
}

function ignoredBy(scopes: readonly IgnoreScope[], relativePath: string, folder: boolean): boolean {
  for (const scope of scopes) {
    const local = scope.base ? relativePath.slice(scope.base.length + 1) : relativePath;
    if (!local) continue;
    if (scope.matcher.ignores(folder ? `${local}/` : local)) return true;
  }
  return false;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export async function walkRepoWikiFiles(
  root: string,
  options: RepoWikiWalkOptions,
): Promise<RepoWikiWalkResult> {
  const files: RepoWikiFile[] = [];
  let directories = 0;
  const rootGitignore = await readFile(join(root, ".gitignore"), "utf8").catch(() => undefined);
  const gitignorePatterns = rootGitignore === undefined ? [] : rootGitignore.split("\n");

  const readCandidate = async (absolute: string, path: string): Promise<void> => {
    throwIfAborted(options.signal);
    await options.onFileRead?.(path);
    throwIfAborted(options.signal);
    const info = await stat(absolute).catch(() => undefined);
    if (!info?.isFile()) return;
    if (info.size > REPO_WIKI_FILE_MAX_CHARS) {
      // Over the builder's limit: report it through the builder without reading the bytes.
      files.push({ path, text: "x".repeat(REPO_WIKI_FILE_MAX_CHARS + 1) });
      return;
    }
    const bytes = await readFile(absolute).catch(() => undefined);
    if (bytes === undefined) return;
    files.push({ path, text: bytes.toString("utf8") });
  };

  const walk = async (folder: string, scopes: IgnoreScope[]): Promise<void> => {
    throwIfAborted(options.signal);
    if (++directories > MAX_DIRECTORIES)
      throw new Error(
        `More than ${MAX_DIRECTORIES.toLocaleString("en-US")} folders; the walk stopped.`,
      );
    const relativeFolder = relative(root, folder).split(sep).join("/");
    const nestedGitignore =
      relativeFolder === ""
        ? rootGitignore
        : await readFile(join(folder, ".gitignore"), "utf8").catch(() => undefined);
    const active =
      nestedGitignore === undefined
        ? scopes
        : [
            ...scopes,
            { base: relativeFolder, matcher: createIgnoreMatcher().add(nestedGitignore) },
          ];
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      throwIfAborted(options.signal);
      const absolute = join(folder, entry.name);
      const path = relative(root, absolute).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        const target = await stat(absolute).catch(() => undefined);
        if (target?.isFile() || target?.isDirectory()) {
          files.push({ path, text: "", symlink: true });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (PRUNED_DIRECTORIES.has(entry.name)) continue;
        if (ignoredBy(active, path, true)) continue;
        await walk(absolute, active);
        continue;
      }
      if (!entry.isFile()) continue;
      if (ignoredBy(active, path, false)) continue;
      // Name-based refusals (secret name, walk-level) never have their bytes read; the builder
      // records the same reason from the empty record.
      const refusedByName = repoWikiExclusionReason({ path, text: "" });
      if (refusedByName) {
        files.push({ path, text: "" });
        continue;
      }
      await readCandidate(absolute, path);
      if (files.length % 25 === 0) await yieldToEventLoop();
    }
  };

  await walk(root, []);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, gitignorePatterns };
}
