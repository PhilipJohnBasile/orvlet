// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3131: Markdown editing keys for the composer. The draft stays plain Markdown text (what is typed is what is
// sent); these helpers decide the text edit a key makes. Shift+Enter on a list or quote line continues it with the
// next marker and, on an empty item, ends it. Tab and Shift+Tab nest and un-nest a list item, and inside a fenced
// code block indent or outdent the selected lines. All pure: text and selection in, one replacement out.

export interface MarkdownEdit {
  /** Replace [start, end) of the draft with `insert`. */
  start: number;
  end: number;
  insert: string;
  /** Where the caret goes afterwards (offset in the new text). */
  caret: number;
}

const LIST_LINE = /^(\s*)((?:[-*+])|(?:\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?(.*)$/u;
const QUOTE_LINE = /^(\s*)((?:>\s?)+)(.*)$/u;
const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})/u;
const INDENT = "  ";

function lineBounds(text: string, offset: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const afterStart = offset === 0 ? 0 : start;
  const nextBreak = text.indexOf("\n", offset);
  return { start: offset > 0 && text[offset - 1] === "\n" ? offset : afterStart, end: nextBreak === -1 ? text.length : nextBreak };
}

function nextMarker(marker: string, delimiter: string | undefined): string {
  if (delimiter) return `${Number.parseInt(marker, 10) + 1}${delimiter}`;
  return marker;
}

/** Shift+Enter: continue a list or quote, or end it on an empty item. Null when the line is neither. */
export function continueMarkdownLine(text: string, caret: number): MarkdownEdit | null {
  const { start, end } = lineBounds(text, caret);
  const line = text.slice(start, end);
  if (caret < start + (line.length - line.trimStart().length)) return null;
  // Row 3131: inside a fenced block Shift+Enter keeps the line's indentation; on a fence line it is an ordinary newline
  // (a closing fence plus Enter leaves the block).
  if (!FENCE_LINE.test(line) && insideFencedBlock(text, caret)) {
    const keep = /^\s*/u.exec(line.slice(0, caret - start))?.[0] ?? "";
    return { start: caret, end: caret, insert: `\n${keep}`, caret: caret + 1 + keep.length };
  }
  const list = LIST_LINE.exec(line);
  if (list) {
    const [, indent = "", marker = "", delimiter, space = " ", task, content = ""] = list;
    if (content.trim() === "" && !task) {
      // An empty item ends the list: the marker goes and the caret stays on the now empty line.
      return { start, end, insert: "", caret: start };
    }
    if (content.trim() === "" && task) return { start, end, insert: "", caret: start };
    const prefix = `${indent}${nextMarker(marker, delimiter)}${space}${task ? "[ ] " : ""}`;
    return { start: caret, end: caret, insert: `\n${prefix}`, caret: caret + 1 + prefix.length };
  }
  const quote = QUOTE_LINE.exec(line);
  if (quote) {
    const [, indent = "", markers = "> ", content = ""] = quote;
    if (content.trim() === "") return { start, end, insert: "", caret: start };
    const prefix = `${indent}${markers.endsWith(" ") ? markers : `${markers} `}`;
    return { start: caret, end: caret, insert: `\n${prefix}`, caret: caret + 1 + prefix.length };
  }
  return null;
}

/** Whether `offset` is inside a fenced code block (after an opening fence and before its closing one). */
export function insideFencedBlock(text: string, offset: number): boolean {
  let open: { marker: string; length: number } | null = null;
  let position = 0;
  for (const line of text.split("\n")) {
    const lineEnd = position + line.length;
    if (position >= offset) break;
    const match = FENCE_LINE.exec(line);
    if (match) {
      const marker = match[1]!;
      if (!open) open = { marker: marker[0]!, length: marker.length };
      else if (marker[0] === open.marker && marker.length >= open.length) {
        if (offset <= lineEnd) return false;
        open = null;
      }
    }
    position = lineEnd + 1;
  }
  return open !== null;
}

/** Tab / Shift+Tab: nest or un-nest a list item, or indent / outdent the selected lines inside a fenced block. */
export function indentMarkdown(text: string, selStart: number, selEnd: number, outdent: boolean): MarkdownEdit | null {
  const inFence = insideFencedBlock(text, selStart);
  const first = lineBounds(text, selStart);
  const lastOffset = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const last = lineBounds(text, lastOffset);
  const block = text.slice(first.start, last.end);
  const lines = block.split("\n");
  if (!inFence && !(lines.length > 0 && lines.every((line) => LIST_LINE.test(line)))) return null;
  const changed = lines.map((line) => {
    if (!outdent) return `${INDENT}${line}`;
    const leading = /^ {1,2}|^\t/u.exec(line)?.[0] ?? "";
    return line.slice(leading.length);
  });
  const next = changed.join("\n");
  if (next === block) return null;
  const delta = (changed[0]?.length ?? 0) - (lines[0]?.length ?? 0);
  const caret = selStart === selEnd ? Math.max(first.start, selStart + delta) : first.start + next.length;
  return { start: first.start, end: last.end, insert: next, caret };
}
