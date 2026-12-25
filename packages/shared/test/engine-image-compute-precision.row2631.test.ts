// Run with: pnpm exec tsx --test packages/shared/test/engine-image-compute-precision.row2631.test.ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { engineImageComputePrecisionUsedSchema, engineImageGenerateRequestSchema } from "../src/engine-images.js";

const base = { requestId: "7f3c9a0e-4b6d-4c1e-9a55-0d6f2f8b1c11", prompt: "a fox" };

describe("float16 attention and feed-forward request (row 2631)", () => {
  it("is off unless asked and validates the pair", () => {
    assert.ok(engineImageGenerateRequestSchema.safeParse(base).success);
    assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, computePrecision: "float16_attention_ffn", comparePrecision: true }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, computePrecision: "float8" }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, comparePrecision: true }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, computePrecision: "default", comparePrecision: true }).success);
  });

  it("reads the engine's run metadata with speed and pixel difference", () => {
    const used = {
      mode: "float16_attention_ffn",
      base_dtype: "bfloat16",
      compute_dtype: "float16",
      layers: 100,
      layers_changed: 100,
      changes_numerics: true,
      seconds: 1.4,
      reference: { seconds: 1.4, speedup: 1, psnr_db: 40.8, max_abs: 73, mean_abs: 1.16, identical: false },
    };
    assert.deepEqual(engineImageComputePrecisionUsedSchema.parse(used), used);
    assert.ok(!engineImageComputePrecisionUsedSchema.safeParse({ ...used, extra: 1 }).success);
    assert.ok(engineImageComputePrecisionUsedSchema.safeParse({ ...used, reference: { ...used.reference, psnr_db: null, identical: true, max_abs: 0 } }).success);
  });
});
