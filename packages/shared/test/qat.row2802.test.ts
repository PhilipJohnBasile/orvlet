// Run with: pnpm exec tsx --test packages/shared/test/qat.row2802.test.ts
// Quantization-aware training settings (row 2802, specs/train-qat-row2802.md).
import assert from "node:assert/strict";
import test from "node:test";
import { presetHyperparameters, trainingHyperparametersSchema } from "../src/train-and-export/hyperparameters.js";
import { qatSchema } from "../src/train-and-export/qatRow2802.js";

const base = () => ({ ...presetHyperparameters("quick"), dropout: 0, qat: { bits: 4, groupSize: 64 } });

test("a job without qat parses as before", () => {
  assert.equal(trainingHyperparametersSchema.parse(presetHyperparameters("quick")).qat, undefined);
});

test("defaults and bounds", () => {
  assert.deepEqual(qatSchema.parse({}), { bits: 4, groupSize: 64 });
  for (const bits of [2, 3, 4, 5, 6, 8]) assert.equal(qatSchema.safeParse({ bits }).success, true);
  for (const bits of [1, 7, 9, 4.5]) assert.equal(qatSchema.safeParse({ bits }).success, false);
  for (const groupSize of [32, 64, 128]) assert.equal(qatSchema.safeParse({ groupSize }).success, true);
  for (const groupSize of [16, 48, 256]) assert.equal(qatSchema.safeParse({ groupSize }).success, false);
  assert.equal(qatSchema.safeParse({ extra: 1 }).success, false);
});

test("qat is admitted for SFT LoRA or full weights without dropout or DT-LoRA", () => {
  assert.equal(trainingHyperparametersSchema.safeParse(base()).success, true);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...base(), fineTuneType: "full" }).success, true);
  for (const bad of [{ method: "dpo" }, { fineTuneType: "dora" }, { dropout: 0.1 }, { dtLora: { stableRank: 2 } }]) {
    const result = trainingHyperparametersSchema.safeParse({ ...base(), ...bad });
    assert.equal(result.success, false, JSON.stringify(bad));
    assert.ok(!result.success && result.error.issues.some((issue) => issue.path[0] === "qat" || issue.path[0] === "fineTuneType" || issue.path[0] === "dtLora"));
  }
});
