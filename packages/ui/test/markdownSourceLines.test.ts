// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/markdownSourceLines.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { blockIndexForLine, markdownBlockLineRanges, selectionToSourceLines } from "../src/lib/markdownSourceLines.js";

const SOURCE = ["# Title", "", "Some **bold** text", "and a second line.", "", "```ts", "const a = 1;", "const b = 2;", "```", "", "| k | v |", "|---|---|", "| x | y |", "", "tail"].join("\n");

test("a selection maps to the raw lines it came from, ignoring syntax (row 2077)", () => {
  assert.deepEqual(selectionToSourceLines(SOURCE, "Some bold text and a second line."), { startLine: 3, endLine: 4 });
  assert.deepEqual(selectionToSourceLines(SOURCE, "Title"), { startLine: 1, endLine: 1 });
});

test("a selection inside a code fence or table ends after the whole block", () => {
  assert.deepEqual(selectionToSourceLines(SOURCE, "const a = 1"), { startLine: 7, endLine: 9 });
  assert.deepEqual(selectionToSourceLines(SOURCE, "k v"), { startLine: 11, endLine: 13 });
});

test("text that is not in the source maps to nothing", () => {
  assert.equal(selectionToSourceLines(SOURCE, "never written"), null);
  assert.equal(selectionToSourceLines(SOURCE, "   "), null);
});

test("top-level blocks keep fences and tables whole and a comment lands after its block (row 2077)", () => {
  const ranges = markdownBlockLineRanges(SOURCE);
  assert.deepEqual(ranges, [
    { startLine: 1, endLine: 1 },
    { startLine: 3, endLine: 4 },
    { startLine: 6, endLine: 9 },
    { startLine: 11, endLine: 13 },
    { startLine: 15, endLine: 15 },
  ]);
  assert.equal(blockIndexForLine(ranges, 9), 2);
  assert.equal(blockIndexForLine(ranges, 13), 3);
  assert.equal(blockIndexForLine(ranges, 1), 0);
  assert.equal(blockIndexForLine([], 3), -1);
});
