// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Plain-text offsets of the composer's Lexical tree (specs/prompt-template-slots.md). The plain text
// is `root.getTextContent()`: paragraphs joined by a blank line, line breaks as "\n". Used to select
// a template slot and to read the caret; every function runs inside editor.read/update.
import {
  $createRangeSelection,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  type ElementNode,
  type LexicalNode,
  type PointType,
} from "lexical";

const PARAGRAPH_GAP = 2;

interface Run {
  kind: "text" | "break";
  node: LexicalNode;
  parent: ElementNode;
  indexInParent: number;
  start: number;
  end: number;
}

function $collectRuns(): { runs: Run[]; paragraphStarts: Map<string, number>; length: number } {
  const runs: Run[] = [];
  const paragraphStarts = new Map<string, number>();
  let offset = 0;
  const paragraphs = $getRoot().getChildren();
  paragraphs.forEach((paragraph, paragraphIndex) => {
    if (paragraphIndex > 0) offset += PARAGRAPH_GAP;
    paragraphStarts.set(paragraph.getKey(), offset);
    if (!$isElementNode(paragraph)) {
      offset += paragraph.getTextContentSize();
      return;
    }
    paragraph.getChildren().forEach((child, indexInParent) => {
      if ($isLineBreakNode(child)) {
        runs.push({ kind: "break", node: child, parent: paragraph, indexInParent, start: offset, end: offset + 1 });
        offset += 1;
      } else {
        const size = child.getTextContentSize();
        runs.push({ kind: "text", node: child, parent: paragraph, indexInParent, start: offset, end: offset + size });
        offset += size;
      }
    });
  });
  return { runs, paragraphStarts, length: offset };
}

/** Plain-text length of the composer. */
export function $getPlainTextLength(): number {
  return $collectRuns().length;
}

/** Plain-text offset of a selection point. */
export function $getPlainTextOffsetOfPoint(point: PointType): number {
  const { runs, paragraphStarts } = $collectRuns();
  if (point.type === "text") {
    const run = runs.find((candidate) => candidate.node.getKey() === point.key);
    return run ? run.start + Math.min(point.offset, run.end - run.start) : 0;
  }
  const node = point.getNode();
  const base = paragraphStarts.get(node.getKey());
  if (base === undefined) return node === $getRoot() ? 0 : 0;
  if (!$isElementNode(node)) return base;
  let offset = base;
  node.getChildren().forEach((child, index) => {
    if (index < point.offset) offset += child.getTextContentSize();
  });
  return offset;
}

/** Caret offset of the current selection (its focus), or null without a range selection. */
export function $getPlainTextCaret(): number | null {
  const selection = $getSelection();
  return $isRangeSelection(selection) ? $getPlainTextOffsetOfPoint(selection.focus) : null;
}

function $setPointAt(point: PointType, offset: number, prefer: "start" | "end"): void {
  const { runs, paragraphStarts } = $collectRuns();
  const candidates = runs.filter((run) => offset >= run.start && offset <= run.end);
  const ordered = prefer === "start" ? candidates : [...candidates].reverse();
  const run = ordered.find((candidate) => candidate.kind === "text" && $isTextNode(candidate.node)) ?? ordered[0];
  if (run) {
    if (run.kind === "text" && $isTextNode(run.node)) {
      point.set(run.node.getKey(), offset - run.start, "text");
      return;
    }
    point.set(run.parent.getKey(), offset <= run.start ? run.indexInParent : run.indexInParent + 1, "element");
    return;
  }
  // An empty paragraph, a gap between paragraphs or the end of the text.
  let target: ElementNode | null = null;
  for (const paragraph of $getRoot().getChildren()) {
    const start = paragraphStarts.get(paragraph.getKey()) ?? 0;
    if (offset >= start && $isElementNode(paragraph)) target = paragraph;
  }
  const last = target ?? $getRoot();
  point.set(last.getKey(), $isElementNode(last) ? last.getChildrenSize() : 0, "element");
}

/** Selects the plain-text range [start, end) of the composer. */
export function $setPlainTextSelection(start: number, end: number): void {
  const selection = $createRangeSelection();
  $setPointAt(selection.anchor, start, "start");
  $setPointAt(selection.focus, end, "end");
  $setSelection(selection);
}

/** The text node holding [start, end) entirely, with offsets inside it; null when it spans nodes. */
export function $resolvePlainTextSpan(
  start: number,
  end: number,
): { key: string; startOffset: number; endOffset: number } | null {
  const { runs } = $collectRuns();
  const run = runs.find(
    (candidate) => candidate.kind === "text" && $isTextNode(candidate.node) && start >= candidate.start && end <= candidate.end,
  );
  return run ? { key: run.node.getKey(), startOffset: start - run.start, endOffset: end - run.start } : null;
}
