// Run with: pnpm exec tsx --test packages/shared/test/measurement-discipline.row2744.test.ts
// Row 2744: a comparison needs at least three paired draws and reports the distribution; one draw decides nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { comparePaired, summarizeDraws } from "../src/measurement-discipline.js";

test("the distribution is reported: mean, spread and range", () => {
  const d = summarizeDraws([0.85, 0.86, 0.84, 0.87]);
  assert.equal(d.n, 4);
  assert.ok(Math.abs(d.mean - 0.855) < 1e-9);
  assert.ok(d.sd > 0.012 && d.sd < 0.014);
  assert.deepEqual([d.min, d.max], [0.84, 0.87]);
});

test("one or two paired draws never keep or revert a change", () => {
  const one = comparePaired([0.853], [0.88]);
  assert.equal(one.verdict, "single_draw");
  assert.match(one.note ?? "", /at least 3 are needed/u);
  assert.equal(comparePaired([0.85, 0.85], [0.9, 0.9]).verdict, "single_draw", "even a consistent pair is not enough");
});

test("three or more pairs decide only when the interval of the difference excludes zero", () => {
  const better = comparePaired([0.85, 0.853, 0.851, 0.852], [0.88, 0.881, 0.879, 0.882]);
  assert.equal(better.verdict, "better");
  assert.ok(better.interval![0] > 0);
  const worse = comparePaired([0.9, 0.91, 0.905], [0.85, 0.86, 0.855]);
  assert.equal(worse.verdict, "worse");
  // The source project's case: noise of +-0.02 swamps a 0.01 gain.
  const noisy = comparePaired([0.853, 0.87, 0.835], [0.863, 0.85, 0.875]);
  assert.equal(noisy.verdict, "inconclusive");
  assert.match(noisy.note ?? "", /includes zero/u);
});

test("unpaired lists are refused", () => {
  assert.throws(() => comparePaired([1, 2, 3], [1, 2]), /same number/u);
});
