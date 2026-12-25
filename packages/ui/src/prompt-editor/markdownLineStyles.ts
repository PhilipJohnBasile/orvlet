// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3131: which Markdown role each line of the composer draft plays, so the composer can style it as typed, and the
// edit that sets a fenced block's language. Pure: text in, roles or one replacement out. The draft text is never changed
// by styling; the sent text equals the typed Markdown.
import type { MarkdownEdit } from "@/prompt-editor/markdownComposerEdits.js";

export type MarkdownLineKind = "paragraph" | "heading" | "quote" | "bullet" | "numbered" | "task" | "task-done" | "rule" | "fence" | "code";

export interface MarkdownLineRole {
  kind: MarkdownLineKind;
  /** 1 to 6 for a heading. */
  level?: number;
  /** True on the line that opens a fenced block (it carries the language). */
  fenceOpen?: boolean;
  /** The language after the opening fence ("" when none). */
  language?: string;
}

const FENCE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/u;
const HEADING = /^\s{0,3}(#{1,6})\s+\S/u;
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u;
const TASK = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\[([ xX])\]\s/u;
const BULLET = /^\s*[-*+]\s+\S/u;
const NUMBERED = /^\s*\d{1,9}[.)]\s+\S/u;
const QUOTE = /^\s*>/u;

/** The role of every line, in order; lines inside a fenced block are `code`. */
export function classifyMarkdownLines(text: string): MarkdownLineRole[] {
  const roles: MarkdownLineRole[] = [];
  let fence: { marker: string } | null = null;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (fence) {
      if (match && match[2]![0] === fence.marker[0] && match[2]!.length >= fence.marker.length && match[3]!.trim() === "") {
        fence = null;
        roles.push({ kind: "fence" });
      } else roles.push({ kind: "code" });
      continue;
    }
    if (match) {
      fence = { marker: match[2]! };
      roles.push({ kind: "fence", fenceOpen: true, language: match[3]!.trim().split(/\s+/u)[0] ?? "" });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) roles.push({ kind: "heading", level: heading[1]!.length });
    else if (RULE.test(line)) roles.push({ kind: "rule" });
    else if (TASK.test(line)) roles.push({ kind: /\[[xX]\]/u.test(line) ? "task-done" : "task" });
    else if (BULLET.test(line)) roles.push({ kind: "bullet" });
    else if (NUMBERED.test(line)) roles.push({ kind: "numbered" });
    else if (QUOTE.test(line)) roles.push({ kind: "quote" });
    else roles.push({ kind: "paragraph" });
  }
  return roles;
}

export const FENCE_LANGUAGES = ["", "text", "bash", "typescript", "javascript", "json", "python", "swift", "rust", "go", "html", "css", "markdown", "diff"] as const;

/** Sets the language on the opening fence of line `lineIndex`; null when that line is not an opening fence. */
export function setFenceLanguage(text: string, lineIndex: number, language: string): MarkdownEdit | null {
  const lines = text.split("\n");
  const line = lines[lineIndex];
  if (line === undefined || !/^[A-Za-z0-9_+#.-]*$/u.test(language)) return null;
  const match = FENCE.exec(line);
  if (!match || classifyMarkdownLines(text)[lineIndex]?.fenceOpen !== true) return null;
  const next = `${match[1]}${match[2]}${language}`;
  let start = 0;
  for (let index = 0; index < lineIndex; index += 1) start += lines[index]!.length + 1;
  return { start, end: start + line.length, insert: next, caret: start + next.length };
}
