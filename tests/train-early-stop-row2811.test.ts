import assert from "node:assert/strict";
import test from "node:test";
import {
  earlyStopDetail,
  presetHyperparameters,
  reduceTrainingJob,
  trainingHyperparametersSchema,
  trainingWorkerEventSchema,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import { HYPERPARAMETER_FIELDS, jobEarlyStopLine, parseHyperparameters, presetForm } from "../packages/ui/src/settings/model-library/trainShared.ts";

const base = (): TrainingJob => ({
  id: "early-stop-job",
  kind: "train",
  name: "early stop",
  state: "running",
  createdAt: 1,
  updatedAt: 1,
  attempt: 1,
  iterations: 600,
  hyperparameters: { ...presetHyperparameters("quick"), iterations: 600, earlyStopPatience: 3 },
});

const event = (job: TrainingJob, value: unknown) => reduceTrainingJob(job, { type: "event", attempt: 1, event: trainingWorkerEventSchema.parse(value) }, 2);

test("early stopping settings default off, validate, and refuse GRPO and no-validation runs", () => {
  const quick = presetHyperparameters("quick");
  assert.equal(quick.earlyStopPatience, 0);
  assert.equal(quick.earlyStopMinDelta, 0);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, earlyStopPatience: 3, earlyStopMinDelta: 0.01 }).success, true);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, earlyStopPatience: -1 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, earlyStopPatience: 101 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, earlyStopMinDelta: -0.1 }).success, false);
  const grpo = trainingHyperparametersSchema.safeParse({ ...quick, method: "grpo", earlyStopPatience: 3 });
  assert.equal(grpo.success, false);
  assert.match(grpo.error!.issues.map((issue) => issue.message).join(" "), /GRPO validates reward/u);
  const none = trainingHyperparametersSchema.safeParse({ ...quick, validationBatches: 0, earlyStopPatience: 3 });
  assert.equal(none.success, false);
  assert.match(none.error!.issues[0]!.message, /needs validation batches/u);
  // A job saved before this row has neither field and parses as off.
  const { earlyStopPatience: _p, earlyStopMinDelta: _d, ...legacy } = quick;
  const parsed = trainingHyperparametersSchema.parse(legacy);
  assert.equal(parsed.earlyStopPatience, 0);
});

test("the Train form offers both early stopping fields and parses them", () => {
  assert.ok(HYPERPARAMETER_FIELDS.some((field) => field.key === "earlyStopPatience"));
  assert.ok(HYPERPARAMETER_FIELDS.some((field) => field.key === "earlyStopMinDelta"));
  const parsed = parseHyperparameters({ ...presetForm("quick"), earlyStopPatience: "4", earlyStopMinDelta: "0.02" });
  assert.ok("value" in parsed);
  assert.equal(parsed.value.earlyStopPatience, 4);
  assert.equal(parsed.value.earlyStopMinDelta, 0.02);
});

test("a worker completion with validationNoImprovement ends the job with a readable stop reason and evidence", () => {
  let job = base();
  for (const [iteration, loss] of [[0, 2.0], [50, 1.4], [100, 1.5], [150, 1.6], [200, 1.45]] as const) {
    job = event(job, { event: "validation", iteration, validLoss: loss });
  }
  assert.equal(job.validLoss?.length, 5);
  const summary = { patience: 3, minDelta: 0, bestIteration: 50, bestValidLoss: 1.4, validationsSinceBest: 3 };
  const done = event(job, { event: "completed", iteration: 200, stopReason: "validationNoImprovement", earlyStop: summary });
  assert.equal(done.state, "completed");
  assert.equal(done.stopReason, "validationNoImprovement");
  assert.deepEqual(done.earlyStop, summary);
  assert.equal(done.iteration, 200);
  assert.match(done.detail!, /Stopped early at iteration 200 of 600: held-out loss did not improve for 3 validations in a row\. The best held-out loss was 1\.400 at iteration 50\./u);
  assert.equal(jobEarlyStopLine(done), done.detail);
});

test("the worker event schema rejects an unknown stop reason and a malformed summary", () => {
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "completed", stopReason: "because" }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "completed", stopReason: "validationNoImprovement", earlyStop: { patience: 0 } }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "completed", stopReason: "noRewardVariance" }).success, true);
});

test("a running job shows what the rule is watching; an off or unvalidated job shows nothing", () => {
  let job = base();
  assert.match(jobEarlyStopLine(job)!, /Early stopping on: stops after 3 validations in a row/u);
  for (const [iteration, loss] of [[0, 2.0], [50, 1.4], [100, 1.5]] as const) job = event(job, { event: "validation", iteration, validLoss: loss });
  assert.match(jobEarlyStopLine(job)!, /best held-out loss 1\.400 at iteration 50; 1 of 3 validations without improvement/u);
  const off = { ...job, hyperparameters: { ...job.hyperparameters!, earlyStopPatience: 0 } };
  assert.equal(jobEarlyStopLine(off), undefined);
});

test("earlyStopDetail mentions a minimum gain only when one is set", () => {
  assert.match(earlyStopDetail(90, 600, { patience: 2, minDelta: 0.05, bestIteration: 30, bestValidLoss: 1.2, validationsSinceBest: 2 }), /did not improve by at least 0\.05 for 2 validations/u);
  assert.match(earlyStopDetail(90, undefined, undefined), /held-out loss stopped improving/u);
});
