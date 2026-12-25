// Row 2824 (specs/model-studio-soup-row2824.md): sweep points, best-point choice and request validation. The exact
// merge maths is tested in native/train-worker/tests/test_adapter_soup_row2824.py.
import assert from "node:assert/strict";
import test from "node:test";
import { bestSoupPoint, interpolationPoints, soupSweepRequestSchema, saveSoupRequestSchema } from "../packages/shared/src/train-and-export/index.ts";

test("interpolation points run from the first adapter to the second", () => {
  assert.deepEqual(interpolationPoints(5), [[1, 0], [0.75, 0.25], [0.5, 0.5], [0.25, 0.75], [0, 1]]);
  assert.equal(interpolationPoints(99).length, 11);
  assert.equal(interpolationPoints(1).length, 2);
});

test("the best point is the lowest measured loss", () => {
  assert.equal(bestSoupPoint([{ weights: [1, 0], heldOutLoss: 2 }, { weights: [0.5, 0.5], heldOutLoss: 1.4 }, { weights: [0, 1], error: "x" }]), 1);
  assert.equal(bestSoupPoint([{ weights: [1, 0], error: "x" }]), undefined);
});

test("requests need distinct adapters and one weight per adapter", () => {
  const ok = { op: "soupSweep", adapterIds: ["a", "b"], points: [[1, 0], [0, 1]], evaluationSetPath: "/x.jsonl", evaluationSetVersion: "v1" };
  assert.equal(soupSweepRequestSchema.safeParse(ok).success, true);
  assert.equal(soupSweepRequestSchema.safeParse({ ...ok, adapterIds: ["a", "a"] }).success, false);
  assert.equal(soupSweepRequestSchema.safeParse({ ...ok, points: [[1, 0, 0], [0, 1, 0]] }).success, false);
  assert.equal(saveSoupRequestSchema.safeParse({ op: "saveSoup", adapterIds: ["a", "b"], weights: [0.5], name: "mix" }).success, false);
  assert.equal(saveSoupRequestSchema.safeParse({ op: "saveSoup", adapterIds: ["a", "b"], weights: [0.5, 0.5], name: "mix" }).success, true);
});
