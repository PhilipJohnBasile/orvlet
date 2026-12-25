// Clean-room Qwen file-editing helpers (`specs/qwen-execution-hardening.md`).
// Unicode space/dash normalization, bidirectional `\uXXXX` escape support, clean-line deletion,
// and ±4-line post-edit confirmation snippets.

import { isAbsolute, resolve } from "node:path";
import type { FileSystemSearchTextEntry } from "@orvlet/contracts";
import { findLatestReadFileState, setReadFileStateEntry } from "./read-file-state.js";
import type { ReadFileStateMap } from "./types.js";

const UNICODE_SPACES_PATTERN = /[\u3000\u00a0]/gu;
const UNICODE_DASHES_PATTERN = /[\u2010-\u2015\u2212]/gu;

/** Normalizes full-width/non-breaking spaces and Unicode dashes to ASCII equivalents. */
export function normalizeQwenUnicodePunctuation(value: string): string {
  return value.replace(UNICODE_SPACES_PATTERN, " ").replace(UNICODE_DASHES_PATTERN, "-");
}

/** Escapes non-ASCII BMP code units to lowercase `\uXXXX` sequences for bidirectional matching. */
export function escapeNonAsciiToUnicodeEscapes(value: string): string {
  let out = "";
  let changed = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x7f) {
      changed = true;
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += value[index]!;
    }
  }
  return changed ? out : value;
}

/**
 * When deleting text (`newString === ""`), consumes at most one adjacent newline so removing an
 * entire line does not leave an orphaned blank line behind.
 */
export function maybeAugmentOldStringForDeletion(
  content: string,
  oldString: string,
  newString: string,
): string {
  if (newString !== "" || oldString.length === 0) return oldString;
  if (!oldString.endsWith("\n") && content.includes(`${oldString}\n`)) {
    return `${oldString}\n`;
  }
  if (!oldString.startsWith("\n") && content.includes(`\n${oldString}`)) {
    const idx = content.indexOf(`\n${oldString}`);
    if (idx + 1 + oldString.length === content.length) {
      return `\n${oldString}`;
    }
  }
  return oldString;
}

/**
 * Formats a concise ±`radius` (default 4) line-numbered confirmation snippet around the edited
 * region so models can verify surrounding indentation and syntax without a follow-up `Read`.
 */
export function formatEditConfirmationSnippet(input: {
  readonly newContent: string;
  readonly editedText: string;
  readonly startLineHint?: number;
  readonly radius?: number;
}): string {
  const radius = input.radius ?? 4;
  const lines = input.newContent.split("\n");
  if (lines.length === 0) return "";

  let startLine = 1;
  let endLine = 1;
  if (input.startLineHint !== undefined && input.startLineHint >= 1) {
    startLine = Math.min(lines.length, input.startLineHint);
    const span = input.editedText.length > 0 ? input.editedText.split("\n").length : 1;
    endLine = Math.min(lines.length, startLine + span - 1);
  } else if (input.editedText.length > 0) {
    const offset = input.newContent.indexOf(input.editedText);
    if (offset >= 0) {
      startLine = input.newContent.slice(0, offset).split("\n").length;
      endLine = Math.min(lines.length, startLine + input.editedText.split("\n").length - 1);
    }
  }

  const from = Math.max(1, startLine - radius);
  const to = Math.min(lines.length, endLine + radius);
  const snippetLines: string[] = [];
  for (let lineNo = from; lineNo <= to; lineNo += 1) {
    snippetLines.push(`${lineNo}\t${lines[lineNo - 1] ?? ""}`);
  }
  return snippetLines.join("\n");
}

/**
 * Grants narrow `Grep` (`output_mode: "content"`) read credit strictly for literal unique `Edit`
 * checks (`specs/qwen-execution-hardening.md`). Entries are marked `isPartialView: true` so
 * full-file `Write` overwrites still require an explicit full `Read`, and existing `Read`/`Edit`/`Write`
 * snapshots are never downgraded.
 */
export function recordGrepContentReadCredit(
  readFileState: ReadFileStateMap | undefined,
  entries: readonly FileSystemSearchTextEntry[],
  workingDirectory: string,
): void {
  if (!readFileState || entries.length === 0) return;
  const linesByFile = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.path || typeof entry.text !== "string") continue;
    const resolved = isAbsolute(entry.path) ? entry.path : resolve(workingDirectory, entry.path);
    const bucket = linesByFile.get(resolved) ?? [];
    bucket.push(entry.text);
    linesByFile.set(resolved, bucket);
    if (linesByFile.size >= 32) break;
  }
  const now = new Date();
  for (const [resolvedPath, lines] of linesByFile) {
    const existing = findLatestReadFileState(readFileState, resolvedPath);
    if (existing && existing.sourceTool !== "Grep" && !existing.isPartialView) continue;
    setReadFileStateEntry(readFileState, {
      path: resolvedPath,
      content: lines.join("\n"),
      isPartialView: true,
      readAt: now,
      sourceTool: "Grep",
    });
  }
}
