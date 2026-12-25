// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/qwen38HybridFitEstimate.test.ts
// specs/orvlet-engine-qwen38-27b-mlx-4bit.md, "Library fit estimate for hybrid linear-attention MLX models":
// a checkpoint that mixes full and linear attention reports the bytes per token of its growing layers, and
// the Library and Browse Details estimates use that figure instead of multiplying every layer.
import assert from "node:assert/strict";
import test from "node:test";
import { estimateModelFit, orvletEngineModelDetailsSchema, type OrvletEngineModel } from "@orvlet/shared";
import { detailsFitInput, libraryFitInput } from "../src/settings/model-library/modelLibraryShared.js";

const GIB = 1024 ** 3;
const TOTAL = 128 * GIB;
const TRAINED = 262_144;
// mlx-community/Qwen3.8-27B-4bit as the engine lists it: 64 layers of which 16 are full attention.
const qwen38: OrvletEngineModel = {
  id: "orvlet/mlx-community--Qwen3.8-27B-4bit",
  name: "mlx-community--Qwen3.8-27B-4bit",
  source: "orvlet",
  format: "mlx",
  path: "/m",
  sizeBytes: 16_081_489_363,
  kind: "chat",
  readiness: "ready",
  contextTokens: TRAINED,
  layers: 64,
  kvHeads: 4,
  headSize: 256,
  kvBytesPerToken: 16 * 4 * 256 * 2 * 2,
};

test("a hybrid checkpoint's Library estimate counts only its full-attention layers", () => {
  const estimate = estimateModelFit(libraryFitInput(qwen38, TOTAL, "full"));
  assert.equal(estimate.contextTokens, TRAINED);
  assert.equal(estimate.kvCacheBytes, 65_536 * TRAINED, "16 GiB of KV cache at the trained window");
  assert.equal(estimate.kvCacheBytes, 16 * GIB);
  // Without the figure the shape product counts all 64 layers: four times as much.
  const { kvBytesPerToken: _ignored, ...shapeOnly } = qwen38;
  const product = estimateModelFit(libraryFitInput(shapeOnly, TOTAL, "full"));
  assert.equal(product.kvCacheBytes, 4 * 16 * GIB);
  // An 8-bit cache halves the figure, as for every MLX model.
  const eight = estimateModelFit(libraryFitInput(qwen38, TOTAL, "full", 8));
  assert.equal(eight.kvCacheBytes, 8 * GIB);
});

test("Browse Details reads the same figure from the engine's shape", () => {
  const details = orvletEngineModelDetailsSchema.parse({
    source: "huggingface",
    id: "mlx-community/Qwen3.8-27B-4bit",
    revision: "10c35caafbb80f7dc6a7a432cdd11af10a6d4818",
    format: "mlx",
    gated: "false",
    license: { id: "apache-2.0", category: "permissive", requiresAcceptance: false, summary: "ok" },
    files: [],
    totalBytes: 16_081_489_363,
    variants: [],
    weightBytes: 16_054_262_240,
    contextTokens: TRAINED,
    quantization: "4-bit",
    shape: { layers: 64, kvHeads: 4, headSize: 256, kvBytesPerToken: 65_536 },
    capabilities: ["text", "vision"],
  });
  assert.equal(details.shape?.kvBytesPerToken, 65_536);
  const estimate = estimateModelFit(detailsFitInput(details, undefined, TOTAL, "full"));
  assert.equal(estimate.kvCacheBytes, 16 * GIB);
  // A plain shape (no figure) keeps the product.
  const plain = orvletEngineModelDetailsSchema.parse({ ...details, shape: { layers: 36, kvHeads: 8, headSize: 128 } });
  assert.equal(estimateModelFit(detailsFitInput(plain, undefined, TOTAL, 8192)).kvCacheBytes, 36 * 8 * 256 * 2 * 8192);
});
