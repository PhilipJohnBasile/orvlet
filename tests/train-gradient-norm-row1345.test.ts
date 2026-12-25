// Row 1345: gradient-norm event validation, local job history and chart coordinates.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reduceTrainingJob, trainingWorkerEventSchema, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import { TrainingJobStore } from "../packages/desktop/src/main/training/trainingJobStore.ts";
import { gradientNormPath } from "../packages/ui/src/settings/model-library/gradientNormPath.ts";

const baseJob: TrainingJob = {
  id: "gradient-norm-test",
  kind: "train",
  name: "gradient norm",
  state: "queued",
  createdAt: 1,
  updatedAt: 1,
  attempt: 0,
};

const progress = (iteration: number, gradientNorm?: number, gradientNormIteration?: number) => ({
  event: "progress" as const,
  iteration,
  iterations: 2_500,
  trainLoss: 2 / iteration,
  ...(gradientNorm === undefined ? {} : { gradientNorm }),
  ...(gradientNormIteration === undefined ? {} : { gradientNormIteration }),
  learningRate: 1e-4,
  iterationsPerSecond: 1,
  tokensPerSecond: 100,
  trainedTokens: iteration * 100,
  peakMemoryBytes: 5,
  elapsedSeconds: iteration,
});

test("gradient norm is validated, persisted through resume, and stale attempts cannot replace it", async () => {
  assert.equal(trainingWorkerEventSchema.safeParse(progress(10, 1.25, 9)).success, true);
  assert.equal(trainingWorkerEventSchema.safeParse(progress(10, 1.25, 11)).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse(progress(10, undefined, 9)).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse(progress(10, -0.1, 9)).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse(progress(10, Number.POSITIVE_INFINITY, 9)).success, false);

  let job = reduceTrainingJob(baseJob, { type: "started", attempt: 1 }, 2);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: progress(10, 1.25, 9) }, 3);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: progress(11) }, 4);
  job = reduceTrainingJob(job, { type: "event", attempt: 0, event: progress(12, 99, 11) }, 5);
  assert.deepEqual(job.gradientNorm, [{ iteration: 9, value: 1.25 }]);

  for (let iteration = 12; iteration <= 2_500; iteration += 1) {
    job = reduceTrainingJob(job, { type: "event", attempt: 1, event: progress(iteration, iteration / 100, iteration) }, iteration + 2);
  }
  assert.ok((job.gradientNorm?.length ?? 0) <= 2_000);
  assert.equal(job.gradientNorm?.at(-1)?.iteration, 2_500);

  const directory = await mkdtemp(join(tmpdir(), "orvlet-gradient-norm-test-"));
  try {
    const path = join(directory, "jobs.json");
    const writer = new TrainingJobStore(path, () => 6);
    await writer.load();
    writer.put(job);
    await writer.flush();

    const reader = new TrainingJobStore(path, () => 7);
    await reader.load();
    const restored = reader.get(job.id)!;
    assert.deepEqual(restored.gradientNorm, job.gradientNorm);
    const resumed = reduceTrainingJob(restored, { type: "command", command: "resume" }, 8);
    assert.deepEqual(resumed.gradientNorm, restored.gradientNorm);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("gradient-norm chart scales the actual iteration range and hides an incomplete series", () => {
  assert.equal(gradientNormPath([{ iteration: 5, value: 0.5 }], 200, 20), "");
  assert.equal(
    gradientNormPath([{ iteration: 2, value: 0.5 }, { iteration: 4, value: 2.5 }], 200, 20),
    "0.0,20.0 200.0,0.0",
  );
  assert.equal(
    gradientNormPath([{ iteration: 2, value: 5 }, { iteration: 3, value: 5 }], 100, 10),
    "0.0,10.0 100.0,10.0",
  );
});
