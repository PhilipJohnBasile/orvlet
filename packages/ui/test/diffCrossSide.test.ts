// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/diffCrossSide.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { CROSS_SIDE_COMMENT_NOTICE, isCrossSideSelection } from "../src/lib/diffLineText.js";

test("a selection from a deleted line into an added line is cross-side (row 2107)", () => {
  assert.equal(isCrossSideSelection({ side: "deletions", endSide: "additions" }), true);
  assert.equal(isCrossSideSelection({ side: "additions", endSide: "deletions" }), true);
  assert.equal(isCrossSideSelection({ side: "additions" }), false);
  assert.equal(isCrossSideSelection({ side: "additions", endSide: "additions" }), false);
  assert.equal(isCrossSideSelection(null), false);
  assert.match(CROSS_SIDE_COMMENT_NOTICE, /^A comment anchors to one side of the diff/);
});
