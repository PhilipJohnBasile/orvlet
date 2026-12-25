// Run with: pnpm exec tsx --test tests/compact-marker-size.row1648.test.ts
// specs/model-context-compaction.md, "Switching to a smaller model" (row 1648): a finished
// compaction row shows the estimate before and after.
import assert from "node:assert/strict";
import test from "node:test";
import { compactMarkerSizeText } from "../packages/ui/src/v4/compactMarkerSize.ts";

test("row 1648: the compaction row's size text reads before → after tokens", () => {
  assert.equal(compactMarkerSizeText(18_020, 1_240), "18,020 → 1,240 tokens");
  assert.equal(compactMarkerSizeText(45_210.6, 980.2), "45,211 → 980 tokens");
});
