// Row 2812 (specs/model-studio-multi-lora-row2812.md): request rules and the plain-language report. The trainer itself is
// tested in native/train-worker/tests/test_multi_lora_row2812.py (batch equals solo, per-job cancel, refusals).
import assert from "node:assert/strict";
import test from "node:test";
import { describeTogether, presetHyperparameters, togetherRecordSchema, togetherRequestSchemas } from "../packages/shared/src/train-and-export/index.ts";

const [start] = togetherRequestSchemas;
const ok = { op: "startTogether", model: "m", jobs: [{ name: "a", datasetPath: "/a.jsonl" }, { name: "b", datasetPath: "/b.jsonl", learningRate: 0.0002 }], hyperparameters: presetHyperparameters("quick") };

test("two to four distinctly named LoRA SFT jobs", () => {
  assert.equal(start.parse(ok).compareSolo, false);
  assert.equal(start.safeParse({ ...ok, jobs: [ok.jobs[0]] }).success, false);
  assert.equal(start.safeParse({ ...ok, jobs: [ok.jobs[0], { ...ok.jobs[1], name: "a" }] }).success, false);
  assert.equal(start.safeParse({ ...ok, hyperparameters: { ...ok.hyperparameters, fineTuneType: "dora" } }).success, false);
  assert.equal(start.safeParse({ ...ok, hyperparameters: { ...ok.hyperparameters, sequencePacking: true } }).success, false);
});

test("each job keeps its own loss curve", () => {
  const curve = (offset: number) => Array.from({ length: 12 }, (_, index) => ({ iteration: index + 1, loss: 2.5 - index * 0.05 + offset }));
  const record = togetherRecordSchema.parse({
    id: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", at: 1, model: "base", state: "completed",
    members: [
      { name: "a", state: "completed", iteration: 12, iterations: 12, lossCurve: curve(0) },
      { name: "b", state: "completed", iteration: 12, iterations: 12, lossCurve: curve(0.4) },
    ],
  });
  assert.equal(record.members[0]!.lossCurve!.length, 12);
  assert.notEqual(record.members[0]!.lossCurve!.at(-1)!.loss, record.members[1]!.lossCurve!.at(-1)!.loss, "curves stay separate per job");
  assert.equal(togetherRecordSchema.safeParse({ ...record, members: [{ ...record.members[0], lossCurve: [{ iteration: 0, loss: 1 }] }, record.members[1]] }).success, false);
  assert.equal(togetherRecordSchema.safeParse({ ...record, members: [{ ...record.members[0], lossCurve: [{ iteration: 1, loss: Number.NaN }] }, record.members[1]] }).success, false);
});

test("the report names each job, its adapter and the comparison with its solo run", () => {
  const record = togetherRecordSchema.parse({
    id: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", at: 1, model: "base", state: "completed", seconds: 12.4, sharedModules: 56,
    members: [{ name: "a", state: "completed", iteration: 20, iterations: 20, validLoss: 1.5, adapterId: "a" }, { name: "b", state: "stopped", iteration: 8, iterations: 20, validLoss: 1.9, adapterId: "b" }],
    solo: { ok: true, weightTolerance: 0.001, lossTolerance: 0.01, checks: [{ id: "a", maxRelativeWeightDifference: 2e-6, validLossBatch: 1.5, validLossSolo: 1.5, relativeValidLossDifference: 0 }] },
  });
  const lines = describeTogether(record);
  assert.match(lines[0]!, /2 jobs on base trained in one batch in 12 s, sharing 56 base layers/u);
  assert.match(lines[1]!, /a: completed, 20\/20 steps, held-out loss 1\.5000, adapter a/u);
  assert.match(lines[2]!, /b: stopped, 8\/20 steps/u);
  assert.match(lines[3]!, /a against its solo run: adapter weights differ by 2\.0e-4% .* held-out loss by 0\.00%/u);
  assert.match(lines[4]!, /Every result equals its solo run within tolerance/u);
});
