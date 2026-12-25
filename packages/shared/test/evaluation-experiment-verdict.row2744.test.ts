// Run with: pnpm exec tsx --test packages/shared/test/evaluation-experiment-verdict.row2744.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { GradedTrajectory } from "../src/evaluation-experiment-grading.ts";
import { describeExperimentVerdict, experimentVerdicts } from "../src/evaluation-experiment-verdict.ts";

const t = (condition: "baseline" | "candidate", repetition: number, ok: boolean, caseName = "a", model = "m"): GradedTrajectory =>
  ({ caseName, model, condition, repetition, successWithinBudget: ok, invalid: false }) as unknown as GradedTrajectory;

test("row 2744: one paired draw is never a verdict, however large the difference", () => {
  const v = experimentVerdicts([t("baseline", 1, false), t("candidate", 1, true)]).m!;
  assert.equal(v.verdict, "single_draw");
  assert.equal(v.draws, 1);
  assert.match(describeExperimentVerdict("m", v), /^m: no verdict .*1 paired draw\)\. 1 paired draw: at least 3 are needed/u);
});

test("row 2744: three or more repetitions with a consistent gain are better; a noisy gain is inconclusive; invalid runs are not draws", () => {
  const better = experimentVerdicts([1, 2, 3].flatMap((r) => [t("baseline", r, false), t("candidate", r, true)])).m!;
  assert.equal(better.verdict, "better");
  assert.deepEqual([better.baselineRate, better.candidateRate, better.meanDifference], [0, 1, 1]);
  const noisy = experimentVerdicts([t("baseline", 1, true), t("candidate", 1, false), t("baseline", 2, false), t("candidate", 2, true), t("baseline", 3, true), t("candidate", 3, true)]).m!;
  assert.equal(noisy.verdict, "inconclusive");
  const invalid = [t("baseline", 1, true), { ...t("candidate", 1, true), invalid: true } as GradedTrajectory];
  assert.equal(experimentVerdicts(invalid).m?.draws ?? 0, 0, "a repetition without a valid trajectory under both conditions is not a draw");
  assert.match(describeExperimentVerdict("m", better), /^m: better \(baseline 0%, candidate 100% over 3 paired draws\)/u);
});

test("row 2733: the baseline's pooled lower bound is the hold gate; fewer than 3 repetitions give none", () => {
  const rows = (baseline: boolean[], candidate: boolean[]) => baseline.flatMap((ok, index) => [t("baseline", index + 1, ok), t("candidate", index + 1, candidate[index]!)]);
  const holds = experimentVerdicts(rows([true, true, true, true, false], [true, true, true, true, true])).m!;
  assert.ok(holds.holdGate! > 0.2 && holds.holdGate! < 0.3, `gate ${holds.holdGate}`);
  assert.equal(holds.candidateHoldsGate, true);
  assert.match(describeExperimentVerdict("m", holds), /Hold gate 24% \(lower bound of the baseline's pooled 95% interval\): the candidate holds it\./u);
  const below = experimentVerdicts(rows([true, true, true, true, false], [false, false, false, false, false])).m!;
  assert.equal(below.candidateHoldsGate, false);
  assert.match(describeExperimentVerdict("m", below), /the candidate is below it\./u);
  const none = experimentVerdicts(rows([true, true], [true, true])).m!;
  assert.deepEqual([none.holdGate, none.candidateHoldsGate], [null, null]);
  assert.match(describeExperimentVerdict("m", none), /No hold gate: the baseline needs at least 3 repetitions\./u);
  const flat = experimentVerdicts(rows([false, false, false], [true, true, true])).m!;
  assert.equal(flat.holdGate, 0, "a pooled lower bound below zero is clamped to 0");
});
