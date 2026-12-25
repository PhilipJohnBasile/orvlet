import assert from "node:assert/strict";
import test from "node:test";

import {
  adapterRecordSchema,
  presetHyperparameters,
  trainingRequestSchema,
  type DecisionLabelProvenance,
} from "../packages/shared/src/train-and-export/index.ts";

const provenance: DecisionLabelProvenance = {
  rightsBasis: "owned",
  labelSource: "Orvlet authored task cases",
  labelOwner: "Orvlet contributors",
  labelMethod: "Human-authored deterministic policy cases",
  rightsConfirmed: true,
  noJevOutputs: true,
};

const baseRequest = {
  op: "startTraining" as const,
  model: "mlx-community/Qwen3-0.6B-4bit",
  preparedDatasetId: "047ab4ab-4fa7-4c49-bb1e-401ea8f67240",
  name: "decision-adapter",
  hyperparameters: { ...presetHyperparameters("quick"), method: "decision" as const, decisionBrierCoefficient: 0.5 },
  decisionProvenance: provenance,
};

test("decision training accepts only a prepared dataset and reviewed rights attestation", () => {
  const parsed = trainingRequestSchema.safeParse(baseRequest);
  assert.equal(parsed.success, true);
  if (parsed.success && parsed.data.op === "startTraining") {
    assert.equal(parsed.data.hyperparameters.method, "decision");
    assert.equal(parsed.data.decisionProvenance?.noJevOutputs, true);
  }
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, preparedDatasetId: undefined }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, decisionProvenance: undefined }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, datasetPath: "/tmp/labels.jsonl" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, decisionProvenance: { ...provenance, noJevOutputs: false } }).success, false);
});

test("third-party label provenance requires an SPDX identifier", () => {
  const licensed = { ...provenance, rightsBasis: "licensed" as const, spdxLicense: "CC-BY-4.0" };
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, decisionProvenance: licensed }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...baseRequest, decisionProvenance: { ...licensed, spdxLicense: undefined } }).success, false);
});

test("adapter record retains decision objective, exact prompt and protected split hashes", () => {
  const record = adapterRecordSchema.parse({
    format: "orvlet.adapter",
    version: 1,
    id: "decision-adapter",
    name: "Decision adapter",
    baseModel: "mlx-community/Qwen3-0.6B-4bit",
    datasetName: "Reviewed decision examples",
    datasetSHA256: "a".repeat(64),
    trainExamples: 18,
    validExamples: 4,
    hyperparameters: { ...presetHyperparameters("quick"), method: "decision", decisionBrierCoefficient: 0.5 },
    iterations: 12,
    finalTrainLoss: 0.4,
    finalValidLoss: 0.5,
    peakMemoryBytes: 100,
    trainedSeconds: 2,
    tokensPerSecond: 12,
    mlxLm: "0.31.3",
    python: "3.12.0",
    createdAt: 1,
    adapterSHA256: "b".repeat(64),
    decision: {
      objective: "orvlet-candidate-logloss-brier-v1",
      promptRevision: "orvlet-systemone-labels-v1",
      brierCoefficient: 0.5,
      baseModelLicense: {
        id: "Apache-2.0",
        name: "Apache License 2.0",
        category: "permissive",
        requiresAcceptance: false,
        summary: "Permissive open-source license",
      },
      preparedManifestSHA256: "a".repeat(64),
      protectedTestSHA256: "c".repeat(64),
      provenance,
    },
  });
  assert.equal(record.decision?.protectedTestSHA256, "c".repeat(64));
  assert.equal(record.decision?.provenance.labelOwner, "Orvlet contributors");
});

test("decision provenance is refused on other methods and missing rights confirmation is refused", () => {
  assert.equal(
    trainingRequestSchema.safeParse({ ...baseRequest, hyperparameters: { ...presetHyperparameters("quick") } }).success,
    false,
    "SFT must not carry decision provenance",
  );
  assert.equal(
    trainingRequestSchema.safeParse({ ...baseRequest, decisionProvenance: { ...provenance, rightsConfirmed: false } }).success,
    false,
  );
});

test("decision hyperparameters refuse modes the worker loop does not implement", () => {
  const withHp = (patch: Record<string, unknown>) =>
    trainingRequestSchema.safeParse({ ...baseRequest, hyperparameters: { ...baseRequest.hyperparameters, ...patch } }).success;
  assert.equal(withHp({}), true);
  assert.equal(withHp({ fineTuneType: "dora" }), false, "decision trains LoRA only");
  assert.equal(withHp({ fineTuneType: "full" }), false);
  assert.equal(withHp({ optimizer: "sgd" }), false, "decision runs Adam only");
  assert.equal(withHp({ sequencePacking: true }), false);
  assert.equal(withHp({ gradientCheckpointing: true }), false);
  assert.equal(withHp({ decisionBrierCoefficient: 2.5 }), false, "coefficient is bounded to the worker's 0-2 range");
  assert.equal(withHp({ decisionBrierCoefficient: Number.NaN }), false);
});
