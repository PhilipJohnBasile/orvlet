// Row 2003 (specs/train-dt-lora-rank-allocation-row-2003.md): DT-LoRA is a strict optional field of
// the public hyperparameters, admitted only for SFT LoRA without packing and only when both rank
// branches are non-empty. The worker's real rank mask is covered by test_dt_lora_row2003.py and the
// real paired run in docs/parity-workstreams/receipts/m1-20261030/2003/.
import assert from "node:assert/strict";
import test from "node:test";
import {
  presetHyperparameters,
  trainingHyperparametersSchema,
  trainingRequestSchema,
  type TrainingHyperparameters,
} from "../packages/shared/src/train-and-export/index.ts";

const base = (): TrainingHyperparameters => ({
  ...presetHyperparameters("quick"),
  iterations: 12,
  saveEvery: 3,
  batchSize: 4,
  rank: 4,
});

test("DT-LoRA is optional and defaults the stable fraction to one half", () => {
  const plain = trainingHyperparametersSchema.parse(base());
  assert.equal(plain.dtLora, undefined);

  const parsed = trainingHyperparametersSchema.parse({ ...base(), dtLora: { stableRank: 2 } });
  assert.deepEqual(parsed.dtLora, { stableRank: 2, stableFraction: 0.5 });

  const explicit = trainingHyperparametersSchema.parse({ ...base(), dtLora: { stableRank: 1, stableFraction: 0.25 } });
  assert.deepEqual(explicit.dtLora, { stableRank: 1, stableFraction: 0.25 });
});

test("DT-LoRA refuses empty rank branches and one-iteration schedules", () => {
  for (const dtLora of [
    { stableRank: 4 },
    { stableRank: 5 },
    { stableRank: 0 },
    { stableRank: 2, stableFraction: 0 },
    { stableRank: 2, stableFraction: 0.95 },
    { stableRank: 2, dynamicRank: 2 },
  ]) {
    assert.equal(trainingHyperparametersSchema.safeParse({ ...base(), dtLora }).success, false, JSON.stringify(dtLora));
  }
  assert.equal(
    trainingHyperparametersSchema.safeParse({ ...base(), iterations: 1, dtLora: { stableRank: 2 } }).success,
    false,
  );
});

test("DT-LoRA is SFT LoRA without sequence packing only", () => {
  for (const change of [
    { method: "dpo" as const },
    { method: "grpo" as const },
    { fineTuneType: "dora" as const },
    { fineTuneType: "full" as const },
    { sequencePacking: true },
  ]) {
    assert.equal(
      trainingHyperparametersSchema.safeParse({ ...base(), ...change, dtLora: { stableRank: 2 } }).success,
      false,
      JSON.stringify(change),
    );
  }
});

test("the strict training request carries DT-LoRA to startTraining and estimate", () => {
  const hyperparameters = { ...base(), dtLora: { stableRank: 2 } };
  assert.equal(
    trainingRequestSchema.safeParse({ op: "estimate", model: "orvlet/model", hyperparameters }).success,
    true,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "startTraining",
      model: "orvlet/model",
      name: "dt-lora",
      hyperparameters,
    }).success,
    true,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "startTraining",
      model: "orvlet/model",
      name: "dt-lora",
      hyperparameters: { ...hyperparameters, dtLora: { stableRank: 4 } },
    }).success,
    false,
  );
});
