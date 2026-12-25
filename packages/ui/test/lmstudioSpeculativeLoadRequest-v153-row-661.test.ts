import assert from "node:assert/strict";
import test from "node:test";
import { buildLmStudioSpeculativeLoadIntent } from "../src/settings/local-models/lmStudioSpeculativeLoadRequest.js";

const base = {
  baseUrl: "http://127.0.0.1:1234/v1",
  model: "qwen/main",
  mode: "mtp" as const,
  draftModel: "",
  modelOptions: ["qwen/draft"],
  maxTokens: "4",
  minTokens: "2",
  minContinueProbability: "0.25",
};

test("the settings form maps MTP values to the typed request", () => {
  assert.deepEqual(buildLmStudioSpeculativeLoadIntent(base), {
    ok: true,
    request: {
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "qwen/main",
      speculative: { mode: "mtp", maxTokens: 4, minTokens: 2, minContinueProbability: 0.25 },
    },
  });
});

test("Draft Simple only accepts an already-listed draft model", () => {
  assert.deepEqual(
    buildLmStudioSpeculativeLoadIntent({ ...base, mode: "simple", draftModel: "qwen/draft" }),
    {
      ok: true,
      request: {
        baseUrl: "http://127.0.0.1:1234/v1",
        model: "qwen/main",
        speculative: { mode: "simple", draftModel: "qwen/draft", maxTokens: 4, minTokens: 2, minContinueProbability: 0.25 },
      },
    },
  );
  const invalid = buildLmStudioSpeculativeLoadIntent({ ...base, mode: "simple", draftModel: "not-present" });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.error, /already listed/);
  const sameModel = buildLmStudioSpeculativeLoadIntent({ ...base, mode: "simple", draftModel: "qwen/main", modelOptions: ["qwen/main"] });
  assert.equal(sameModel.ok, false);
  if (!sameModel.ok) assert.match(sameModel.error, /different model/);
});

test("form validation rejects missing mode, malformed numbers, and minimum greater than maximum", () => {
  assert.equal(buildLmStudioSpeculativeLoadIntent({ ...base, mode: "choose" }).ok, false);
  const badMax = buildLmStudioSpeculativeLoadIntent({ ...base, maxTokens: "1.5" });
  assert.equal(badMax.ok, false);
  const badProbability = buildLmStudioSpeculativeLoadIntent({ ...base, minContinueProbability: "1.01" });
  assert.equal(badProbability.ok, false);
  const invertedRange = buildLmStudioSpeculativeLoadIntent({ ...base, maxTokens: "2", minTokens: "3" });
  assert.equal(invertedRange.ok, false);
});
