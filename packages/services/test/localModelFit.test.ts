// "Fits this Mac" estimate (specs/provider-neutral-models.md, "Local models page").
import assert from "node:assert/strict";
import test from "node:test";
import { estimateModelFit, kvCacheBytesPerToken } from "@orvlet/shared";

const GIB = 1024 ** 3;

test("no reported size means unknown, never a number", () => {
  const fit = estimateModelFit({ totalMemoryBytes: 32 * GIB });
  assert.equal(fit.level, "unknown");
  assert.equal(fit.requiredBytes, undefined);
  assert.match(fit.explanation, /does not report/);
});

test("thresholds are 60% and 80% of physical memory", () => {
  assert.equal(estimateModelFit({ weightsBytes: 19 * GIB, totalMemoryBytes: 32 * GIB }).level, "fits");
  assert.equal(estimateModelFit({ weightsBytes: 25 * GIB, totalMemoryBytes: 32 * GIB }).level, "tight");
  assert.equal(estimateModelFit({ weightsBytes: 27 * GIB, totalMemoryBytes: 32 * GIB }).level, "too-large");
});

test("the KV cache for the serving context is added when the shape is known", () => {
  const perToken = kvCacheBytesPerToken({ layers: 64, kvHeads: 8, keyLength: 128, valueLength: 128 });
  assert.equal(perToken, 64 * 8 * 256 * 2);
  const fit = estimateModelFit({
    weightsBytes: 16 * GIB,
    kvCacheBytesPerToken: perToken,
    contextTokens: 131_072,
    totalMemoryBytes: 64 * GIB,
  });
  assert.equal(fit.kvCacheBytes, perToken! * 131_072);
  assert.equal(fit.requiredBytes, 16 * GIB + perToken! * 131_072);
  assert.equal(fit.level, "tight");
  assert.match(fit.explanation, /KV cache for a 128K context/);
});

test("a loaded model's measured memory is used as is", () => {
  const fit = estimateModelFit({ loadedBytes: 10 * GIB, weightsBytes: 99 * GIB, totalMemoryBytes: 32 * GIB });
  assert.equal(fit.requiredBytes, 10 * GIB);
  assert.equal(fit.level, "fits");
  assert.match(fit.explanation, /while loaded/);
});

test("an incomplete shape gives no KV estimate", () => {
  assert.equal(kvCacheBytesPerToken({ layers: 32, kvHeads: 8 }), undefined);
});
