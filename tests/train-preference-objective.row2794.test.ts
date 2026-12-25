// Run with: pnpm exec tsx --test tests/train-preference-objective.row2794.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { PREFERENCE_OBJECTIVES, trainingHyperparametersSchema, PREFERENCE_OBJECTIVE_LABELS, TRAINING_PRESETS } from "../packages/shared/src/train-and-export/index.ts";

const { preferenceObjective: _preset, ...BASE } = TRAINING_PRESETS.balanced.hyperparameters;

test("preferenceObjective defaults to DPO (older jobs) and accepts the other five; unknown names are refused", () => {
  assert.equal(trainingHyperparametersSchema.parse(BASE).preferenceObjective, "dpo");
  for (const objective of PREFERENCE_OBJECTIVES) {
    assert.equal(trainingHyperparametersSchema.parse({ ...BASE, method: "dpo", preferenceObjective: objective }).preferenceObjective, objective);
    assert.ok(PREFERENCE_OBJECTIVE_LABELS[objective]);
  }
  assert.deepEqual([...PREFERENCE_OBJECTIVES], ["dpo", "ipo", "simpo", "orpo", "kto", "cpo"]);
  assert.throws(() => trainingHyperparametersSchema.parse({ ...BASE, preferenceObjective: "ppo" }));
});
