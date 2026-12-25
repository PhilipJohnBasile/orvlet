// File selection and rewriting for ast_grep / ast_edit (specs/patch-and-structural-edit-tools.md).
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  isFileSystemPortError,
  STRUCTURAL_LANGUAGE_EXTENSIONS,
  type DiffHunk,
  type StructuralLanguage,
  type StructuralMatch,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { toolTrace } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";

export const MAX_FILES_SCANNED = 5_000;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Folders never searched unless `path` points inside them: dependencies, builds and caches. */
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);

export interface StructuralTargets {
  /** Absolute paths, sorted. */
  files: string[];
  truncated: boolean;
  secretFilesSkipped: number;
}

export type StructuralTargetResult = StructuralTargets | { error: string };

function isInsideSkippedFolder(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel.split(sep).slice(0, -1).some((segment) => SKIPPED_FOLDERS.has(segment));
}

/** The files a structural tool call reads: one named file, or the language's files in a folder. */
export async function listStructuralTargets(
  context: ToolExecutionContext,
  language: StructuralLanguage,
  path: string | undefined,
  glob: string | undefined,
): Promise<StructuralTargetResult> {
  const fileSystemPort = context.fileSystemPort!;
  const target = resolveWorkspacePath({
    inputPath: path?.trim() || ".",
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  let kind: string;
  try {
    kind = (await fileSystemPort.stat({ path: target, trace: toolTrace(context) }, { signal: context.abortSignal })).kind;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return { error: `${path ?? target} does not exist.` };
    throw error;
  }
  // A named file was checked by the permission layer (a secret file asks first).
  if (kind !== "directory") return { files: [target], truncated: false, secretFilesSkipped: 0 };

  const extensions = STRUCTURAL_LANGUAGE_EXTENSIONS[language];
  const pattern = glob?.trim() || `**/*.{${extensions.join(",")}}`;
  const listed = await fileSystemPort.searchFiles(
    { path: target, pattern, maxResults: MAX_FILES_SCANNED * 4, trace: toolTrace(context) },
    { signal: context.abortSignal },
  );
  let secretFilesSkipped = 0;
  const files: string[] = [];
  for (const entry of listed.files) {
    const file = isAbsolute(entry) ? entry : resolve(target, entry);
    const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
    if (!extensions.includes(extension)) continue;
    if (isInsideSkippedFolder(target, file)) continue;
    if (isSecretFilePath(file)) {
      secretFilesSkipped += 1;
      continue;
    }
    files.push(file);
  }
  files.sort();
  return {
    files: files.slice(0, MAX_FILES_SCANNED),
    truncated: listed.truncated || files.length > MAX_FILES_SCANNED,
    secretFilesSkipped,
  };
}

const TEMPLATE_VARIABLE = /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/gu;

/** The rewrite text for one match: `$NAME` and `$$$NAME` replaced by what they matched. */
export function substituteRewrite(template: string, metaVariables: Readonly<Record<string, string>>): string {
  return template.replace(TEMPLATE_VARIABLE, (whole, multiple: string | undefined, single: string | undefined) => {
    const name = multiple ?? single!;
    return Object.hasOwn(metaVariables, name) ? metaVariables[name]! : whole;
  });
}

/**
 * Applies a rewrite to every match, outermost first: a match inside an earlier match is left out,
 * because the outer replacement already covers it.
 */
export function rewriteMatches(
  source: string,
  matches: readonly StructuralMatch[],
  template: string,
): { content: string; replacements: number } {
  const ordered = [...matches].sort((left, right) => left.startIndex - right.startIndex || right.endIndex - left.endIndex);
  let cursor = 0;
  let replacements = 0;
  const parts: string[] = [];
  for (const match of ordered) {
    if (match.startIndex < cursor) continue;
    parts.push(source.slice(cursor, match.startIndex), substituteRewrite(template, match.metaVariables));
    cursor = match.endIndex;
    replacements += 1;
  }
  parts.push(source.slice(cursor));
  return { content: parts.join(""), replacements };
}

/** A unified diff for the model, from structured hunks. */
export function formatUnifiedDiff(displayPath: string, hunks: readonly DiffHunk[]): string {
  const lines = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  for (const hunk of hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
  }
  return lines.join("\n");
}

/** The path relative to the working directory when it is inside it. */
export function displayPathOf(context: ToolExecutionContext, file: string): string {
  const rel = relative(context.workingDirectory, file);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : file;
}
