// Builds `git apply` patches for selected hunks and lines (specs/review-and-diff.md).
// Pure functions: no I/O, so every edge case is unit tested without a repository.
import type { GitDiffFilePatch, GitDiffHunk, GitDiffHunkLine } from "@orvlet/shared";

export interface HunkPatchSelection {
  hunk: GitDiffHunk;
  /** Indices into hunk.lines; null selects every changed line. */
  lineIndices: ReadonlySet<number> | null;
}

export type HunkPatchResult =
  | { ok: true; patch: string; changedLineCount: number }
  | { ok: false; message: string };

interface EmittedLine {
  prefix: " " | "+" | "-";
  text: string;
  noNewlineAtEnd: boolean;
}

/** Quotes a path the way Git does (C-style, UTF-8 bytes above 0x7f as octal) when it needs quoting. */
export function quoteGitPath(path: string): string {
  const bytes = new TextEncoder().encode(path);
  let needsQuote = false;
  let body = "";
  for (const byte of bytes) {
    if (byte === 0x22 || byte === 0x5c) {
      needsQuote = true;
      body += `\\${String.fromCharCode(byte)}`;
    } else if (byte === 0x09) {
      needsQuote = true;
      body += "\\t";
    } else if (byte === 0x0a) {
      needsQuote = true;
      body += "\\n";
    } else if (byte < 0x20 || byte >= 0x7f) {
      needsQuote = true;
      body += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      body += String.fromCharCode(byte);
    }
  }
  return needsQuote ? `"${body}"` : path;
}

function isChanged(line: GitDiffHunkLine): boolean {
  return line.kind !== "context";
}

/**
 * Forward (stage): unselected removals become context, unselected additions are dropped.
 * Reverse (unstage/revert, applied with -R): unselected additions become context, unselected removals are dropped.
 */
function emitHunkLines(
  selection: HunkPatchSelection,
  reverse: boolean,
): { lines: EmittedLine[]; changed: number } {
  const lines: EmittedLine[] = [];
  let changed = 0;
  selection.hunk.lines.forEach((line, index) => {
    const selected = !isChanged(line) || selection.lineIndices === null || selection.lineIndices.has(index);
    if (line.kind === "context") {
      lines.push({ prefix: " ", text: line.text, noNewlineAtEnd: line.noNewlineAtEnd });
      return;
    }
    if (selected) {
      changed += 1;
      lines.push({
        prefix: line.kind === "add" ? "+" : "-",
        text: line.text,
        noNewlineAtEnd: line.noNewlineAtEnd,
      });
      return;
    }
    const becomesContext = reverse ? line.kind === "add" : line.kind === "remove";
    if (becomesContext) {
      lines.push({ prefix: " ", text: line.text, noNewlineAtEnd: line.noNewlineAtEnd });
    }
  });
  return { lines, changed };
}

function isWholeFileSelection(file: GitDiffFilePatch, selections: readonly HunkPatchSelection[]): boolean {
  if (selections.length !== file.hunks.length) {
    return false;
  }
  return selections.every((selection) => {
    if (selection.lineIndices === null) {
      return true;
    }
    return selection.hunk.lines.every(
      (line, index) => !isChanged(line) || selection.lineIndices!.has(index),
    );
  });
}

function buildHeader(file: GitDiffFilePatch, wholeFile: boolean): string[] | { error: string } {
  if (file.isDeletedFile && !wholeFile) {
    return { error: "Select the whole deletion, or unstage/revert the whole file." };
  }
  const keepOriginal = !file.isRename && (wholeFile || (!file.isNewFile && !file.isDeletedFile));
  if (keepOriginal) {
    // The index line names blobs of the full change; partial patches are verified by context instead.
    return file.headerLines.filter((line) => !line.startsWith("index "));
  }
  const path = file.newPath ?? file.oldPath;
  if (!path) {
    return { error: "The diff does not name the file." };
  }
  const quoted = quoteGitPath(path);
  const aPath = quoted.startsWith('"') ? `"a/${quoted.slice(1)}` : `a/${quoted}`;
  const bPath = quoted.startsWith('"') ? `"b/${quoted.slice(1)}` : `b/${quoted}`;
  // A rename is applied as a modification of the new path, and a partial new file as a modification
  // of the file that already exists at the target, so a hunk never undoes a rename or deletes a file.
  const modeLines = file.headerLines.filter(
    (line) => line.startsWith("old mode ") || line.startsWith("new mode "),
  );
  return [`diff --git ${aPath} ${bPath}`, ...modeLines, `--- ${aPath}`, `+++ ${bPath}`];
}

export function buildHunkPatch(params: {
  file: GitDiffFilePatch;
  selections: readonly HunkPatchSelection[];
  reverse: boolean;
}): HunkPatchResult {
  const { file, reverse } = params;
  if (file.isBinary) {
    return { ok: false, message: "Binary files have no hunks." };
  }
  // Keep file order so line offsets accumulate correctly.
  const selections = [...params.selections].sort(
    (left, right) => file.hunks.indexOf(left.hunk) - file.hunks.indexOf(right.hunk),
  );
  if (selections.length === 0) {
    return { ok: false, message: "No hunk was selected." };
  }
  const header = buildHeader(file, isWholeFileSelection(file, selections));
  if (!Array.isArray(header)) {
    return { ok: false, message: header.error };
  }

  const out: string[] = [...header];
  let delta = 0;
  let changedLineCount = 0;
  for (const selection of selections) {
    const { lines, changed } = emitHunkLines(selection, reverse);
    if (changed === 0) {
      continue;
    }
    changedLineCount += changed;
    const oldCount = lines.filter((line) => line.prefix !== "+").length;
    const newCount = lines.filter((line) => line.prefix !== "-").length;
    const { hunk } = selection;
    let oldFirst: number;
    let newFirst: number;
    if (reverse) {
      // The new side is what exists in the target, so its position is exact.
      newFirst = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
      oldFirst = newFirst - delta;
    } else {
      oldFirst = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
      newFirst = oldFirst + delta;
    }
    delta += newCount - oldCount;
    const oldStart = oldCount === 0 ? oldFirst - 1 : oldFirst;
    const newStart = newCount === 0 ? newFirst - 1 : newFirst;
    const section = hunk.section ? ` ${hunk.section}` : "";
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${section}`);
    for (const line of lines) {
      out.push(`${line.prefix}${line.text}`);
      if (line.noNewlineAtEnd) {
        out.push("\\ No newline at end of file");
      }
    }
  }
  if (changedLineCount === 0) {
    return { ok: false, message: "No changed line was selected." };
  }
  return { ok: true, patch: `${out.join("\n")}\n`, changedLineCount };
}
