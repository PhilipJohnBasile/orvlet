// Run with: pnpm exec tsx --test packages/shared/test/model-chat-profiles.meta.test.ts
// Meta open-weight families (specs/meta-open-models.md, "Chat profiles"): Muse Glimmer resolves to
// its own profile with Meta's recommended sampling, Llama 3/4 ids keep the Llama profile, and a
// caller's own sampling always wins.
import assert from "node:assert/strict";
import test from "node:test";
import { chatProfileFor, samplingFor } from "../src/model-chat-profiles.ts";

test("Muse Glimmer ids in every shape resolve to the Muse profile", () => {
  for (const id of [
    "orvlet/mlx-community--Muse-Glimmer-30B-4bit",
    "mlx-community/Muse-Glimmer-30B-4bit",
    "orvlet/meta-models--Muse-Glimmer-30B-GGUF--Muse-Glimmer-30B-KQuant-17GB-Q4_K_M/Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf",
    "meta-models/Muse-Spark-Open-816B-A42B",
    "muse-glimmer:30b",
  ]) {
    const profile = chatProfileFor(id);
    assert.equal(profile.family, "muse", id);
    assert.equal(profile.defaultTemperature, 1.0);
    assert.equal(profile.defaultTopP, 0.95);
  }
});

test("Llama 3 and Llama 4 ids keep the Llama profile; a Muse word alone is not enough", () => {
  for (const id of [
    "orvlet/mlx-community--Llama-3.1-8B-Instruct-4bit",
    "orvlet/ggml-org--Llama-4-Scout-17B-16E-Instruct-GGUF--Llama-4-Scout-17B-16E-Instruct-Q4_K_M/x.gguf",
    "orvlet/mlx-community--Llama-Guard-3-1B-chat-mlx-4bit",
  ]) {
    assert.equal(chatProfileFor(id).family, "llama", id);
  }
  assert.equal(chatProfileFor("museum-guide-7b").family, "unknown");
});

test("a caller's own sampling is kept for Muse", () => {
  const profile = chatProfileFor("mlx-community/Muse-Glimmer-30B-4bit");
  assert.deepEqual(samplingFor(profile, {}), { temperature: 1.0, topP: 0.95 });
  assert.deepEqual(samplingFor(profile, { temperature: 0, topP: 1 }), { temperature: 0, topP: 1 });
});
