import { open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import type { ServiceLogger } from "../logger/serviceLogger.js";

/**
 * Single source of truth for workspace file search ignores.
 *
 * `.orvletignore` (workspace root, gitignore syntax) is the only rule file for the search index.
 * Orvlet never writes it into a project unasked: while it does not exist, the search uses the same
 * content in memory (the root `.gitignore` rules plus the default exclusions), and the file is
 * written only when the user saves it from Settings → Workspace file search. Once it exists,
 * changes to `.gitignore` no longer affect the search until the user "re-syncs from .gitignore".
 *
 * The rules are parsed by the `ignore` npm package (an implementation of gitignore spec 2.22, the same as ESLint):
 * covered patterns, `!` re-inclusion (a child file cannot be restored when its parent directory is excluded - the original git limitation), anchored/basename,
 * `**` cross-layer, trailing `/` on a directory, character classes and escapes forbidden in this repository's gitignore parsing.
 */

export const WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME = ".orvletignore";
const GITIGNORE_FILE_NAME = ".gitignore";

type WorkspaceFileIgnoreLogger = Pick<ServiceLogger, "info" | "warn">;

type WorkspaceFileSearchIgnoreRulesSource =
  | "file"
  | "defaults-from-gitignore"
  | "defaults-builtin"
  | "fallback-gitignore"
  | "fallback-builtin";

interface WorkspaceFileSearchIgnoreRules {
  matcher: Ignore;
  source: WorkspaceFileSearchIgnoreRulesSource;
}

interface WorkspaceFileSearchIgnoreContent {
  content: string;
  /** file: `.orvletignore` already existed; template: not yet created; content: the original content to be written out after saving. */
  source: "file" | "template";
}

/**
 * The default template's built-in exclusion rules: take the old defaultWorkspaceFileSearchFilter's directory
 * blacklist, guaranteeing that a workspace "created from scratch" behaves like the old default (node_modules/.git and the like are cut out).
 * Pre-configured in gitignore syntax (cmake-build-* and similar), equivalent to the old SKIPPED_DIRECTORY_PREFIXES.
 */
const BUILTIN_IGNORE_LINES = [
  ".git/",
  ".hg/",
  ".svn/",
  ".bzr/",
  ".jj/",
  ".sl/",
  "node_modules/",
  "bower_components/",
  "jspm_packages/",
  "__pycache__/",
  "site-packages/",
  "venv/",
  "coverage/",
  "htmlcov/",
  "lcov-report/",
  "cmakefiles/",
  "cmake-build-*/",
  "bazel-*/",
  "pods/",
  "deriveddata/",
  "storybook-static/",
  "playwright-report/",
  "test-results/",
  "allure-results/",
  "allure-report/",
  "cdk.out/",
  "*.egg-info/",
  "*.dist-info/",
  "eggs/",
  "pip-wheel-metadata/",
  "wheels/",
];

const TEMPLATE_HEADER = [
  "# Orvlet workspace search ignore rules (.orvletignore)",
  "# These rules use .gitignore syntax and scope Orvlet's @ file candidates, command palette and file search tree.",
  "# They do not affect file tree browsing, uploads, or agent access to files.",
  "# Editing .gitignore does not update this file automatically; use \"Sync from .gitignore\" in settings.",
  "",
];

/**
 * Section markers (matched by range; removing the markers degrades the matching button to a full rebuild):
 * "Sync from .gitignore" only rewrites the content under the SYNC marker;
 * "Restore default rules" only rewrites the default exclusion section between the two markers;
 * The customized rules area under the DEFAULTS marker is not changed by any button.
 */
const WORKSPACE_FILE_SEARCH_IGNORE_SYNC_MARKER =
  "# ===== ↑ Synchronized from the .gitignore above (only the section above is rewritten) =====";
const WORKSPACE_FILE_SEARCH_IGNORE_DEFAULTS_MARKER =
  "# ----- ↑ Orvlet built-in default exclusions (write custom rules below this line; they are never synchronized or reset) -----";

const CUSTOM_SECTION_HINT = "# Custom rules are written below this line (you can delete this hint)";

function buildBuiltinDefaultsSection(gitignoreContent: string | null): string {
  // On create/restore defaults: rules declared in the gitignore area are not repeated in the default section,
  // At most one copy of the rules per document — the user removes one place, which fully releases it, and it will not appear
  // as the confusion of "removing the default section node_modules/ but a gitignore copy area still hiding it".
  // Equivalent when: equal after trim, or differing only by a trailing '/' (node_modules covers node_modules/);
  // anchored (/node_modules/): if the write difference is not considered a duplicate, it is preferable to repeat the unambiguous rule.
  if (gitignoreContent === null) {
    return BUILTIN_IGNORE_LINES.join("\n");
  }
  const declared = new Set<string>();
  for (const rawLine of gitignoreContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) {
      continue;
    }
    declared.add(line);
    declared.add(line.replace(/\/$/, ""));
  }
  const deduped = BUILTIN_IGNORE_LINES.filter((line) => {
    const bare = line.replace(/\/$/, "");
    return !declared.has(line) && !declared.has(bare);
  });
  return deduped.join("\n");
}

/**
 * Building the initial `.orvletignore` content: a copy of `.gitignore` rules + a two-marker division (default exclusion section / customized area).
 * The additional default section is a behavioral compatibility requirement: `.gitignore` does not declare node_modules; the directory's storage is only strictly copied,
 * dependent directories will be caught by the full scan (causing a performance problem from rescanning the whole storage again); the default section is shipped with the file
 * and delivered to the user to edit; removing it then releases and maintains the promise of "single source of truth, no code-level merging".
 * It is written before the `.gitignore` rules area (see `buildBuiltinDefaultsSection`).
 */
function buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent: string | null): string {
  const gitignoreSection =
    gitignoreContent !== null && gitignoreContent.trim().length > 0
      ? gitignoreContent.endsWith("\n")
        ? gitignoreContent
        : `${gitignoreContent}\n`
      : `${TEMPLATE_HEADER.join("\n")}\n`;
  return [
    gitignoreSection,
    WORKSPACE_FILE_SEARCH_IGNORE_SYNC_MARKER,
    buildBuiltinDefaultsSection(gitignoreContent),
    WORKSPACE_FILE_SEARCH_IGNORE_DEFAULTS_MARKER,
    CUSTOM_SECTION_HINT,
    "",
  ].join("\n");
}

interface SplitWorkspaceFileSearchIgnoreSections {
  gitignoreSection: string;
  defaultsSection: string;
  customSection: string;
}

/** Divide the file by double tag; any tag is missing (Old format)/Remove the user) null, The calling party is degraded to the overall reconstruction. */
function splitWorkspaceFileSearchIgnoreSections(
  content: string,
): SplitWorkspaceFileSearchIgnoreSections | null {
  const lines = content.split(/\r?\n/);
  const syncIndex = lines.findIndex((line) =>
    line.trim() === WORKSPACE_FILE_SEARCH_IGNORE_SYNC_MARKER,
  );
  const defaultsIndex = lines.findIndex((line) =>
    line.trim() === WORKSPACE_FILE_SEARCH_IGNORE_DEFAULTS_MARKER,
  );
  if (syncIndex === -1 || defaultsIndex === -1 || defaultsIndex <= syncIndex) {
    return null;
  }
  return {
    gitignoreSection: lines.slice(0, syncIndex).join("\n"),
    defaultsSection: lines
      .slice(syncIndex + 1, defaultsIndex)
      .join("\n")
      .trim(),
    customSection: lines
      .slice(defaultsIndex + 1)
      .join("\n")
      .replace(/^\n+/, ""),
  };
}

/**
 * Synchronize from .gitignore: rewrites only the section marked by SYNC comments.
 * The default exclusion section and custom zone are retained (the user’s default section deletion is not affected).
 * When the label is missing, it is degraded to the overall initial content rebuilding (unstructured positioning divisions).
 */
function syncWorkspaceFileSearchIgnoreFromGitignore(
  currentContent: string,
  gitignoreContent: string | null,
): string {
  const sections = splitWorkspaceFileSearchIgnoreSections(currentContent);
  if (!sections) {
    return buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent);
  }
  const gitignoreSection =
    gitignoreContent !== null && gitignoreContent.trim().length > 0
      ? gitignoreContent.endsWith("\n")
        ? gitignoreContent
        : `${gitignoreContent}\n`
      : `${TEMPLATE_HEADER.join("\n")}\n`;
  return [
    gitignoreSection,
    WORKSPACE_FILE_SEARCH_IGNORE_SYNC_MARKER,
    sections.defaultsSection,
    WORKSPACE_FILE_SEARCH_IGNORE_DEFAULTS_MARKER,
    sections.customSection,
  ]
    .join("\n")
    .replace(/\n+$/, "\n");
}

/**
 * "Restore default rules: Restore only default exclusion sections to the built-in list, gitignore Area and customized area are preserved.
 * When the label is missing, it is degraded to the overall initial content rebuilding.
 */
function resetWorkspaceFileSearchIgnoreDefaults(
  currentContent: string,
  gitignoreContent: string | null,
): string {
  const sections = splitWorkspaceFileSearchIgnoreSections(currentContent);
  if (!sections) {
    return buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent);
  }
  // Recovered as current gitignore The rules of the area are to be calculated: gitignore The declared line does not repeat the default section;
  // If the user has .gitignore Remove it node_modules Then, when the default section returns it (the bottom back).
  return [
    sections.gitignoreSection,
    WORKSPACE_FILE_SEARCH_IGNORE_SYNC_MARKER,
    buildBuiltinDefaultsSection(sections.gitignoreSection),
    WORKSPACE_FILE_SEARCH_IGNORE_DEFAULTS_MARKER,
    sections.customSection,
  ]
    .join("\n")
    .replace(/\n+$/, "\n");
}

// ignore The pack index.d.ts in nodenext to down default import Analyze the name space as a module (no call signature),
// when operating default It is the factory function itself Node ESM interop Here is a clear shortening of the factory signature.
const createIgnoreMatcher: () => Ignore = ignoreFactory as unknown as () => Ignore;

function buildIgnoreMatcher(content: string): Ignore {
  return createIgnoreMatcher().add(content);
}

function isNotFoundError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Atomic Writing: In the target directory to write temporary documents ( flush + close)after rename Replacement, see
 * workspace-hook-mutation.ts The model is guaranteed Runtime/The settings page does not see the semi-finished rule file.
 */
async function atomicWriteIgnoreFile(path: string, content: string): Promise<void> {
  const directory = dirname(path);
  const tempPath = resolve(
    directory,
    `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, "wx", 0o644);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Loads the search rules before a scan. A missing `.orvletignore` is never created here: the rules
 * are the settings page's initial content (`.gitignore` rules plus the default exclusions), in
 * memory. A read failure (read-only file system, permissions) falls back to `.gitignore` alone,
 * then to the built-in defaults; a failure never makes the file search fail.
 */
export async function loadWorkspaceFileSearchIgnoreRules(
  rootPath: string,
  logger?: WorkspaceFileIgnoreLogger,
): Promise<WorkspaceFileSearchIgnoreRules> {
  const ignorePath = resolve(rootPath, WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME);

  const degradeToInMemory = async (
    reason: string,
    error: unknown,
  ): Promise<WorkspaceFileSearchIgnoreRules> => {
    const gitignoreContent = await readOptionalFile(resolve(rootPath, GITIGNORE_FILE_NAME)).catch(
      () => null,
    );
    if (gitignoreContent !== null) {
      logger?.warn(
        undefined,
        `[workspace-file-ignore] ${reason}, Reduction for operation .gitignore The Rules`,
        error,
      );
      return {
        matcher: buildIgnoreMatcher(gitignoreContent),
        source: "fallback-gitignore",
      };
    }
    logger?.warn(undefined, `[workspace-file-ignore] ${reason}, Downloading is built-in default ignoring the rules`, error);
    const template = buildWorkspaceFileSearchIgnoreTemplate(null);
    return {
      matcher: buildIgnoreMatcher(template),
      source: "fallback-builtin",
    };
  };

  let existing: string | null;
  try {
    existing = await readOptionalFile(ignorePath);
  } catch (error) {
    return degradeToInMemory(`to read ${WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME} failed`, error);
  }
  if (existing !== null) {
    return { matcher: buildIgnoreMatcher(existing), source: "file" };
  }

  const gitignoreContent = await readOptionalFile(resolve(rootPath, GITIGNORE_FILE_NAME)).catch(
    () => null,
  );
  // Same rules the settings page previews for a project without the file; nothing is written.
  return {
    matcher: buildIgnoreMatcher(buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent)),
    source: gitignoreContent !== null ? "defaults-from-gitignore" : "defaults-builtin",
  };
}

/**
 * Determines whether the relative path is ignored. The directory must pass the path with the tail slash ( gitignore dirOnly The rules only match the directory),
 * relativePath Callers are guaranteed to posix The Division ( fileService of normalizeRelativePath has been converted).
 */
export function isWorkspaceFileSearchPathIgnored(
  rules: WorkspaceFileSearchIgnoreRules,
  relativePath: string,
  type: "file" | "directory",
): boolean {
  return type === "directory"
    ? rules.matcher.ignores(`${relativePath}/`)
    : rules.matcher.ignores(relativePath);
}

/** Set page read: Returning the original content preview when the file does not exist ( source: template), Not to fall. */
export async function readWorkspaceFileSearchIgnore(
  rootPath: string,
): Promise<WorkspaceFileSearchIgnoreContent> {
  const ignorePath = resolve(rootPath, WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME);
  const existing = await readOptionalFile(ignorePath);
  if (existing !== null) {
    return { content: existing, source: "file" };
  }
  const gitignoreContent = await readOptionalFile(resolve(rootPath, GITIGNORE_FILE_NAME)).catch(
    () => null,
  );
  return {
    content: buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent),
    source: "template",
  };
}

type WorkspaceFileSearchIgnoreTransform = "sync-gitignore" | "reset-defaults";

/**
 * Set page division operation (return the new content to fill the editing box, save until it is discharged):
 * sync-gitignore Only rewrite gitignore the synchronic area; reset-defaults Only reinstall the default exclusion section;
 * Both keeps the user content outside the label, detailed contracts of each pure function.
 */
export async function transformWorkspaceFileSearchIgnore(
  rootPath: string,
  transform: WorkspaceFileSearchIgnoreTransform,
): Promise<{ content: string }> {
  const ignorePath = resolve(rootPath, WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME);
  const existing = await readOptionalFile(ignorePath).catch(() => null);
  const gitignoreContent = await readOptionalFile(resolve(rootPath, GITIGNORE_FILE_NAME)).catch(
    () => null,
  );
  const currentContent = existing ?? buildWorkspaceFileSearchIgnoreTemplate(gitignoreContent);
  const content =
    transform === "sync-gitignore"
      ? syncWorkspaceFileSearchIgnoreFromGitignore(currentContent, gitignoreContent)
      : resetWorkspaceFileSearchIgnoreDefaults(currentContent, gitignoreContent);
  return { content };
}

/** Settings page save: Atomic writes the entire file, the next scan reading is new content. */
export async function writeWorkspaceFileSearchIgnore(
  rootPath: string,
  content: string,
): Promise<void> {
  const ignorePath = resolve(rootPath, WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME);
  await atomicWriteIgnoreFile(ignorePath, content);
}
