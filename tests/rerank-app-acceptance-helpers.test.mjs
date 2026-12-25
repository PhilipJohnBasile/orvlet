import assert from "node:assert/strict";
import { test } from "node:test";
import { frozenRerankReference, originalRerankScores, validateRerankArtifactNames } from "./fixtures/rerank-acceptance-helpers.mjs";

const row = { rank: 749, repository: "cross-encoder/ms-marco-TinyBERT-L2-v2", revision: "81d1926f67cb8eee2c2be17ca9f793c7c3bd20cc" };
function reference() {
  return { ...row, activation: "identity", scoring: "bert-cross-encoder-logit", tolerance: 0.001,
    artifactHashes: Object.fromEntries(["config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"].map((name) => [name, "a".repeat(64)])), cases: [{ query: "What do bees make?", documents: ["Fish swim.", "Bees make honey.", "Bees make honey."], logits: [-5, 7, 7], scores: [-5, 7, 7] }] };
}

test("a changed original revision, rank, artifact or tolerance cannot qualify an app run", () => {
  for (const patch of [{ revision: "b".repeat(40) }, { rank: 64 }, { tolerance: 0.01 }, { artifactHashes: { "../model": "a".repeat(64) } }])
    assert.throws(() => frozenRerankReference({ ...reference(), ...patch }, [row]));
  assert.throws(() => frozenRerankReference(reference(), [{ ...row, artifactHashes: { "model.safetensors": "b".repeat(64) } }]));
});

test("original activation is preserved for negative, extreme and tied scores", () => {
  const input = { documents: ["a", "b", "c", "d"], logits: [-1000, 0, 1000, 0] };
  assert.deepEqual(originalRerankScores(input, "identity"), [-1000, 0, 1000, 0]);
  assert.deepEqual(originalRerankScores(input, "sigmoid"), [0, 0.5, 1, 0.5]);
  assert.throws(() => originalRerankScores({ ...input, scores: [0, 0, 1, 0] }, "sigmoid"));
  assert.throws(() => originalRerankScores(input, "softmax"));
});

test("a new checkpoint cannot inherit rank-two activation or omit artifact identity", () => {
  const input = reference(); delete input.activation;
  assert.throws(() => frozenRerankReference(input, [row]));
  const hashes = reference(); delete hashes.artifactHashes;
  assert.throws(() => frozenRerankReference(hashes, [row]));
});

test("API-only negative and maximum-batch cases are counted separately", () => {
  const input = reference();
  input.cases.push({ expectedNativeStatus: 400 }, { appCase: false });
  const result = frozenRerankReference(input, [row]);
  assert.equal(result.cases.length, 1); assert.equal(result.omittedCases, 2);
  assert.deepEqual(originalRerankScores(result.cases[0], result.activation), [-5, 7, 7]);
});

test("all required and present optional inference artifacts must be bound", () => {
  const input = reference();
  assert.throws(() => frozenRerankReference({ ...input, artifactHashes: { "model.safetensors": "a".repeat(64) } }, [row]));
  assert.throws(() => validateRerankArtifactNames(input.artifactHashes, ["vocab.txt"]));
  validateRerankArtifactNames({ ...input.artifactHashes, "vocab.txt": "b".repeat(64) }, ["vocab.txt"]);
});
