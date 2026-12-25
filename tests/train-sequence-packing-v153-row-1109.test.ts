import assert from "node:assert/strict";
import test from "node:test";
import { presetHyperparameters, trainingHyperparametersSchema } from "../packages/shared/src/train-and-export/hyperparameters.js";

test("new SFT presets and legacy saved settings keep sequence packing opt-in", () => {
  const fresh = presetHyperparameters("quick");
  assert.equal(fresh.method, "sft");
  assert.equal(fresh.sequencePacking, false);

  const legacy: Record<string, unknown> = { ...fresh };
  delete legacy.sequencePacking;
  const parsed = trainingHyperparametersSchema.parse(legacy);
  assert.equal(parsed.sequencePacking, false);

  const disabled = trainingHyperparametersSchema.parse({ ...fresh, sequencePacking: false });
  assert.equal(disabled.sequencePacking, false);
});
