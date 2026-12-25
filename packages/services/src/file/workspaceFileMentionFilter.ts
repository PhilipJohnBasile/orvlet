import { extname } from "node:path";

const SKIPPED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".bzr",
  ".jj",
  ".sl",
  "node_modules",
  "bower_components",
  "jspm_packages",
  "__pycache__",
  "site-packages",
  "venv",
  "coverage",
  "htmlcov",
  "lcov-report",
  "cmakefiles",
  "pods",
  "deriveddata",
  "storybook-static",
  "playwright-report",
  "test-results",
  "allure-results",
  "allure-report",
  "cdk.out",
  "eggs",
  "pip-wheel-metadata",
  "wheels",
]);
const SKIPPED_DIRECTORY_PREFIXES = ["cmake-build-", "bazel-"];
const SKIPPED_DIRECTORY_SUFFIXES = [".egg-info", ".dist-info"];
const SKIPPED_FILE_NAMES = new Set(["coverage.out", "lcov.info"]);
const SKIPPED_FILE_EXTENSIONS = new Set([
  ".a",
  ".aar",
  ".beam",
  ".class",
  ".dll",
  ".dylib",
  ".ear",
  ".exe",
  ".gcda",
  ".gcno",
  ".gem",
  ".hi",
  ".idb",
  ".ilk",
  ".jar",
  ".lib",
  ".node",
  ".nupkg",
  ".o",
  ".obj",
  ".pdb",
  ".profdata",
  ".profraw",
  ".pyc",
  ".pyo",
  ".rlib",
  ".so",
  ".tsbuildinfo",
  ".war",
]);

export interface WorkspaceFileSearchEntry {
  name: string;
  path: string;
  relativePath: string;
  type: "file" | "directory";
}

export interface WorkspaceFileSearchDecision {
  include: boolean;
  traverse: boolean;
}

export interface WorkspaceFileSearchFilterContext {
  /**
   * `.orvletignore` rules take effect (true): the only source of truth for excluded directories is the rule document.
   * The incoming directory blacklist is removed (a node_modules/ removed by the user should be searchable again).
   * Only file-level rules (.env/binary suffix) still overlap with hidden directories.
   * fail-open (when the document is entirely unavailable / false, the blacklist is the fallback).
   */
  ignoreRulesActive: boolean;
  /**
   * "Show ignored files" (specs/t3-community-requests.md): include paths the ignore document
   * excludes, including hidden directories. VCS/dependency/cache folders and the secret-file guard
   * still apply, so revealing ignored files never widens what the agent may read.
   */
  includeIgnored?: boolean;
}

/**
 * The workspace file index depends only on this final filter, regardless of where the rules come from: built-in lists, profiles, or settings pages.
 * A custom rule should instead be injected as a separate complete implementation that replaces the default one, rather than being forcibly combined with the default blacklist.
 */
export interface WorkspaceFileSearchFilter {
  evaluate(
    entry: WorkspaceFileSearchEntry,
    context?: WorkspaceFileSearchFilterContext,
  ): WorkspaceFileSearchDecision;
}

function shouldSkipDirectory(name: string): boolean {
  const normalizedName = name.toLowerCase();
  return (
    SKIPPED_DIRECTORY_NAMES.has(normalizedName) ||
    SKIPPED_DIRECTORY_PREFIXES.some((prefix) => normalizedName.startsWith(prefix)) ||
    SKIPPED_DIRECTORY_SUFFIXES.some((suffix) => normalizedName.endsWith(suffix))
  );
}

function shouldSkipFile(name: string): boolean {
  const normalizedName = name.toLowerCase();
  return (
    normalizedName === ".env" ||
    normalizedName.startsWith(".env.") ||
    SKIPPED_FILE_NAMES.has(normalizedName) ||
    SKIPPED_FILE_EXTENSIONS.has(extname(normalizedName))
  );
}

function isInsideHiddenDirectory(relativePath: string): boolean {
  const segments = relativePath.split("/");
  const directorySegments = segments.slice(0, -1);
  return directorySegments.some((segment) => segment.startsWith("."));
}

export const defaultWorkspaceFileSearchFilter: WorkspaceFileSearchFilter = {
  evaluate(entry, context) {
    if (context?.includeIgnored === true) {
      if (entry.type === "directory") {
        if (shouldSkipDirectory(entry.name)) {
          return { include: false, traverse: false };
        }
        return { include: true, traverse: true };
      }
      return { include: !shouldSkipFile(entry.name), traverse: false };
    }
    if (entry.type === "directory") {
      // ignoreRulesActive: when set, the directory blacklist is dismissed — the only source for excluding directories is the .orvletignore rules document.
      if (!context?.ignoreRulesActive && shouldSkipDirectory(entry.name)) {
        return { include: false, traverse: false };
      }
      // If a disguised directory is found, the whole branch is pruned; valid files in the .github directory can no longer be found by name.
      // Hidden directories and their subdirectories are excluded from the candidate list but kept in history, allowing regular files to enter the index.
      const hiddenDirectory =
        entry.name.startsWith(".") || isInsideHiddenDirectory(entry.relativePath);
      return { include: !hiddenDirectory, traverse: true };
    }

    return { include: !shouldSkipFile(entry.name), traverse: false };
  },
};
