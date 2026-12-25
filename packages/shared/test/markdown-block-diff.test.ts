import assert from "node:assert/strict";
import test from "node:test";
import { diffMarkdownBlocks, diffMarkdownWords, markdownFoldLabel, splitMarkdownBlocks } from "../src/markdown-block-diff.js";

test("code fences and tables stay whole blocks", () => {
  const blocks = splitMarkdownBlocks("# T\n\n```js\na\n\nb\n```\n\n| a |\n|---|\n| 1 |\n\nend");
  assert.deepEqual(blocks, ["# T", "```js\na\n\nb\n```", "| a |\n|---|\n| 1 |", "end"]);
});

test("inserted and deleted blocks are marked and unchanged ones fold under the heading", () => {
  const before = ["# Intro", "p1", "p2", "p3", "p4", "## Setup", "s1", "s2", "s3", "s4", "tail"].join("\n\n");
  const after = before.replace("tail", "tail\n\nnew paragraph here").replace("p1\n\n", "");
  const items = diffMarkdownBlocks(before, after);
  assert.ok(items.some((item) => item.kind === "insert" && item.text === "new paragraph here"));
  assert.ok(items.some((item) => item.kind === "delete" && item.text === "p1"));
  const fold = items.find((item) => item.kind === "fold");
  assert.ok(fold && fold.kind === "fold");
  assert.equal(markdownFoldLabel(fold), `${fold.count} unchanged blocks under “${fold.heading}”`);
});

test("a ticked task box pairs as a visible change", () => {
  const items = diffMarkdownBlocks("# A\n\n- [ ] ship it", "# A\n\n- [x] ship it");
  assert.deepEqual(items.filter((item) => item.kind !== "equal"), [{ kind: "change", before: "- [ ] ship it", after: "- [x] ship it" }]);
});

test("identical documents have nothing but equal or folded blocks", () => {
  const items = diffMarkdownBlocks("a\n\nb\n\nc\n\nd\n\ne", "a\n\nb\n\nc\n\nd\n\ne");
  assert.ok(items.every((item) => item.kind === "equal" || item.kind === "fold"));
});

test("a changed block marks the inserted and deleted words", () => {
  const segments = diffMarkdownWords("- [ ] ship the build", "- [x] ship the new build");
  const text = (kind: string) => segments.filter((segment) => segment.kind === kind).map((segment) => segment.text).join("|");
  assert.match(text("insert"), /\[x\]/u);
  assert.match(text("insert"), /new/u);
  assert.equal(segments.map((segment) => (segment.kind === "insert" ? "" : segment.text)).join(""), "- [ ] ship the build");
  assert.equal(segments.map((segment) => (segment.kind === "delete" ? "" : segment.text)).join(""), "- [x] ship the new build");
});
