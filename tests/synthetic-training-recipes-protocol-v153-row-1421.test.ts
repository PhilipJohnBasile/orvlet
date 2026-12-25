import assert from "node:assert/strict";
import test from "node:test";
import { presetHyperparameters } from "../packages/shared/src/train-and-export/hyperparameters.ts";
import { trainingRequestSchema } from "../packages/shared/src/train-and-export/protocol.ts";
import type { SyntheticTrainingRecipeDraft } from "../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts";

const recipe: SyntheticTrainingRecipeDraft = {
  title: "Bounded local recipe",
  systemPrompt: "Write one original example.",
  promptTemplate: "Explain {{seed}} at {{difficulty}} difficulty. Example {{sampleIndex}}.",
  difficulty: "easy",
  outputMapping: { format: "text", responseField: "text" },
  temperature: 0.6,
  maxOutputTokens: 256,
};

test("recipe IPC rejects unknown fields and incomplete edit digests", () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "listSyntheticRecipes" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "listSyntheticRecipes", path: "/outside" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "saveSyntheticRecipe", recipe }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "saveSyntheticRecipe", id: "6afcb4ac-850a-4527-81c4-3acbd8960a44", recipe }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "saveSyntheticRecipe", id: "6afcb4ac-850a-4527-81c4-3acbd8960a44", expectedSHA256: "c".repeat(64), recipe }).success, true);
});

test("generation IPC bounds model sampling and requires fresh UUIDs and the saved recipe digest", () => {
  const request = {
    op: "generateSyntheticSamples",
    requestId: "c6f1139e-1bd3-44a1-ad5e-92eb14284e8f",
    recipeId: "6afcb4ac-850a-4527-81c4-3acbd8960a44",
    recipeSHA256: "c".repeat(64),
    modelId: "models/local-chat",
    seed: "a small topic",
    sampleCount: 10,
  };
  assert.equal(trainingRequestSchema.safeParse(request).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...request, sampleCount: 11 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...request, requestId: "retry" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...request, recipeSHA256: "bad" }).success, false);
});

test("startTraining binds the reviewed export ID and manifest digest to its exact JSONL file", () => {
  const base = {
    op: "startTraining",
    model: "models/local-chat",
    datasetPath: "/Users/example/Library/Application Support/Orvlet/training/exports/synthetic.jsonl",
    name: "synthetic-run",
    hyperparameters: presetHyperparameters("quick"),
  };
  assert.equal(trainingRequestSchema.safeParse(base).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, syntheticExportId: "6afcb4ac-850a-4527-81c4-3acbd8960a44" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, syntheticExportId: "6afcb4ac-850a-4527-81c4-3acbd8960a44", syntheticExportManifestSHA256: "c".repeat(64) }).success, true);
  assert.equal(trainingRequestSchema.safeParse({
    ...base,
    datasetPath: undefined,
    preparedDatasetId: "1c6b87f8-f0aa-4d7b-8d3c-0aaea9a421a6",
    syntheticExportId: "6afcb4ac-850a-4527-81c4-3acbd8960a44",
    syntheticExportManifestSHA256: "c".repeat(64),
  }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, hyperparameters: { ...presetHyperparameters("quick"), method: "grpo" } }).success, true);
});
