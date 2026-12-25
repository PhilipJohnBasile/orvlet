// Run with: pnpm exec tsx --test packages/shared/test/studio-plan.row2808.test.ts
// Memory and time plan (row 2808, specs/model-studio-plan-row2808.md).
import assert from "node:assert/strict";
import test from "node:test";
import { presetHyperparameters } from "../src/train-and-export/hyperparameters.js";
import { comparePlanWithRun, planParameterCount, planTrainingJob } from "../src/train-and-export/studioPlanRow2808.js";

const GIB = 1024 ** 3;
const shape = { weightsBytes: 1.2 * GIB, hiddenSize: 1024, layers: 28, vocabularySize: 151_936, intermediateSize: 3072 };
const hp = presetHyperparameters("quick");

test("parameters come from weight bytes and bits", () => {
  assert.equal(planParameterCount({ ...shape, weightsBytes: 1_000_000_000 }), 500_000_000);
  assert.equal(planParameterCount({ ...shape, weightsBytes: 500_000_000, quantizationBits: 4 }), 1_000_000_000);
});

test("without history the plan is labelled rough and total = step × iterations", () => {
  const plan = planTrainingJob({ shape, hyperparameters: hp, totalMemoryBytes: 64 * GIB });
  assert.equal(plan.throughputBasis, "rough-default");
  assert.ok(plan.warnings.some((w) => w.includes("rough default")));
  assert.ok(Math.abs(plan.predictedTotalSeconds - plan.predictedStepSeconds * hp.iterations) < 1e-6);
  assert.equal(plan.tokensPerStep, hp.batchSize * hp.maxSequenceLength);
});

test("measured history calibrates throughput by parameter count and checkpointing", () => {
  const params = planParameterCount(shape);
  const same = planTrainingJob({ shape, hyperparameters: { ...hp, gradientCheckpointing: false }, history: [{ parameters: params, tokensPerSecond: 2000, gradientCheckpointing: false }] });
  assert.equal(same.throughputBasis, "measured-history");
  assert.equal(Math.round(same.tokensPerSecond), 2000);
  const half = planTrainingJob({ shape, hyperparameters: { ...hp, gradientCheckpointing: false }, history: [{ parameters: params / 2, tokensPerSecond: 2000, gradientCheckpointing: false }] });
  assert.equal(Math.round(half.tokensPerSecond), 1000);
  const checkpointed = planTrainingJob({ shape, hyperparameters: { ...hp, gradientCheckpointing: true }, history: [{ parameters: params, tokensPerSecond: 2000, gradientCheckpointing: false }] });
  assert.equal(Math.round(checkpointed.tokensPerSecond), 1500);
});

test("warns when the job fits alone but not beside the running engine, and when it never fits", () => {
  const alone = planTrainingJob({ shape, hyperparameters: hp, totalMemoryBytes: 64 * GIB });
  assert.ok(alone.fitsAlone && alone.fitsWithEngine);
  const tight = Math.ceil((alone.predictedPeakBytes + 2 * GIB) / 0.8);
  const withEngine = planTrainingJob({ shape, hyperparameters: hp, totalMemoryBytes: tight, engineFootprintBytes: 6 * GIB });
  assert.ok(withEngine.fitsAlone);
  assert.equal(withEngine.fitsWithEngine, false);
  assert.ok(withEngine.warnings.some((w) => w.includes("running engine")));
  const never = planTrainingJob({ shape, hyperparameters: hp, totalMemoryBytes: 1 * GIB });
  assert.equal(never.fitsAlone, false);
});

test("the comparison divides measured by predicted and omits what the run has not measured", () => {
  const plan = { predictedPeakBytes: 4 * GIB, predictedStepSeconds: 2, predictedTotalSeconds: 200 };
  const lines = comparePlanWithRun(plan, { peakMemoryBytes: 3 * GIB, trainedSeconds: 150, iterations: 100 });
  assert.deepEqual(lines.map((l) => [l.label, l.ratio]), [["Peak memory", 0.75], ["Step time", 0.75], ["Total time", 0.75]]);
  assert.equal(comparePlanWithRun(plan, {})[0]!.measured, undefined);
});
