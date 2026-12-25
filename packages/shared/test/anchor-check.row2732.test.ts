// Run with: pnpm exec tsx --test packages/shared/test/anchor-check.row2732.test.ts
// Row 2732: every evaluation run judges a committed good and bad anchor; a margin below the set value fails the run.
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateWithAnchors, judgeAnchors } from "../src/anchor-check.js";

test("the source project's anchors pass: good 9.75 vs bad 0.50 against a margin of 2.0", () => {
  const verdict = judgeAnchors({ good: 9.75, bad: 0.5 });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.margin, 9.25);
  assert.match(verdict.summary, /separates the anchors/u);
});

test("a judge that cannot separate them fails the run", () => {
  const verdict = judgeAnchors({ good: 6.1, bad: 5.2 });
  assert.equal(verdict.passed, false);
  assert.match(verdict.summary, /cannot tell the anchors apart/u);
  assert.equal(judgeAnchors({ good: 7, bad: 5 }).passed, true, "exactly the margin passes");
  assert.equal(judgeAnchors({ good: 7, bad: 5 }, 3).passed, false, "the margin is configurable");
  assert.equal(judgeAnchors({ good: Number.NaN, bad: 1 }).passed, false, "an unscored anchor proves nothing");
});

test("the evaluation results are withheld when the anchor check fails and returned when it passes", async () => {
  const scores = new Map([["GOOD", 9], ["BAD", 1]]);
  let ran = 0;
  const run = async () => (ran += 1, { overall: 8.1 });
  const ok = await evaluateWithAnchors({ good: "GOOD", bad: "BAD" }, async (text) => scores.get(text)!, run);
  assert.equal(ok.anchors.passed, true);
  assert.deepEqual(ok.results, { overall: 8.1 });
  const flat = await evaluateWithAnchors({ good: "GOOD", bad: "BAD" }, async () => 5, run);
  assert.equal(flat.anchors.passed, false);
  assert.equal(flat.results, null);
  assert.equal(ran, 1, "the evaluation did not run when the judge failed the anchors");
});
