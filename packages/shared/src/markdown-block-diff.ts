// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rendered Markdown diff model (specs/review-and-diff.md, "Rendered Markdown diff"): both versions
// are split into blocks (paragraphs, headings, lists, whole code fences and tables), aligned by
// longest common subsequence, and runs of unchanged blocks fold behind a note naming the heading
// they sit under. A block that differs from its counterpart only in small attributes (a ticked task
// box) pairs as a change and stays visible. Pure; the renderer draws each block's text.

export type MarkdownDiffItem =
  | { kind: "equal"; text: string }
  | { kind: "insert"; text: string }
  | { kind: "delete"; text: string }
  /** A deleted block and the inserted block that replaces it, shown side by side. */
  | { kind: "change"; before: string; after: string }
  | { kind: "fold"; count: number; heading: string | null; blocks: string[] };

export const MARKDOWN_DIFF_CONTEXT_BLOCKS = 1;
export const MARKDOWN_DIFF_MAX_BLOCKS = 2_000;

/** Splits Markdown into blocks; a fenced code block and a table stay in one block. */
export function splitMarkdownBlocks(source: string): string[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (current.length > 0) blocks.push(current.join("\n"));
    current = [];
  };
  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      current.push(line);
      if (fenceMatch && fenceMatch[1]!.startsWith(fence[0]!) && fenceMatch[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      // A fence opens a block of its own.
      flush();
      fence = fenceMatch[1]!;
      current.push(line);
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (/^#{1,6}\s/.test(line)) flush();
    current.push(line);
    if (/^#{1,6}\s/.test(line)) flush();
  }
  flush();
  return blocks;
}

export function markdownBlockHeading(block: string): string | null {
  const match = /^#{1,6}\s+(.*)$/.exec(block.split("\n")[0] ?? "");
  return match ? match[1]!.trim() : null;
}

/** Blocks that differ only by punctuation/box marks and numbers of the same shape pair as a change. */
function similar(before: string, after: string): boolean {
  if (before.split("\n").length !== after.split("\n").length) return false;
  const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const a = words(before);
  const b = words(after);
  if (a.size === 0 && b.size === 0) return true;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.max(a.size, b.size) >= 0.5;
}

/** Aligns two Markdown documents and folds unchanged runs behind a named control. */
export function diffMarkdownBlocks(before: string, after: string): MarkdownDiffItem[] {
  const a = splitMarkdownBlocks(before).slice(0, MARKDOWN_DIFF_MAX_BLOCKS);
  const b = splitMarkdownBlocks(after).slice(0, MARKDOWN_DIFF_MAX_BLOCKS);
  const table: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const raw: MarkdownDiffItem[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      raw.push({ kind: "equal", text: a[i]! });
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      raw.push({ kind: "insert", text: b[j]! });
      j += 1;
    } else {
      raw.push({ kind: "delete", text: a[i]! });
      i += 1;
    }
  }
  // Pair an adjacent delete + insert that are alike into one change.
  const paired: MarkdownDiffItem[] = [];
  for (let k = 0; k < raw.length; k += 1) {
    const item = raw[k]!;
    const next = raw[k + 1];
    if (item.kind === "delete" && next?.kind === "insert" && similar(item.text, next.text)) {
      paired.push({ kind: "change", before: item.text, after: next.text });
      k += 1;
    } else if (item.kind === "insert" && next?.kind === "delete" && similar(item.text, next.text)) {
      paired.push({ kind: "change", before: next.text, after: item.text });
      k += 1;
    } else {
      paired.push(item);
    }
  }
  return foldEqualRuns(paired);
}

function foldEqualRuns(items: MarkdownDiffItem[]): MarkdownDiffItem[] {
  const out: MarkdownDiffItem[] = [];
  let heading: string | null = null;
  let run: Array<{ text: string; heading: string | null }> = [];
  const flushRun = (atEnd: boolean) => {
    const keepHead = out.length === 0 ? 0 : MARKDOWN_DIFF_CONTEXT_BLOCKS;
    const keepTail = atEnd ? 0 : MARKDOWN_DIFF_CONTEXT_BLOCKS;
    if (run.length <= keepHead + keepTail + 1) {
      for (const entry of run) out.push({ kind: "equal", text: entry.text });
    } else {
      for (const entry of run.slice(0, keepHead)) out.push({ kind: "equal", text: entry.text });
      const hidden = run.slice(keepHead, run.length - keepTail);
      out.push({ kind: "fold", count: hidden.length, heading: hidden[0]!.heading, blocks: hidden.map((entry) => entry.text) });
      for (const entry of run.slice(run.length - keepTail)) out.push({ kind: "equal", text: entry.text });
    }
    run = [];
  };
  for (const item of items) {
    if (item.kind === "equal") {
      heading = markdownBlockHeading(item.text) ?? heading;
      run.push({ text: item.text, heading });
      continue;
    }
    if (run.length > 0) flushRun(false);
    if (item.kind === "insert" || item.kind === "delete") heading = markdownBlockHeading(item.text) ?? heading;
    if (item.kind === "change") heading = markdownBlockHeading(item.after) ?? heading;
    out.push(item);
  }
  if (run.length > 0) flushRun(true);
  return out;
}

/** The label of a fold control: "3 unchanged blocks under “Setup”". */
export function markdownFoldLabel(item: Extract<MarkdownDiffItem, { kind: "fold" }>): string {
  const noun = item.count === 1 ? "unchanged block" : "unchanged blocks";
  return item.heading ? `${item.count} ${noun} under “${item.heading}”` : `${item.count} ${noun}`;
}

export interface MarkdownWordSegment {
  kind: "equal" | "insert" | "delete";
  text: string;
}

/** Word-level difference of two changed blocks (whitespace kept), for the inline marks of a change. */
export function diffMarkdownWords(before: string, after: string): MarkdownWordSegment[] {
  const split = (text: string) => text.match(/\s+|[^\s]+/gu) ?? [];
  const a = split(before);
  const b = split(after);
  const table: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: MarkdownWordSegment[] = [];
  const push = (kind: MarkdownWordSegment["kind"], text: string) => {
    const last = out.at(-1);
    if (last?.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      push("equal", a[i]!);
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      push("insert", b[j]!);
      j += 1;
    } else {
      push("delete", a[i]!);
      i += 1;
    }
  }
  return out;
}
