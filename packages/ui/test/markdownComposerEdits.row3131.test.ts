import assert from "node:assert/strict";
import { test } from "node:test";
import { continueMarkdownLine, indentMarkdown, insideFencedBlock } from "../src/prompt-editor/markdownComposerEdits.js";

function apply(text: string, edit: { start: number; end: number; insert: string } | null): string | null {
  return edit ? text.slice(0, edit.start) + edit.insert + text.slice(edit.end) : null;
}

test("row 3131: Shift+Enter continues bullets, numbers, task items and quotes", () => {
  assert.equal(apply("- one", continueMarkdownLine("- one", 5)), "- one\n- ");
  assert.equal(apply("3. three", continueMarkdownLine("3. three", 8)), "3. three\n4. ");
  assert.equal(apply("- [x] done", continueMarkdownLine("- [x] done", 10)), "- [x] done\n- [ ] ");
  assert.equal(apply("> quoted", continueMarkdownLine("> quoted", 8)), "> quoted\n> ");
  assert.equal(apply("  - nested", continueMarkdownLine("  - nested", 10)), "  - nested\n  - ");
  assert.equal(continueMarkdownLine("plain text", 10), null);
});

test("row 3131: an empty item ends the list or quote", () => {
  assert.equal(apply("- one\n- ", continueMarkdownLine("- one\n- ", 8)), "- one\n");
  assert.equal(apply("1. a\n2. ", continueMarkdownLine("1. a\n2. ", 8)), "1. a\n");
  assert.equal(apply("> hi\n> ", continueMarkdownLine("> hi\n> ", 7)), "> hi\n");
  assert.equal(apply("- [ ] ", continueMarkdownLine("- [ ] ", 6)), "");
});

test("row 3131: Tab nests a list item and Shift+Tab un-nests it", () => {
  assert.equal(apply("- a\n- b", indentMarkdown("- a\n- b", 7, 7, false)), "- a\n  - b");
  assert.equal(apply("- a\n  - b", indentMarkdown("- a\n  - b", 9, 9, true)), "- a\n- b");
  assert.equal(indentMarkdown("plain", 5, 5, false), null);
  assert.equal(indentMarkdown("- a", 3, 3, true), null);
});

test("row 3131: inside a fenced block Tab indents every selected line and keeps existing indentation", () => {
  const text = "```ts\nconst a = 1;\n  if (a) {}\n```";
  assert.equal(insideFencedBlock(text, text.indexOf("const")), true);
  assert.equal(insideFencedBlock(text, text.length), false);
  const start = text.indexOf("const");
  const end = text.indexOf("```", start);
  assert.equal(apply(text, indentMarkdown(text, start, end - 1, false)), "```ts\n  const a = 1;\n    if (a) {}\n```");
  assert.equal(apply(text, indentMarkdown(text, start, end - 1, true)), "```ts\nconst a = 1;\nif (a) {}\n```");
});

test("row 3131: Shift+Enter inside a fenced block keeps the indentation; on a fence line it is an ordinary newline", () => {
  const text = "```ts\n  const a = 1;";
  const edit = continueMarkdownLine(text, text.length);
  assert.deepEqual(edit && { insert: edit.insert, caret: edit.caret }, { insert: "\n  ", caret: text.length + 3 });
  assert.equal(continueMarkdownLine("```ts", 5), null);
  const closed = "```\ncode\n```";
  assert.equal(continueMarkdownLine(closed, closed.length), null);
  assert.equal(continueMarkdownLine("- item", 6)?.insert, "\n- ");
});
