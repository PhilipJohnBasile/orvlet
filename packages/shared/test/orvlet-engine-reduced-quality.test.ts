// The engine's reduced-quality mark on a model listing entry
// (specs/orvlet-engine-flint-low-bit-experts-rows-2124-2220.md, "Library label").
// Run with: pnpm exec tsx --test packages/shared/test/orvlet-engine-reduced-quality.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineModelSchema } from "../src/orvlet-engine.js";

const entry = {
  id: "library/flint/flint-2bit",
  name: "flint-2bit",
  source: "library",
  format: "mlx",
  path: "/models/flint-2bit",
  sizeBytes: 12_000_000_000,
  quantization: "4-bit",
  kind: "chat",
  readiness: "Ready",
};

test("the model schema carries the reduced-quality mark and accepts entries without it", () => {
  assert.equal(orvletEngineModelSchema.parse({ ...entry, reducedQuality: true }).reducedQuality, true);
  assert.equal(orvletEngineModelSchema.parse({ ...entry, reducedQuality: false }).reducedQuality, false);
  assert.equal(orvletEngineModelSchema.parse({ ...entry, reducedQuality: null }).reducedQuality, null);
  assert.equal(orvletEngineModelSchema.parse(entry).reducedQuality, undefined);
  assert.equal(orvletEngineModelSchema.safeParse({ ...entry, reducedQuality: "yes" }).success, false);
});
