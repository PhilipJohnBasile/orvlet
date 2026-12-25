// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/branchMerge.row3207.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildBranchMergeMarkdown } from "../src/v4/branchTreeModel.ts";

test("row 3207: a fork's last turns become a quoted merge-back note for the parent", () => {
  const markdown = buildBranchMergeMarkdown({
    title: "Try the cache fix",
    turns: [
      { id: "1", turnIndex: 1, preview: "First look", createdAt: 1, fileCount: 0, undone: [] },
      { id: "2", turnIndex: 2, preview: "Changed the cache\nand the test", createdAt: 2, fileCount: 2, undone: [] },
    ],
  });
  assert.ok(markdown);
  assert.match(markdown, /Merged back from the fork "Try the cache fix"/u);
  assert.match(markdown, /> \*\*Turn 2:\*\* Changed the cache and the test/u);
  assert.match(markdown, /> 2 files changed/u);
});

test("row 3207: a fork with no readable turns has nothing to merge back", () => {
  assert.equal(buildBranchMergeMarkdown({ title: "Empty", turns: [] }), null);
});


test("row3222: merge includes the fork assistant result, not just its prompt preview", () => {
  const markdown = buildBranchMergeMarkdown({title: "Third AI", turns: []}, [
    {role: "user", text: "Please solve this"}, {role: "assistant", text: "THIRD-AI-FORK-RESULT"},
  ]);
  assert.match(markdown ?? "", /THIRD-AI-FORK-RESULT/);
  assert.doesNotMatch(markdown ?? "", /Please solve this/);
});
