// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/planComments.test.ts
// specs/plan-approval.md: plan blocks, comment drafts and the approval content.
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPlanComments,
  getPlanComments,
  planCommentsKey,
  setPlanBlockComment,
  splitPlanBlocks,
  withPlanApprovalComments,
} from "../src/lib/planComments.js";

const PLAN = [
  "# Plan",
  "Intro paragraph",
  "continues here.",
  "",
  "1. Update the parser",
  "   with a nested note",
  "2. Add tests",
  "- bullet",
  "",
  "```ts",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "Closing words.",
].join("\n");

test("blocks are headings, paragraphs, top-level list items and whole fenced code", () => {
  const blocks = splitPlanBlocks(PLAN);
  assert.deepEqual(
    blocks.map((block) => block.markdown),
    [
      "# Plan",
      "Intro paragraph\ncontinues here.",
      "1. Update the parser\n   with a nested note",
      "2. Add tests",
      "- bullet",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "Closing words.",
    ],
  );
  assert.deepEqual(blocks.map((block) => block.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(blocks[0]?.excerpt, "Plan");
  assert.equal(blocks[5]?.excerpt, "const a = 1; const b = 2;");
  assert.ok(splitPlanBlocks("x".repeat(1000))[0]!.excerpt.length <= 300);
});

test("one comment per block, removable, ordered by block", () => {
  const key = planCommentsKey("sess_a", "call_1");
  const blocks = splitPlanBlocks(PLAN);
  setPlanBlockComment(key, blocks[3]!, "  Also cover errors ");
  setPlanBlockComment(key, blocks[0]!, "Rename");
  setPlanBlockComment(key, blocks[3]!, "Cover errors");
  assert.deepEqual(
    getPlanComments(key).map((entry) => [entry.blockIndex, entry.comment]),
    [
      [0, "Rename"],
      [3, "Cover errors"],
    ],
  );
  setPlanBlockComment(key, blocks[0]!, "   ");
  assert.equal(getPlanComments(key).length, 1);
  assert.equal(getPlanComments(planCommentsKey("sess_b", "call_1")).length, 0);
  clearPlanComments(key);
  assert.equal(getPlanComments(key).length, 0);
});

test("the approval content carries the comments only when there are some", () => {
  const content = { answer: "approve" };
  assert.equal(withPlanApprovalComments(content, []), content);
  assert.deepEqual(
    withPlanApprovalComments(content, [{ blockIndex: 2, blockExcerpt: "1. Update", comment: "Keep API" }]),
    { answer: "approve", planComments: [{ blockIndex: 2, blockExcerpt: "1. Update", comment: "Keep API" }] },
  );
  assert.deepEqual(withPlanApprovalComments(undefined, [{ blockIndex: 0, blockExcerpt: "", comment: "x" }]), {
    planComments: [{ blockIndex: 0, blockExcerpt: "", comment: "x" }],
  });
});
