// Turns one file's LSP text edits into sequential Edit tool calls with unique `old_string`s.

import type { LspEditProposal } from "@orvlet/contracts";
import type { RawTextEdit } from "./convert.js";

const MAX_EXPANSION_ROUNDS = 2000;

interface OffsetEdit {
  start: number;
  end: number;
  newText: string;
}

interface LineGroup {
  first: number;
  last: number;
  edits: OffsetEdit[];
}

export type FileEditPlan = { proposals: LspEditProposal[] } | { error: string };

/**
 * Groups edits by whole lines and widens each group until its text occurs exactly once in the
 * file as it will be when that Edit runs (earlier proposals already applied, top to bottom).
 */
export function planFileEdits(path: string, text: string, rawEdits: readonly RawTextEdit[]): FileEditPlan {
  const lines = lineTable(text);
  const edits = rawEdits
    .map((edit) => ({
      start: offsetOf(lines, text, edit.range.start),
      end: offsetOf(lines, text, edit.range.end),
      newText: edit.newText,
      firstLine: clampLine(lines, edit.range.start.line),
      lastLine: clampLine(lines, edit.range.end.line),
    }))
    .sort((left, right) => left.start - right.start);
  for (let index = 1; index < edits.length; index += 1) {
    if (edits[index]!.start < edits[index - 1]!.end) return { error: "the server returned overlapping edits" };
  }
  let groups: LineGroup[] = edits.map((edit) => ({
    first: edit.firstLine,
    last: edit.lastLine,
    edits: [{ start: edit.start, end: edit.end, newText: edit.newText }],
  }));
  const lastLine = lines.length - 1;

  for (let round = 0; round < MAX_EXPANSION_ROUNDS; round += 1) {
    groups = mergeGroups(groups);
    const attempt = trySequence(path, text, lines, groups);
    if ("proposals" in attempt) return attempt;
    const group = groups[attempt.failedIndex]!;
    if (group.first === 0 && group.last === lastLine) {
      return { error: "could not find a unique text span for an edit" };
    }
    if (group.first > 0) group.first -= 1;
    if (group.last < lastLine) group.last += 1;
  }
  return { error: "too many edits to express as unique Edit calls" };
}

function trySequence(
  path: string,
  text: string,
  lines: readonly LineInfo[],
  groups: readonly LineGroup[],
): { proposals: LspEditProposal[] } | { failedIndex: number } {
  let current = text;
  const proposals: LspEditProposal[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const sliceStart = lines[group.first]!.start;
    const sliceEnd = lines[group.last]!.end;
    const oldString = text.slice(sliceStart, sliceEnd);
    let newString = oldString;
    for (const edit of [...group.edits].reverse()) {
      newString =
        newString.slice(0, edit.start - sliceStart) + edit.newText + newString.slice(edit.end - sliceStart);
    }
    if (newString === oldString) continue;
    const position = current.indexOf(oldString);
    if (
      oldString.length === 0 ||
      position < 0 ||
      current.indexOf(oldString, position + 1) >= 0
    ) {
      return { failedIndex: index };
    }
    current = current.slice(0, position) + newString + current.slice(position + oldString.length);
    proposals.push({ path, oldString, newString });
  }
  return { proposals };
}

function mergeGroups(groups: readonly LineGroup[]): LineGroup[] {
  const merged: LineGroup[] = [];
  for (const group of groups) {
    const previous = merged.at(-1);
    if (previous && group.first <= previous.last) {
      previous.last = Math.max(previous.last, group.last);
      previous.edits.push(...group.edits);
    } else {
      merged.push({ first: group.first, last: group.last, edits: [...group.edits] });
    }
  }
  return merged;
}

interface LineInfo {
  /** Offset of the first character. */
  start: number;
  /** Offset just before the line terminator. */
  end: number;
}

function lineTable(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) {
      lines.push({ start, end: text.length });
      return lines;
    }
    const end = newline > start && text[newline - 1] === "\r" ? newline - 1 : newline;
    lines.push({ start, end });
    start = newline + 1;
  }
}

function clampLine(lines: readonly LineInfo[], line: number): number {
  return Math.min(Math.max(line, 0), lines.length - 1);
}

function offsetOf(
  lines: readonly LineInfo[],
  text: string,
  position: { line: number; character: number },
): number {
  if (position.line >= lines.length) return text.length;
  const line = lines[Math.max(position.line, 0)]!;
  return Math.min(line.start + Math.max(position.character, 0), line.end);
}
