// Unified diffs: every file and hunk header, changed lines while they fit, lockfiles collapsed.
import {
  clipLine,
  DIFF_HUNK_NOTE_CHARS,
  HEAD_CONTEXT_LINES,
  NOTE_OVERHEAD_CHARS,
  omittedCriticalNote,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
} from "./shared.js";

// Unified diffs
// --------------------------------------------------------------------------------------------

export const DIFF_FILE_HEADER =
  /^(?:diff --git |diff -|index [0-9a-f]+\.\.|--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename (?:from|to) |copy (?:from|to) |Binary files )/;
export const HUNK_HEADER = /^@@@? -\d+(?:,\d+)? (?:-\d+(?:,\d+)? )?\+\d+(?:,\d+)? @@@?/;
/** Old and new line counts of a two-way hunk header (`@@ -1,5 +1,7 @@`). */
export const HUNK_COUNTS = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
export const LOCKFILE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|composer\.lock|go\.sum|Package\.resolved|Podfile\.lock|mix\.lock|pubspec\.lock|flake\.lock|packages\.lock\.json)$/;

export function isUnifiedDiff(lines: readonly string[]): boolean {
  let hasHunk = false;
  let hasFile = false;
  for (const line of lines) {
    if (HUNK_HEADER.test(line)) hasHunk = true;
    else if (/^(?:diff --git |\+\+\+ |--- )/.test(line)) hasFile = true;
    if (hasHunk && hasFile) return true;
  }
  return false;
}

export interface DiffHunk {
  header: number;
  body: number[];
}

export interface DiffFile {
  headers: number[];
  path: string;
  hunks: DiffHunk[];
}

/** Whether a hunk header line is a hunk header (exported for the corpus oracle). */
export function isDiffHunkHeader(line: string): boolean {
  return HUNK_HEADER.test(line);
}

export function reduceDiff(lines: readonly string[], budget: ToolOutputReductionBudget): ToolOutputReducedView {
  const preamble: number[] = [];
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  // Lines still expected by the current hunk (from its header counts); a line outside a hunk is a
  // file header or preamble. A malformed count ends the hunk at the first non-hunk line.
  let oldLeft = 0;
  let newLeft = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const marker = line[0];
      if (marker === " " || line === "") {
        oldLeft -= 1;
        newLeft -= 1;
        hunk.body.push(lineNumber);
        continue;
      }
      if (marker === "-") {
        oldLeft -= 1;
        hunk.body.push(lineNumber);
        continue;
      }
      if (marker === "+") {
        newLeft -= 1;
        hunk.body.push(lineNumber);
        continue;
      }
      if (marker === "\\") {
        hunk.body.push(lineNumber);
        continue;
      }
      oldLeft = 0;
      newLeft = 0;
    }
    if (hunk && line.startsWith("\\")) {
      hunk.body.push(lineNumber);
      continue;
    }
    if (HUNK_HEADER.test(line)) {
      // A combined-diff header (`@@@`) has no two-way counts: its hunk runs to the first line
      // without a hunk marker.
      const counts = HUNK_COUNTS.exec(line);
      if (!current) {
        current = { headers: [], path: "", hunks: [] };
        files.push(current);
      }
      hunk = { header: lineNumber, body: [] };
      current.hunks.push(hunk);
      oldLeft = counts ? (counts[1] === undefined ? 1 : Number(counts[1])) : Number.POSITIVE_INFINITY;
      newLeft = counts ? (counts[2] === undefined ? 1 : Number(counts[2])) : Number.POSITIVE_INFINITY;
      continue;
    }
    const startsFile =
      line.startsWith("diff ") || (line.startsWith("--- ") && (lines[index + 1] ?? "").startsWith("+++ ") && (!current || current.hunks.length > 0 || !current.headers.some((n) => lines[n - 1]!.startsWith("diff "))));
    if (startsFile) {
      current = { headers: [lineNumber], path: "", hunks: [] };
      files.push(current);
      hunk = undefined;
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      if (match) current.path = match[2]!;
      else {
        const minus = /^--- (?:a\/)?(.*?)(?:\t.*)?$/.exec(line);
        if (minus && minus[1] !== "/dev/null") current.path = minus[1]!;
      }
      continue;
    }
    if (current && DIFF_FILE_HEADER.test(line)) {
      hunk = undefined;
      // Blob ids (`index a1b2..c3d4 100644`) say nothing the model needs; they stay in the original.
      if (!/^index [0-9a-f]+\.\./.test(line)) current.headers.push(lineNumber);
      const plus = /^\+\+\+ (?:b\/)?(.*?)(?:\t.*)?$/.exec(line);
      if (plus && plus[1] !== "/dev/null") current.path = plus[1]!;
      else if (!current.path) {
        const minus = /^--- (?:a\/)?(.*?)(?:\t.*)?$/.exec(line);
        if (minus && minus[1] !== "/dev/null") current.path = minus[1]!;
      }
      continue;
    }
    // Anything else between files (git log text, a stat summary) is preamble.
    hunk = undefined;
    preamble.push(lineNumber);
  }

  // Pass 1: every file header and hunk header (critical).
  const headerLines: number[] = [];
  for (const file of files) {
    headerLines.push(...file.headers);
    for (const h of file.hunks) headerLines.push(h.header);
  }
  const hunkHeaderCount = files.reduce((sum, file) => sum + file.hunks.length, 0);
  const shownHeaders = new Set<number>();
  const omittedHeaders: number[] = [];
  let criticalUsed = 0;
  const hunkHeaders = new Set(files.flatMap((file) => file.hunks.map((h) => h.header)));
  const lockfileHeaders = new Set(files.filter((file) => LOCKFILE.test(file.path)).flatMap((file) => file.headers));
  for (const lineNumber of headerLines) {
    // A hunk header carries its line reference and, outside lockfiles, one collapse note; a
    // lockfile's first header carries the file's single collapse summary.
    const overhead = hunkHeaders.has(lineNumber) ? 12 + DIFF_HUNK_NOTE_CHARS : lockfileHeaders.has(lineNumber) ? 40 : 1;
    const cost = clipLine(lines[lineNumber - 1]!, lineNumber).length + overhead;
    if (criticalUsed + cost > budget.criticalChars) {
      omittedHeaders.push(lineNumber);
      continue;
    }
    criticalUsed += cost;
    shownHeaders.add(lineNumber);
  }
  // Pass 2: changed lines of non-lockfile hunks, in order, within the context budget.
  const shownBody = new Set<number>();
  let contextUsed = 0;
  for (const file of files) {
    if (LOCKFILE.test(file.path)) continue;
    for (const h of file.hunks) {
      if (!shownHeaders.has(h.header)) continue;
      for (const lineNumber of h.body) {
        const line = lines[lineNumber - 1]!;
        if (!/^[+-]/.test(line)) continue;
        const cost = clipLine(line, lineNumber).length + 1 + NOTE_OVERHEAD_CHARS;
        if (contextUsed + cost > budget.contextChars) continue;
        contextUsed += cost;
        shownBody.add(lineNumber);
      }
    }
  }

  const out: string[] = [];
  for (const lineNumber of preamble.slice(0, HEAD_CONTEXT_LINES)) {
    out.push(clipLine(lines[lineNumber - 1]!, lineNumber));
  }
  for (const file of files) {
    for (const lineNumber of file.headers) {
      if (shownHeaders.has(lineNumber)) out.push(clipLine(lines[lineNumber - 1]!, lineNumber));
    }
    const lockfile = LOCKFILE.test(file.path);
    for (const h of file.hunks) {
      if (!shownHeaders.has(h.header)) continue;
      out.push(`${clipLine(lines[h.header - 1]!, h.header)}  [L${h.header}]`);
      const added = h.body.filter((n) => lines[n - 1]!.startsWith("+")).length;
      const removed = h.body.filter((n) => lines[n - 1]!.startsWith("-")).length;
      if (lockfile) continue;
      if (!h.body.some((n) => shownBody.has(n))) {
        // Nothing of this hunk fit the context budget: one note for all of it.
        const unchangedCount = h.body.filter((n) => lines[n - 1]!.startsWith(" ") || lines[n - 1] === "").length;
        out.push(`[+${added} -${removed}, ${unchangedCount} unchanged hidden]`);
        continue;
      }
      let unchanged = 0;
      let hidden = 0;
      const flush = () => {
        if (unchanged > 0) out.push(`[${unchanged} unchanged line${unchanged === 1 ? "" : "s"}]`);
        if (hidden > 0) out.push(`[${hidden} changed line${hidden === 1 ? "" : "s"} not shown]`);
        unchanged = 0;
        hidden = 0;
      };
      for (const lineNumber of h.body) {
        const line = lines[lineNumber - 1]!;
        if (shownBody.has(lineNumber)) {
          flush();
          out.push(clipLine(line, lineNumber));
        } else if (/^[+-]/.test(line)) {
          if (unchanged > 0) flush();
          hidden += 1;
        } else if (line.startsWith("\\ ")) {
          flush();
          out.push(line);
        } else {
          if (hidden > 0) flush();
          unchanged += 1;
        }
      }
      flush();
    }
    if (lockfile && file.hunks.length > 0) {
      const body = file.hunks.flatMap((h) => h.body);
      const added = body.filter((n) => lines[n - 1]!.startsWith("+")).length;
      const removed = body.filter((n) => lines[n - 1]!.startsWith("-")).length;
      out.push(`[lockfile: ${file.hunks.length} hunks collapsed, +${added} -${removed} lines]`);
    }
  }
  if (omittedHeaders.length > 0) out.push(omittedCriticalNote(omittedHeaders, "file or hunk headers"));
  return {
    kind: "diff",
    text: out.join("\n"),
    totalLines: lines.length,
    keptLines: shownHeaders.size + shownBody.size + Math.min(preamble.length, HEAD_CONTEXT_LINES),
    criticalLines: hunkHeaderCount,
    omittedCriticalLines: omittedHeaders.filter((n) => HUNK_HEADER.test(lines[n - 1]!)).length,
  };
}


// --------------------------------------------------------------------------------------------
