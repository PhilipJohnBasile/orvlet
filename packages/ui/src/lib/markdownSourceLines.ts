// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Maps text selected in a rendered Markdown preview back to the raw file's line range
// (specs/review-feedback.md, "Markdown selections"). Rendering drops syntax (`#`, `**`, `|`, list
// markers), so the match is on the words, in order; the end of the range moves to the end of a code
// fence or table the selection ends in, so the comment card appears after the whole block.

export interface SourceLineRange {
  startLine: number;
  endLine: number;
}

const WORD = /[\p{L}\p{N}]+/gu;

function sourceWords(lines: readonly string[]): Array<{ word: string; line: number }> {
  const words: Array<{ word: string; line: number }> = [];
  lines.forEach((text, index) => {
    for (const match of text.matchAll(WORD)) words.push({ word: match[0].toLowerCase(), line: index + 1 });
  });
  return words;
}

/** 1-based inclusive ranges of fenced code blocks and tables. */
function blockRanges(lines: readonly string[]): SourceLineRange[] {
  const ranges: SourceLineRange[] = [];
  let fence: { marker: string; start: number } | null = null;
  let tableStart: number | null = null;
  lines.forEach((text, index) => {
    const line = index + 1;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(text);
    if (fence) {
      if (fenceMatch && fenceMatch[1]!.startsWith(fence.marker[0]!) && fenceMatch[1]!.length >= fence.marker.length) {
        ranges.push({ startLine: fence.start, endLine: line });
        fence = null;
      }
      return;
    }
    if (fenceMatch) {
      fence = { marker: fenceMatch[1]!, start: line };
      return;
    }
    const isTableRow = /^\s*\|.*\|\s*$/u.test(text);
    if (isTableRow && tableStart === null) tableStart = line;
    if (!isTableRow && tableStart !== null) {
      ranges.push({ startLine: tableStart, endLine: line - 1 });
      tableStart = null;
    }
  });
  if (fence) ranges.push({ startLine: (fence as { start: number }).start, endLine: lines.length });
  if (tableStart !== null) ranges.push({ startLine: tableStart, endLine: lines.length });
  return ranges;
}

/** The raw-file lines of the selected rendered text, or null when it cannot be found in the source. */
export function selectionToSourceLines(source: string, selection: string): SourceLineRange | null {
  const wanted = [...selection.matchAll(WORD)].map((match) => match[0].toLowerCase());
  if (wanted.length === 0) return null;
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const words = sourceWords(lines);
  for (let index = 0; index + wanted.length <= words.length; index += 1) {
    if (wanted.every((word, offset) => words[index + offset]!.word === word)) {
      const startLine = words[index]!.line;
      let endLine = words[index + wanted.length - 1]!.line;
      const block = blockRanges(lines).find((range) => endLine >= range.startLine && endLine <= range.endLine);
      if (block) endLine = block.endLine;
      return { startLine, endLine };
    }
  }
  return null;
}

/** 1-based line ranges of the top-level blocks of a Markdown file (blank-line separated; a code fence, table and heading each stay whole). */
export function markdownBlockLineRanges(source: string): SourceLineRange[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const ranges: SourceLineRange[] = [];
  let start: number | null = null;
  let fence: string | null = null;
  const close = (end: number) => {
    if (start !== null) ranges.push({ startLine: start, endLine: end });
    start = null;
  };
  lines.forEach((text, index) => {
    const line = index + 1;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(text);
    if (fence) {
      if (fenceMatch && fenceMatch[1]!.startsWith(fence[0]!) && fenceMatch[1]!.length >= fence.length) {
        fence = null;
        close(line);
      }
      return;
    }
    if (fenceMatch) {
      close(line - 1);
      fence = fenceMatch[1]!;
      start = line;
      return;
    }
    if (text.trim() === "") {
      close(line - 1);
      return;
    }
    if (/^#{1,6}\s/u.test(text)) {
      close(line - 1);
      start = line;
      close(line);
      return;
    }
    if (start === null) start = line;
  });
  close(lines.length);
  return ranges;
}

/** The index of the block that contains `line` (or the last block before it), or -1. */
export function blockIndexForLine(ranges: readonly SourceLineRange[], line: number): number {
  let found = -1;
  ranges.forEach((range, index) => {
    if (range.startLine <= line) found = index;
  });
  return found;
}
