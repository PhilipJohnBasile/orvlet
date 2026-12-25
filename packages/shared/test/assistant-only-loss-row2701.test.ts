import assert from "node:assert/strict";
import test from "node:test";
import { assistantOnlyLossMask, buildAssistantLossPreview, renderChatTokens, validateTrainingDataset, trainingHyperparametersSchema } from "../src/train-and-export/index.js";

const multi = [
  { role: "system", content: "Be brief" },
  { role: "user", content: "Hi there" },
  { role: "assistant", content: "Hello" },
  { role: "user", content: "Bye" },
  { role: "assistant", content: "See you" },
] as const;

test("multi-turn with system prompt: exact mask", () => {
  const mask = assistantOnlyLossMask(renderChatTokens(multi));
  assert.deepEqual(mask, [
    0, 0, 0, 0, // system header, Be, brief, end
    0, 0, 0, 0, // user
    0, 1, 1, // assistant header masked, Hello, end
    0, 0, 0, // user Bye
    0, 1, 1, 1, // assistant header, See, you, end
  ]);
});

test("tool message is masked", () => {
  const p = buildAssistantLossPreview([
    { role: "user", content: "weather" },
    { role: "assistant", content: "call" },
    { role: "tool", content: "sunny 20C" },
    { role: "assistant", content: "Sunny" },
  ], true);
  assert.deepEqual(p.mask, [0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 1]);
  assert.deepEqual(p.maskedList.slice(4, 9), ["<|tool|>", "sunny", "20C", "<|end|>", "<|assistant|>"]);
});

test("off means every token trains", () => {
  const p = buildAssistantLossPreview(multi, false);
  assert.equal(p.maskedTokens, 0);
});

test("schema option defaults off and accepts on", () => {
  const base = { iterations: 10, batchSize: 1, learningRate: 0.0001, numLayers: 4, rank: 8, scale: 20, dropout: 0, maxSequenceLength: 512, stepsPerEval: 10, validationBatches: 1, saveEvery: 10, gradientCheckpointing: false, maskPrompt: false, seed: 1 };
  assert.equal(trainingHyperparametersSchema.parse(base).assistantOnlyLoss, false);
  assert.equal(trainingHyperparametersSchema.parse({ ...base, assistantOnlyLoss: true }).assistantOnlyLoss, true);
});

test("dataset preview lists masked tokens only when enabled", () => {
  const line = JSON.stringify({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Yo" }] });
  const on = validateTrainingDataset(line, { assistantOnlyLoss: true });
  assert.deepEqual(on.preview[0]!.lossMask!.maskedList, ["<|user|>", "Hi", "<|end|>", "<|assistant|>"]);
  assert.equal(validateTrainingDataset(line).preview[0]!.lossMask, undefined);
});
