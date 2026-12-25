// `/codesearch` (specs/review-feedback.md, section 3): a workspace code search with the agent's own
// file system adapter, the same bundled ripgrep (with its JavaScript fallback) the Grep tool uses.
// Files that may contain secrets are left out by name, as a folder Grep does. Read-only.
import { isAbsolute, relative } from "node:path";
import { createNodeFileSystemAdapter } from "@orvlet/adapters/fs";
import {
  CODE_SEARCH_MAX_LINE_CHARS,
  CODE_SEARCH_MAX_RESULTS,
  CODE_SEARCH_METHOD,
  isSecretFilePath,
  orvletCodeSearchParamsSchema,
  type OrvletCodeSearchResult,
} from "@orvlet/shared";
import { parseParams } from "./server-types.js";

export { CODE_SEARCH_METHOD };

const CODE_SEARCH_TIMEOUT_MS = 30_000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function displayPath(path: string, root: string): string {
  if (!isAbsolute(path)) return path;
  const inside = relative(root, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
}

function clampLine(text: string): string {
  const flat = text.replace(/\r?\n$/, "");
  return flat.length <= CODE_SEARCH_MAX_LINE_CHARS ? flat : `${flat.slice(0, CODE_SEARCH_MAX_LINE_CHARS)}…`;
}

export async function codeSearchOp(
  rawParams: unknown,
  fileSystem: Pick<ReturnType<typeof createNodeFileSystemAdapter>, "searchText"> = createNodeFileSystemAdapter(),
): Promise<OrvletCodeSearchResult> {
  const params = parseParams(orvletCodeSearchParamsSchema, rawParams);
  const root = params.workspace.workspacePath;
  const pattern = params.literal ? escapeRegExp(params.pattern) : params.pattern;
  try {
    new RegExp(pattern);
  } catch (error) {
    return { ok: false, message: `The pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}` };
  }
  const signal = AbortSignal.timeout(CODE_SEARCH_TIMEOUT_MS);
  try {
    const result = await fileSystem.searchText(
      {
        path: root,
        pattern,
        ...(params.glob ? { glob: params.glob } : {}),
        outputMode: "content",
        showLineNumbers: true,
        ...(params.ignoreCase ? { ignoreCase: true } : {}),
        // One extra so the result can say it was cut.
        headLimit: CODE_SEARCH_MAX_RESULTS + 1,
      },
      { signal },
    );
    const secretFiles = new Set<string>();
    const matches: { path: string; line: number; text: string }[] = [];
    for (const entry of result.entries) {
      if (entry.lineNumber === undefined || entry.text === undefined || entry.matched === false) continue;
      if (isSecretFilePath(entry.path)) {
        secretFiles.add(entry.path);
        continue;
      }
      matches.push({ path: displayPath(entry.path, root), line: entry.lineNumber, text: clampLine(entry.text) });
    }
    return {
      ok: true,
      matches: matches.slice(0, CODE_SEARCH_MAX_RESULTS),
      truncated: result.truncated || matches.length > CODE_SEARCH_MAX_RESULTS,
      secretFilesLeftOut: secretFiles.size,
      durationMs: result.durationMs,
    };
  } catch (error) {
    return {
      ok: false,
      message: signal.aborted
        ? "The search took longer than 30 seconds and was stopped."
        : `The search failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
