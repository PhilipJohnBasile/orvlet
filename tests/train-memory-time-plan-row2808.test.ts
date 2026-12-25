import assert from "node:assert/strict";
import test from "node:test";
import {
  calibrationFromJobs,
  canonicalPlanFromEstimate,
  compareTrainingPlan,
  defaultEffectiveFlops,
  estimatePlanSchema,
  flopsPerToken,
  formatPlanDuration,
  planTraining,
  presetHyperparameters,
  trainingModelShape,
  trainingPlanSchema,
  type PlannedJob,
} from "../packages/shared/src/train-and-export/index.ts";
import { jobMemoryProfileLines } from "../packages/ui/src/settings/model-library/trainShared.ts";

const GIB = 1024 ** 3;
const config = { model_type: "qwen3", hidden_size: 2048, num_hidden_layers: 36, intermediate_size: 6144, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 } };
const shape = trainingModelShape(config, 2.3 * GIB)!;
const hp = { ...presetHyperparameters("balanced"), iterations: 600, stepsPerEval: 100, validationBatches: 25 };

test("the plan predicts peak memory, step time and total time, and grows with the work", () => {
  const plan = planTraining({ shape, hyperparameters: hp, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300 });
  assert.equal(estimatePlanSchema.safeParse(plan).success, true);
  // One canonical shape (specs/model-studio-plan-row2808.md): the conversion validates and carries the figures over.
  const canonical = canonicalPlanFromEstimate(plan);
  assert.equal(trainingPlanSchema.safeParse(canonical).success, true, JSON.stringify(trainingPlanSchema.safeParse(canonical)));
  assert.equal(canonical.predictedPeakBytes, plan.predictedPeakMemoryBytes);
  assert.equal(canonical.predictedStepSeconds, plan.predictedStepSeconds);
  assert.equal(canonical.predictedTotalSeconds, plan.predictedTotalSeconds);
  assert.equal(canonical.throughputBasis, "rough-default");
  assert.equal(canonical.flopsPerStep, plan.flopsPerStep);
  assert.equal(canonical.calibrationJobs, 0);
  assert.ok(canonical.warnings.some((warning) => warning.includes("rough default")));
  assert.ok(plan.predictedPeakMemoryBytes > shape.weightsBytes);
  assert.ok(plan.predictedStepSeconds > 0);
  assert.ok(plan.predictedTotalSeconds > plan.predictedStepSeconds * hp.iterations, "total includes load, validation and save");
  assert.equal(plan.basis, "default-estimate");
  assert.equal(plan.tokensAssumeMaxLength, false);
  assert.equal(plan.tokensPerStep, hp.batchSize * 300);
  const longer = planTraining({ shape, hyperparameters: { ...hp, iterations: 1200 }, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300 });
  assert.ok(longer.predictedTotalSeconds > plan.predictedTotalSeconds * 1.8);
  const unknownLength = planTraining({ shape, hyperparameters: hp, totalMemoryBytes: 32 * GIB });
  assert.equal(unknownLength.tokensAssumeMaxLength, true);
  assert.ok(unknownLength.predictedStepSeconds > plan.predictedStepSeconds);
  const bigger = planTraining({ shape, hyperparameters: { ...hp, batchSize: 16 }, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300 });
  assert.ok(bigger.predictedPeakMemoryBytes > plan.predictedPeakMemoryBytes);
  assert.ok(bigger.predictedStepSeconds > plan.predictedStepSeconds);
});

test("full fine-tuning and gradient checkpointing cost more compute per token than plain LoRA", () => {
  const lora = flopsPerToken(shape, { ...hp, fineTuneType: "lora", gradientCheckpointing: false });
  assert.ok(flopsPerToken(shape, { ...hp, fineTuneType: "lora", gradientCheckpointing: true }) > lora);
  assert.ok(flopsPerToken(shape, { ...hp, fineTuneType: "full", gradientCheckpointing: false }) > lora);
  assert.ok(flopsPerToken(shape, { ...hp, numLayers: 4 }) < flopsPerToken(shape, { ...hp, numLayers: -1 }), "fewer trained layers skip most of the backward pass");
});

test("a measured speed from earlier jobs replaces the default and moves the time prediction", () => {
  const first = planTraining({ shape, hyperparameters: hp, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300 });
  const finished: PlannedJob = {
    kind: "train", state: "completed", iteration: 600, iterations: 600, plan: first,
    memoryProfile: { phases: { imports: 1, load: 2, dataset: 0.5, train: 1200, save: 0.2 } },
  };
  const calibration = calibrationFromJobs([finished, { ...finished, state: "failed" }, { kind: "environment", state: "completed" }])!;
  assert.equal(calibration.jobs, 1);
  // A saved job's canonical plan carries the same provenance, so it calibrates identically.
  assert.deepEqual(calibrationFromJobs([{ ...finished, plan: canonicalPlanFromEstimate(first) }]), calibration);
  // A canonical plan saved without provenance (the tokens-per-second planner) is skipped, not guessed from.
  const { flopsPerStep: _flops, computeShareOfLoop: _share, ...withoutProvenance } = canonicalPlanFromEstimate(first);
  assert.equal(calibrationFromJobs([{ ...finished, plan: withoutProvenance }]), undefined);
  assert.ok(Math.abs(calibration.effectiveFlops - (first.flopsPerStep * 600) / (1200 * first.computeShareOfLoop)) < 1);
  const next = planTraining({ shape, hyperparameters: hp, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300, calibration });
  assert.equal(next.basis, "measured-on-this-mac");
  assert.equal(next.calibrationJobs, 1);
  assert.ok(Math.abs(next.predictedStepSeconds - 2) / 2 < 0.02, `step ${next.predictedStepSeconds} should be near the measured 2 s`);
  assert.equal(calibrationFromJobs([]), undefined);
  assert.ok(defaultEffectiveFlops(8 * GIB) < defaultEffectiveFlops(128 * GIB));
});

test("the plan warns when the job will not fit alongside the running engine, and not otherwise", () => {
  const model = trainingModelShape({ ...config, hidden_size: 4096, intermediate_size: 12288, num_hidden_layers: 32 }, 5 * GIB)!;
  const settings = { ...hp, batchSize: 2, maxSequenceLength: 512, gradientCheckpointing: true };
  const alone = planTraining({ shape: model, hyperparameters: settings, totalMemoryBytes: 24 * GIB });
  const peak = alone.predictedPeakMemoryBytes;
  assert.ok(peak < 24 * GIB * 0.6, `fixture should fit alone (peak ${peak})`);
  assert.equal(alone.fit.warning, undefined);
  const withEngine = planTraining({ shape: model, hyperparameters: settings, totalMemoryBytes: 24 * GIB, engine: { footprintBytes: 18 * GIB, model: "orvlet/big-chat" } });
  assert.equal(withEngine.fit.level, alone.fit.level);
  assert.equal(withEngine.fit.withEngineLevel, "wont-fit");
  assert.match(withEngine.fit.warning!, /will not fit alongside the running engine/u);
  assert.match(withEngine.fit.warning!, /orvlet\/big-chat/u);
  const tight = planTraining({ shape: model, hyperparameters: settings, totalMemoryBytes: 24 * GIB, engine: { footprintBytes: Math.max(0, 24 * GIB * 0.7 - peak) } });
  assert.equal(tight.fit.withEngineLevel, "tight");
  assert.match(tight.fit.warning!, /tight alongside the running engine/u);
  const smallEngine = planTraining({ shape: model, hyperparameters: settings, totalMemoryBytes: 24 * GIB, engine: { footprintBytes: 1 * GIB } });
  assert.equal(smallEngine.fit.warning, undefined);
});

test("after the run the prediction is compared with the measured peak, step time and total time", () => {
  const plan = planTraining({ shape, hyperparameters: hp, totalMemoryBytes: 32 * GIB, meanExampleTokens: 300 });
  const job: PlannedJob = {
    kind: "train", state: "completed", iteration: 600, iterations: 600, plan, peakMemoryBytes: Math.round(plan.predictedPeakMemoryBytes * 0.8),
    memoryProfile: { phases: { imports: 1, load: 3, dataset: 1, train: plan.predictedStepSeconds * 600 * 1.5, save: 1 } },
  };
  const comparison = compareTrainingPlan(job)!;
  assert.deepEqual(comparison.rows.map((row) => row.label), ["Peak memory", "Step time", "Total time"]);
  assert.ok(Math.abs(comparison.rows[0]!.ratio - 0.8) < 0.01);
  assert.ok(Math.abs(comparison.rows[1]!.ratio - 1.5) < 0.01);
  assert.equal(comparison.endedEarly, false);
  assert.equal(compareTrainingPlan({ ...job, state: "running" }), undefined, "no comparison until the run ends");
  assert.equal(compareTrainingPlan({ ...job, plan: undefined }), undefined, "no comparison without a plan");
  const early = compareTrainingPlan({ ...job, iteration: 200, memoryProfile: { phases: { imports: 1, load: 3, dataset: 1, train: plan.predictedStepSeconds * 200, save: 1 } } })!;
  assert.equal(early.endedEarly, true);
  assert.equal(early.iterationsRun, 200);
  assert.ok(Math.abs(early.rows[1]!.ratio - 1) < 0.01, "step time is per iteration actually run");
  // The job record carries the canonical shape; the Train lines render it with the shipped phrasing.
  const lines = jobMemoryProfileLines({ id: "j", name: "j", createdAt: 1, updatedAt: 1, attempt: 1, ...job, plan: canonicalPlanFromEstimate(plan) } as never);
  assert.ok(lines.some((line) => /^Plan vs run, peak memory: predicted .+, measured .+ \(80%\)$/u.test(line)), lines.join("\n"));
  assert.ok(lines.some((line) => /^Plan vs run, step time: predicted .+, measured .+ \(150%\)$/u.test(line)), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("Plan vs run, total time: predicted ")), lines.join("\n"));
});

test("durations read naturally", () => {
  assert.equal(formatPlanDuration(0.2), "1 s");
  assert.equal(formatPlanDuration(45), "45 s");
  assert.equal(formatPlanDuration(600), "10 min");
  assert.equal(formatPlanDuration(3 * 3600 + 20 * 60), "3 h 20 min");
  assert.equal(formatPlanDuration(Number.NaN), "unknown");
});
