// GRPO uniform-reward batches are skipped and reported; an early stop completes with a plain reason
// (specs/train-grpo.md, "Input and reward").
import assert from "node:assert/strict";
import test from "node:test";
import {
  TRAINING_PRESETS,
  reduceTrainingJob,
  trainingHyperparametersSchema,
  trainingWorkerEventSchema,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";

const hyperparameters = { ...TRAINING_PRESETS.quick.hyperparameters, method: "grpo" as const, grpoUniformBatchLimit: 3 };
const baseJob: TrainingJob = {
  id: "grpo-uniform-test",
  kind: "train",
  name: "grpo",
  state: "queued",
  createdAt: 1,
  updatedAt: 1,
  attempt: 0,
  hyperparameters,
};

const progress = (iteration: number, trainLoss: number | null, skippedBatches: number) => ({
  event: "progress" as const,
  iteration,
  iterations: 20,
  trainLoss,
  trainReward: 0.75,
  skippedBatches,
  learningRate: 1e-4,
  iterationsPerSecond: 1,
  tokensPerSecond: 10,
  trainedTokens: 40,
  peakMemoryBytes: 5,
  elapsedSeconds: iteration,
});

test("the uniform-batch limit is bounded and defaults to 8", () => {
  const { grpoUniformBatchLimit: _omitted, ...withoutLimit } = hyperparameters;
  assert.equal(trainingHyperparametersSchema.parse(withoutLimit).grpoUniformBatchLimit, 8);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...hyperparameters, grpoUniformBatchLimit: 0 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...hyperparameters, grpoUniformBatchLimit: 65 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...hyperparameters, grpoUniformBatchLimit: 2.5 }).success, false);
});

test("skipped batches are counted without a loss point, and an early stop completes with a plain detail", () => {
  assert.equal(trainingWorkerEventSchema.safeParse(progress(3, null, 1)).success, true);
  assert.equal(trainingWorkerEventSchema.safeParse(progress(3, null, -1)).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "completed", iteration: 9, stopReason: "other" }).success, false);

  let job = reduceTrainingJob(baseJob, { type: "started", attempt: 1 }, 2);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: progress(1, 0.5, 0) }, 3);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: progress(2, null, 1) }, 4);
  assert.equal(job.skippedBatches, 1);
  assert.deepEqual(job.trainLoss, [{ iteration: 1, loss: 0.5 }], "a skipped batch adds no loss point");
  assert.equal(job.iteration, 2);

  const completed = trainingWorkerEventSchema.parse({ event: "completed", iteration: 9, stopReason: "noRewardVariance" });
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: completed }, 5);
  assert.equal(job.state, "completed");
  assert.equal(job.iteration, 9);
  assert.match(job.detail ?? "", /Finished early at iteration 9: every answer group scored the same for 3 consecutive batches/u);

  const normal = reduceTrainingJob(baseJob, { type: "started", attempt: 1 }, 2);
  const done = reduceTrainingJob(normal, { type: "event", attempt: 1, event: { event: "completed", iteration: 20 } }, 3);
  assert.equal(done.detail, undefined);
});
