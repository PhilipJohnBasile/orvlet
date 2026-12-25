import assert from "node:assert/strict";
import test from "node:test";
import { GRPO_VARIANTS, TRAINING_PRESETS, grpoVariantSchema, trainingHyperparametersSchema } from "../src/train-and-export/hyperparameters.js";

const base = { ...TRAINING_PRESETS.quick.hyperparameters, method: "grpo" as const };

test("every group-relative variant is admitted for a GRPO job", () => {
  assert.deepEqual([...GRPO_VARIANTS], ["grpo", "dr_grpo", "dapo", "gspo", "rloo"]);
  for (const variant of GRPO_VARIANTS) {
    const parsed = trainingHyperparametersSchema.safeParse({ ...base, grpoVariant: variant });
    assert.ok(parsed.success, variant);
    assert.equal(parsed.data.grpoVariant, variant);
  }
  assert.ok(!grpoVariantSchema.safeParse("ppo").success);
});

test("variants and verifier scripts are GRPO-only and the clip band must be ordered", () => {
  const sft = trainingHyperparametersSchema.safeParse({ ...TRAINING_PRESETS.quick.hyperparameters, grpoVariant: "dapo" });
  assert.ok(!sft.success);
  const verifierOnSft = trainingHyperparametersSchema.safeParse({ ...TRAINING_PRESETS.quick.hyperparameters, grpoVerifier: "score.py" });
  assert.ok(!verifierOnSft.success);
  const inverted = trainingHyperparametersSchema.safeParse({ ...base, grpoVariant: "dapo", grpoClipEpsilon: 0.3, grpoClipEpsilonHigh: 0.2 });
  assert.ok(!inverted.success);
  const ordered = trainingHyperparametersSchema.safeParse({ ...base, grpoVariant: "dapo", grpoClipEpsilon: 0.2, grpoClipEpsilonHigh: 0.28 });
  assert.ok(ordered.success);
});

test("the verifier must be a .py file name inside the dataset folder", () => {
  for (const bad of ["../score.py", "/tmp/score.py", ".hidden.py", "score.sh"]) {
    assert.ok(!trainingHyperparametersSchema.safeParse({ ...base, grpoVerifier: bad }).success, bad);
  }
  const ok = trainingHyperparametersSchema.safeParse({ ...base, grpoVerifier: "arithmetic_verifier.py" });
  assert.ok(ok.success);
  assert.equal(ok.data.grpoVerifier, "arithmetic_verifier.py");
});
