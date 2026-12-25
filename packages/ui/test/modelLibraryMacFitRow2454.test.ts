// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelLibraryMacFitRow2454.test.ts
// Row 2454: the downloader opens on quantized models that load here, each result says which setting
// unlocks it, and a checkpoint with its own MTP head drafts with it by default.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineSearchResult } from "@orvlet/shared";
import { filterSearchResults, isQuantizedSearchResult } from "../src/settings/model-library/modelLibraryShared.js";
import { unlockSetting } from "../src/settings/model-library/modelUnlockRow2454.js";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  effectiveMtpDepth,
  type EngineLoadChoices,
} from "../src/settings/local-models/engineRuntimeShared.js";

const GIB = 1024 ** 3;
const memory = 16 * GIB;
const license: OrvletEngineSearchResult["license"] = {
  category: "permissive",
  requiresAcceptance: false,
  summary: "Test license",
};

function result(overrides: Partial<OrvletEngineSearchResult>): OrvletEngineSearchResult {
  return {
    source: "huggingface",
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

test("row 2454: a quantized result is below 16 bits per weight", () => {
  assert.equal(isQuantizedSearchResult(result({ format: "mlx", quantization: "4-bit" })), true);
  assert.equal(isQuantizedSearchResult(result({ format: "mlx", quantization: "8bit" })), true);
  assert.equal(isQuantizedSearchResult(result({ format: "mlx", quantization: null })), false);
  assert.equal(isQuantizedSearchResult(result({ format: "safetensors", quantization: null })), false);
  assert.equal(isQuantizedSearchResult(result({ format: "gguf", quantization: "Q4_K_M" })), true);
  // An untagged GGUF is estimated at Q4_K_M like the rest of Browse, so it counts as quantized.
  assert.equal(isQuantizedSearchResult(result({ format: "gguf", quantization: null })), true);
  assert.equal(isQuantizedSearchResult(result({ format: "gguf", quantization: "F16" })), false);
  assert.equal(isQuantizedSearchResult(result({ format: "gguf", quantization: "BF16" })), false);
});

test("row 2454: the quantized filter drops full-precision results", () => {
  const quantized = result({ id: "qwen/8b-4bit", quantization: "4-bit", weightBytes: 4 * GIB, parameterCount: 8_000_000_000 });
  const full = result({ id: "qwen/8b", quantization: null, weightBytes: 16 * GIB, parameterCount: 8_000_000_000 });
  const kept = filterSearchResults([quantized, full], { size: "any", fitsOnly: false, quantizedOnly: true }, memory);
  assert.deepEqual(kept.map((entry) => entry.id), ["qwen/8b-4bit"]);
  // Without the filter both stay, so the toggle still shows every result.
  assert.equal(filterSearchResults([quantized, full], { size: "any", fitsOnly: false }, memory).length, 2);
});

test("row 2454: the default downloader filters keep recommendations to quantized fits, bigger tiers first", () => {
  const small = result({ id: "small/model", quantization: "4-bit", weightBytes: 1 * GIB, parameterCount: 2_000_000_000, downloads: 9_000 });
  const bigger = result({ id: "bigger/model", quantization: "4-bit", weightBytes: 5 * GIB, parameterCount: 8_000_000_000, downloads: 10 });
  const fullPrecision = result({ id: "full/model", quantization: null, weightBytes: 3 * GIB, parameterCount: 8_000_000_000 });
  const tooBig = result({ id: "huge/model", quantization: "4-bit", weightBytes: 40 * GIB, parameterCount: 70_000_000_000 });
  const visible = filterSearchResults(
    [small, bigger, fullPrecision, tooBig],
    { size: "any", fitsOnly: true, recommended: true, quantizedOnly: true, context: 4_096 },
    memory,
  );
  assert.deepEqual(visible.map((entry) => entry.id), ["bigger/model", "small/model"]);
});

test("row 2454: a result that does not fit names the setting that unlocks it", () => {
  // 8 GB of weights on a 16 GB Mac: fits at 4K, not at the default 32K context.
  const large = result({ id: "medium/model", quantization: "4-bit", weightBytes: 8 * GIB, parameterCount: 14_000_000_000 });
  const unlock = unlockSetting(large, memory, 32_768);
  assert.ok(unlock, "a lower context unlocks an 8 GB model on a 16 GB Mac");
  assert.equal(typeof unlock.context, "number");
  assert.match(unlock.label, /Estimate at/u);
  // Nothing helps a model far beyond this Mac's memory; it says nothing rather than guessing.
  const impossible = result({ id: "huge/model", quantization: "4-bit", weightBytes: 400 * GIB, parameterCount: 700_000_000_000 });
  assert.equal(unlockSetting(impossible, memory, 32_768), undefined);
  // A model that already fits needs no change.
  const small = result({ id: "small/model", quantization: "4-bit", weightBytes: 1 * GIB, parameterCount: 2_000_000_000 });
  assert.equal(unlockSetting(small, memory, 32_768), undefined);
});

test("row 2454: a smaller quantization can unlock a model when no context is low enough", () => {
  // 30B at 4-bit is about 17 GB of weights on a 16 GB Mac: no context is low enough, so a smaller
  // quantization is named instead.
  const large = result({ id: "large/model", quantization: "4-bit", weightBytes: 17 * GIB, parameterCount: 20_000_000_000 });
  const unlock = unlockSetting(large, memory, 4_096);
  assert.equal(unlock?.context, undefined);
  assert.equal(unlock?.bits, 3);
  assert.match(unlock?.label ?? "", /3-bit/u);
});

function choices(overrides: Partial<EngineLoadChoices> = {}): EngineLoadChoices {
  return { ...DEFAULT_ENGINE_LOAD_CHOICES, ...overrides };
}

test("row 2454: a model with its own MTP head drafts with it by default", () => {
  assert.equal(effectiveMtpDepth({ mtp: true }, choices()), 1);
  assert.equal(effectiveMtpDepth({ mtp: false }, choices()), undefined);
  assert.equal(effectiveMtpDepth({ mtp: null }, choices()), undefined);
  // An explicit choice wins, including Off.
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ mtpDepth: 3, mtpExplicit: true })), 3);
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ mtpDepth: undefined, mtpExplicit: true })), undefined);
  // Choices that cannot run with native MTP leave it out instead of failing the load.
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ draftModel: "other/model" })), undefined);
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ selfSpeculation: "ngram" })), undefined);
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ kvCacheMode: "turboquant-balanced" })), undefined);
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ pagedKVCache: true })), undefined);
  assert.equal(effectiveMtpDepth({ mtp: true }, choices({ weightBits: 4 })), undefined);
});
