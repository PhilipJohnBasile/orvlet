// Run with: pnpm exec tsx --test packages/shared/test/markdown-outline.row2079.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMarkdownHeadings } from "../src/index.js";

test("ATX and Setext headings in order with levels and cleaned text", () => {
  const headings = extractMarkdownHeadings("# Title\n\nIntro\n\n## **Bold** and `code` ##\n\nSetext\n======\n\nSub\n---\n\n### [Link](http://x)\n");
  assert.deepEqual(headings.map((h) => [h.index, h.level, h.text]), [[0, 1, "Title"], [1, 2, "Bold and code"], [2, 1, "Setext"], [3, 2, "Sub"], [4, 3, "Link"]]);
});

test("fenced code, front matter and list items are not headings", () => {
  const md = "---\ntitle: x\n# not\n---\n# Real\n```sh\n# comment\n```\n~~~\n## also not\n~~~\n- item\n---\n";
  assert.deepEqual(extractMarkdownHeadings(md).map((h) => h.text), ["Real"]);
});

test("a hash without a space and empty headings are ignored", () => {
  assert.deepEqual(extractMarkdownHeadings("#nospace\n#\n# \n####### seven\n"), []);
});
