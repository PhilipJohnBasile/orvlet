// Applies parsed ApplyPatch hunks to one file's text in memory (specs/patch-and-structural-edit-tools.md,
// "Matching"). Pure: the handler reads and writes files.
import type { PatchHunk } from "./parse.js";

export type HunkApplyResult = { ok: true; content: string } | { ok: false; message: string };

const MAX_QUOTED_LINES = 12;

type LineNormalizer = (line: string) => string;

const PUNCTUATION: ReadonlyArray<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B\u2032]/gu, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033]/gu, '"'],
  [/[\u2010-\u2015\u2212]/gu, "-"],
  [/[\u00A0\u2002-\u200A\u202F\u205F]/gu, " "],
  [/\u2026/gu, "..."],
];

function normalizePunctuation(line: string): string {
  let value = line;
  for (const [pattern, replacement] of PUNCTUATION) value = value.replace(pattern, replacement);
  return value.trim();
}

/** Match levels, strictest first; the first level that finds the sequence wins. */
const LEVELS: readonly LineNormalizer[] = [
  (line) => line,
  (line) => line.trimEnd(),
  (line) => line.trim(),
  normalizePunctuation,
];

function splitLines(content: string): { lines: string[]; trailingNewline: boolean } {
  if (content === "") return { lines: [], trailingNewline: true };
  const trailingNewline = content.endsWith("\n");
  const body = trailingNewline ? content.slice(0, -1) : content;
  return { lines: body.split("\n"), trailingNewline };
}

/**
 * The file's lines under each match level, computed once per file and only for the levels a search
 * reaches, so a hunk never normalizes the same line twice.
 */
export class NormalizedLines {
  private readonly levels: Array<readonly string[] | undefined> = [];

  constructor(readonly lines: readonly string[]) {}

  at(level: number): readonly string[] {
    if (level === 0) return this.lines;
    let normalized = this.levels[level];
    if (!normalized) {
      normalized = this.lines.map(LEVELS[level]!);
      this.levels[level] = normalized;
    }
    return normalized;
  }
}

/** Knuth-Morris-Pratt search: linear in the file and pattern length, whatever the content. */
function findSequence(haystack: readonly string[], pattern: readonly string[], from: number): number {
  const failure = Array.from({ length: pattern.length }, () => 0);
  for (let index = 1, matched = 0; index < pattern.length; index += 1) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = failure[matched - 1]!;
    if (pattern[index] === pattern[matched]) matched += 1;
    failure[index] = matched;
  }
  for (let index = from, matched = 0; index < haystack.length; index += 1) {
    while (matched > 0 && haystack[index] !== pattern[matched]) matched = failure[matched - 1]!;
    if (haystack[index] === pattern[matched]) matched += 1;
    if (matched === pattern.length) return index - pattern.length + 1;
  }
  return -1;
}

function sequenceEqualsAt(haystack: readonly string[], pattern: readonly string[], start: number): boolean {
  for (let offset = 0; offset < pattern.length; offset += 1) {
    if (haystack[start + offset] !== pattern[offset]) return false;
  }
  return true;
}

/**
 * Index of `pattern` in `lines` at or after `from`, trying each match level in turn. Each level is
 * a linear search (specs/patch-and-structural-edit-tools.md, "Limits"): a large or repetitive file
 * cannot make matching quadratic.
 */
export function seekSequence(
  lines: readonly string[] | NormalizedLines,
  pattern: readonly string[],
  from: number,
  endOfFile: boolean,
): number {
  const normalizedLines = lines instanceof NormalizedLines ? lines : new NormalizedLines(lines);
  const count = normalizedLines.lines.length;
  if (pattern.length === 0) return from;
  if (pattern.length > count) return -1;
  const last = count - pattern.length;
  for (const [level, normalize] of LEVELS.entries()) {
    const haystack = normalizedLines.at(level);
    const expected = level === 0 ? pattern : pattern.map(normalize);
    if (endOfFile && last >= from && sequenceEqualsAt(haystack, expected, last)) return last;
    const found = findSequence(haystack, expected, from);
    if (found !== -1) return found;
  }
  return -1;
}

function quote(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_QUOTED_LINES).map((line) => `  ${line}`);
  if (lines.length > MAX_QUOTED_LINES) shown.push(`  … (${lines.length - MAX_QUOTED_LINES} more lines)`);
  return shown.join("\n");
}

/** Most line comparisons spent looking for the closest region of one failed hunk. */
const CLOSEST_REGION_BUDGET = 5_000_000;

/**
 * The window of the file that shares the most lines (trimmed) with the expected lines. The search
 * stops after {@link CLOSEST_REGION_BUDGET} comparisons and reports the best window found so far.
 */
function closestRegion(lines: NormalizedLines, pattern: readonly string[]): { start: number; lines: string[] } | null {
  const count = lines.lines.length;
  if (count === 0 || pattern.length === 0) return null;
  const trimmed = lines.at(2);
  const expected = pattern.map((line) => line.trim());
  let best = { start: -1, score: 0 };
  const width = Math.min(pattern.length, count);
  let budget = CLOSEST_REGION_BUDGET;
  for (let start = 0; start + width <= count && budget > 0; start += 1) {
    let score = 0;
    for (let offset = 0; offset < width; offset += 1) {
      const actual = trimmed[start + offset]!;
      if (actual !== "" && actual === expected[offset]) score += 1;
    }
    budget -= width;
    if (score > best.score) best = { start, score };
  }
  return best.start === -1 ? null : { start: best.start, lines: lines.lines.slice(best.start, best.start + width) };
}

interface Replacement {
  order: number;
  start: number;
  removeCount: number;
  insert: string[];
}

/**
 * Applies every hunk of one file, in order. Each hunk is searched from where the previous one
 * ended. A fuzzy match keeps the file's own context lines.
 */
export function applyHunks(content: string, hunks: readonly PatchHunk[], displayPath: string): HunkApplyResult {
  const { lines, trailingNewline } = splitLines(content);
  const normalized = new NormalizedLines(lines);
  const replacements: Replacement[] = [];
  let cursor = 0;
  for (const [hunkIndex, hunk] of hunks.entries()) {
    const label = `hunk ${hunkIndex + 1} of ${displayPath}`;
    for (const anchor of hunk.anchors) {
      const found = seekSequence(normalized, [anchor], cursor, false);
      if (found === -1) {
        return { ok: false, message: `Could not find the line "@@ ${anchor}" for ${label}. Read the file and retry with an anchor that exists.` };
      }
      cursor = found + 1;
    }
    let oldLines = hunk.lines.filter((line) => line.kind !== "add").map((line) => line.text);
    let bodyLines = hunk.lines;
    if (oldLines.length === 0) {
      // A pure insertion goes after the anchor, or at the end of the file.
      const at = hunk.anchors.length > 0 ? cursor : lines.length;
      replacements.push({ order: hunkIndex, start: at, removeCount: 0, insert: hunk.lines.map((line) => line.text) });
      cursor = at;
      continue;
    }
    let start = seekSequence(normalized, oldLines, cursor, hunk.endOfFile);
    if (start === -1 && oldLines.at(-1) === "") {
      // A trailing empty context line often stands for the file's final newline.
      const trimmedBody = [...hunk.lines];
      while (trimmedBody.length > 0 && trimmedBody.at(-1)!.kind !== "add" && trimmedBody.at(-1)!.text === "") trimmedBody.pop();
      const trimmedOld = trimmedBody.filter((line) => line.kind !== "add").map((line) => line.text);
      const retry = trimmedOld.length > 0 ? seekSequence(normalized, trimmedOld, cursor, hunk.endOfFile) : -1;
      if (retry !== -1) {
        start = retry;
        oldLines = trimmedOld;
        bodyLines = trimmedBody;
      }
    }
    if (start === -1) {
      const region = closestRegion(normalized, oldLines);
      const closest = region
        ? `\nClosest match starts at line ${region.start + 1}:\n${quote(region.lines)}`
        : "\nNo line of the hunk occurs in the file.";
      return {
        ok: false,
        message: `Failed to apply ${label}: the expected lines were not found.\nExpected:\n${quote(oldLines)}${closest}\nRead the file again and retry with context lines copied from it.`,
      };
    }
    const actual = lines.slice(start, start + oldLines.length);
    const insert: string[] = [];
    let actualIndex = 0;
    for (const line of bodyLines) {
      if (line.kind === "context") insert.push(actual[actualIndex++]!);
      else if (line.kind === "remove") actualIndex += 1;
      else insert.push(line.text);
    }
    replacements.push({ order: hunkIndex, start, removeCount: oldLines.length, insert });
    cursor = start + oldLines.length;
  }
  const next = [...lines];
  // Bottom-up so earlier indexes stay valid; at the same line the later hunk goes first.
  const ordered = [...replacements].sort((left, right) => right.start - left.start || right.order - left.order);
  for (const replacement of ordered) {
    next.splice(replacement.start, replacement.removeCount, ...replacement.insert);
  }
  if (next.length === 0) return { ok: true, content: "" };
  return { ok: true, content: `${next.join("\n")}${trailingNewline ? "\n" : ""}` };
}
