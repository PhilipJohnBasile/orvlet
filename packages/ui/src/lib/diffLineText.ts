// Text of diff lines for the diff line menu (Copy, Copy Path, Comment…), see
// specs/native-desktop-edges.md, "Diff viewer". Pure.

export type DiffSide = "additions" | "deletions";

export interface DiffLineRange {
  side: DiffSide;
  start: number;
  end: number;
}

/** A comment on a diff line range, sent to the open task as a steer. */
export interface DiffLineComment {
  range: DiffLineRange;
  code: string;
  comment: string;
}

export type DiffTextSource =
  | { kind: "patch"; patch: string }
  | { kind: "files"; oldContents: string; newContents: string };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/** Maps line numbers of one side of a unified patch to their text. */
function patchSideLines(patch: string, side: DiffSide): Map<number, string> {
  const lines = new Map<number, string>();
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "-") {
      if (side === "deletions") lines.set(oldLine, text);
      oldLine += 1;
    } else if (marker === "+") {
      if (side === "additions") lines.set(newLine, text);
      newLine += 1;
    } else if (marker === " " || line === "") {
      lines.set(side === "deletions" ? oldLine : newLine, text);
      oldLine += 1;
      newLine += 1;
    }
  }
  return lines;
}

/** The text of lines `start..end` on one side, joined with newlines; missing lines are skipped. */
export function extractDiffLineRange(source: DiffTextSource, range: DiffLineRange): string {
  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  if (source.kind === "files") {
    const all = (range.side === "deletions" ? source.oldContents : source.newContents).split("\n");
    return all.slice(start - 1, end).join("\n");
  }
  const lines = patchSideLines(source.patch, range.side);
  const picked: string[] = [];
  for (let line = start; line <= end; line += 1) {
    const text = lines.get(line);
    if (text !== undefined) picked.push(text);
  }
  return picked.join("\n");
}

/** `path:12` or `path:12-18`. */
export function formatDiffLocation(path: string, range: Pick<DiffLineRange, "start" | "end">): string {
  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  return start === end ? `${path}:${start}` : `${path}:${start}-${end}`;
}

export const CROSS_SIDE_COMMENT_NOTICE = "A comment anchors to one side of the diff. Select lines on the old side or on the new side, not across both.";

/** A selection that starts on one side of a unified diff and ends on the other cannot take a comment. */
export function isCrossSideSelection(range: { side: string; endSide?: string } | null): boolean {
  return Boolean(range?.endSide && range.endSide !== range.side);
}

/**
 * The line of the file as it is now that a diff line stands for: an added or unchanged line is its own
 * number; a removed line stands at the line that follows it in the new file (where it used to be).
 * Null when the position cannot be told (a removed line in a before/after view with no patch).
 */
export function newFileLineForDiffRange(source: DiffTextSource, range: DiffLineRange): number | null {
  const first = Math.min(range.start, range.end);
  if (range.side === "additions") return first >= 1 ? first : null;
  if (source.kind !== "patch") return null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of source.patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const marker = line[0];
    if (marker === "-") {
      if (oldLine === first) return Math.max(1, newLine);
      oldLine += 1;
    } else if (marker === "+") {
      newLine += 1;
    } else if (marker === " " || line === "") {
      if (oldLine === first) return Math.max(1, newLine);
      oldLine += 1;
      newLine += 1;
    }
  }
  return null;
}
