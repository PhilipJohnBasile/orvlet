// Run with: pnpm exec tsx --test packages/shared/test/lara-label-budget.row3019.test.ts
// Row 3019 (specs/lara-label-budget.md): the calibration, the budget loop, the no-invented-label
// rule, the coverage floor, the metrics, and the acceptance gate on the committed fixture.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  applyCalibration,
  argmaxGrade,
  evaluateLaraBudgets,
  expectedCalibrationError,
  fitCalibration,
  identityCalibration,
  kendallTau,
  normalizeDistribution,
  runLara,
  type LaraFixture,
  type LaraItem,
} from "../src/lara-label-budget.ts";

const fixturePath = new URL("../../../tests/fixtures/lara-label-budget.row3019.json", import.meta.url);

interface FixtureFile {
  readonly name: string;
  readonly items: readonly (LaraItem & { readonly gold: number })[];
}

async function loadFixture(): Promise<LaraFixture> {
  const file = JSON.parse(await readFile(fixturePath, "utf8")) as FixtureFile;
  return {
    name: file.name,
    items: file.items,
    gold: Object.fromEntries(file.items.map((item) => [item.id, item.gold])),
  };
}

test("a judge distribution is normalized and invalid vectors are refused", () => {
  assert.deepEqual(normalizeDistribution([2, 2, 4]), [0.25, 0.25, 0.5]);
  assert.throws(() => normalizeDistribution([1, -1, 1]), /finite and non-negative/);
  assert.throws(() => normalizeDistribution([0, 0, 0]), /positive sum/);
  assert.throws(() => normalizeDistribution([1]), /two grades/);
});

test("the identity calibration preserves a judge distribution", () => {
  const probabilities = [0.15, 0.25, 0.6];
  assert.deepEqual(applyCalibration(probabilities, identityCalibration(3)), probabilities);
});

test("the fit recovers a sharpening and a per-grade bias from labelled observations", () => {
  // q is the true distribution; the judge reports softmax(0.5 * log q + bias). A fit on the
  // judge vectors and the q-argmax labels should recover temperature ~2 and the negated bias.
  const truths = [
    [0.9, 0.08, 0.02],
    [0.02, 0.93, 0.05],
    [0.02, 0.05, 0.93],
    [0.7, 0.25, 0.05],
    [0.1, 0.8, 0.1],
    [0.05, 0.25, 0.7],
  ];
  const bias = [0.3, -0.1, -0.2];
  const observations = [...truths, ...truths.map((truth) => [truth[1]!, truth[2]!, truth[0]!])].map((truth) => {
    const logits = truth.map((value, grade) => 0.5 * Math.log(value) + bias[grade]!);
    const maximum = Math.max(...logits);
    const exps = logits.map((value) => Math.exp(value - maximum));
    const total = exps.reduce((sum, value) => sum + value, 0);
    return { probabilities: exps.map((value) => value / total), grade: argmaxGrade(truth) };
  });
  const parameters = fitCalibration(observations, { iterations: 400, learningRate: 0.1, l2: 0.05 });
  assert.ok(parameters.temperature > 1.1, `temperature ${parameters.temperature}`);
  for (const observation of observations) {
    assert.equal(argmaxGrade(applyCalibration(observation.probabilities, parameters)), observation.grade);
  }
});

test("the budget loop never invents a label and reports a refused callback", () => {
  const items: LaraItem[] = [
    { id: "a", group: "s0", judgeProbabilities: [0.6, 0.3, 0.1] },
    { id: "b", group: "s0", judgeProbabilities: [0.2, 0.6, 0.2] },
    { id: "c", group: "s1", judgeProbabilities: [0.1, 0.3, 0.6] },
  ];
  let calls = 0;
  const result = runLara(items, 2, (item) => {
    calls += 1;
    return item.id === "a" ? null : 1;
  });
  assert.equal(calls, 3);
  assert.deepEqual(result.labels.map((entry) => entry.itemId).sort(), ["b", "c"]);
  assert.deepEqual(result.refused, [{ itemId: "a", reason: "callback-returned-nothing" }]);
  assert.deepEqual(result.unlabeledIds, ["a"]);
  assert.equal(result.calibratedLabels.length, result.unlabeledIds.length);
});

test("the coverage floor keeps every group in the label set", () => {
  const systems = Array.from({ length: 10 }, (_, index) => `s${index}`);
  const items: LaraItem[] = systems.flatMap((group, _system) =>
    Array.from({ length: 5 }, (_, index) => ({
      id: `${group}t${index}`,
      group,
      judgeProbabilities: [0.2 + 0.05 * index, 0.5, 0.3 - 0.05 * index],
    })),
  );
  const result = runLara(items, 20, () => 0, { warmup: 2 });
  assert.equal(result.labels.length, 20);
  for (const group of systems) {
    assert.ok(result.selected.some((entry) => entry.group === group), `${group} was not covered`);
  }
});

test("Kendall tau and ECE report the expected values", () => {
  assert.equal(kendallTau([3, 2, 1], [3, 2, 1]), 1);
  assert.equal(kendallTau([3, 2, 1], [1, 2, 3]), -1);
  assert.equal(expectedCalibrationError([[1, 0, 0], [0, 1, 0]], [0, 1]), 0);
  const ece = expectedCalibrationError([[0.4, 0.35, 0.25], [0.4, 0.35, 0.25]], [2, 2]);
  assert.ok(Math.abs(ece - 0.4) < 1e-9, `ECE ${ece}`);
});

test("the committed fixture meets all four acceptance checks with 20 seeded runs", async () => {
  const fixture = await loadFixture();
  assert.equal(fixture.items.length, 300);
  const report = evaluateLaraBudgets(fixture, [0.1, 0.25], 20);
  assert.deepEqual(report.gate, {
    tauAboveRandomAtEveryBudget: true,
    tauAboveNaiveAtEveryBudget: true,
    pairedPositiveAtLeast15Of20: true,
    eceImprovesAtLeast10PercentAtEveryBudget: true,
  });
  for (const budget of report.budgets) {
    assert.equal(budget.labels, Math.round(300 * budget.fraction));
    assert.equal(budget.laraAheadOfRandom, 20);
    assert.equal(budget.laraAheadOfNaive, 20);
    assert.ok(budget.methods.lara.tauMean > budget.methods.random.tauMean);
    assert.ok(budget.methods.lara.tauMean > budget.methods.naive.tauMean);
    assert.ok(budget.methods.lara.eceRelativeImprovement >= 0.1);
    assert.equal(budget.laraDetail.refused.length, 0);
    assert.equal(budget.laraDetail.selectedIds.length, budget.labels);
    assert.ok(Number.isFinite(budget.laraDetail.parameters.temperature));
    assert.equal(budget.laraDetail.parameters.bias.length, 3);
    assert.ok(budget.laraDetail.maxRankDrop <= 2);
  }
});
