// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/rapidMlxRamRecommendationSafety.v153-row532.test.ts
// Row 532: a model is not a comfortable-fit recommendation if its KV working set is unknown.
import assert from "node:assert/strict";
import test from "node:test";
import { estimateModelFit, type OrvletEngineSearchResult } from "@orvlet/shared";
import { recommendSearchResults, searchFitInput } from "../src/settings/model-library/modelLibraryShared.js";

const GIB = 1024 ** 3;
const license: OrvletEngineSearchResult["license"] = {
  category: "permissive",
  requiresAcceptance: false,
  summary: "Test license",
};

function result(overrides: Partial<OrvletEngineSearchResult>): OrvletEngineSearchResult {
  return {
    id: "test/model",
    author: "test",
    format: "mlx",
    downloads: 1,
    likes: 0,
    gated: "false",
    license,
    tags: [],
    ...overrides,
  };
}

test("search results without a KV estimate do not become RAM-fit recommendations", () => {
  const missingKv = result({
    id: "test/missing-kv-shape",
    weightBytes: 4 * GIB,
    parameterCount: null,
    contextTokens: 32_768,
  });
  const fitInput = searchFitInput(missingKv, 16 * GIB, 8_192);
  const estimate = estimateModelFit(fitInput);

  assert.equal(fitInput.kvCacheBytesPerToken, undefined);
  assert.equal(estimate.level, "unknown", "a Browse result must not claim a fit without its selected-context KV estimate");
  assert.match(estimate.explanation, /KV cache.*selected context is unknown/u);
  assert.deepEqual(
    recommendSearchResults([missingKv], 16 * GIB, 8_192),
    [],
    "the RAM-tier recommendation must not claim a fit without the model's KV working-set estimate",
  );
});

test("a model with a known selected-context KV estimate remains recommendable when it fits", () => {
  const knownShape = result({
    id: "test/known-kv-shape",
    weightBytes: 4 * GIB,
    parameterCount: 8_000_000_000,
    contextTokens: 32_768,
  });
  const estimate = estimateModelFit(searchFitInput(knownShape, 16 * GIB, 8_192));

  assert.equal(estimate.level, "fits");
  assert.equal(estimate.contextTokens, 8_192, "the KV estimate uses the context selected in Browse");
  assert.ok(estimate.kvCacheBytes !== undefined);
  assert.deepEqual(recommendSearchResults([knownShape], 16 * GIB, 8_192).map(({ id }) => id), [knownShape.id]);
});
