// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/orvletEngineWeightQuantizationRow1207.test.tsx
// Weight quantization at load (specs/orvlet-engine-in-situ-quantization-row-1207.md): the Load options
// control, the request it sends, its labeled estimate, the loaded precision line and presets.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { estimateModelFit } from "@orvlet/shared";
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { hostOrvletEngineRequestSchema, orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineLoadOptionsSchema,
  orvletEnginePresetProblems,
  orvletEnginePresetSchema,
} from "@orvlet/shared/orvlet-engine-runtime";
import { EngineLoadOptions } from "../src/settings/local-models/EngineLoadOptions.js";
import { libraryFitInput } from "../src/settings/model-library/modelLibraryShared.js";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  ENGINE_WEIGHT_CHOICES,
  describePreset,
  draftCandidates,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
  loadOptionsFitInput,
  loadedModelDetails,
  presetToForm,
  weightQuantizationEligible,
} from "../src/settings/local-models/engineRuntimeShared.js";

const fullPrecision = {
  id: "mlx-community--SmolLM-135M-Instruct-fp16",
  format: "mlx",
  kind: "chat",
  sizeBytes: 16 * 1024 ** 3,
  contextTokens: 8192,
  kvBytesPerToken: 1024,
} as unknown as OrvletEngineModel;
const quantized = { ...fullPrecision, id: "mlx/q4", quantization: "4-bit" } as OrvletEngineModel;
const vision = { ...fullPrecision, id: "mlx/vlm", capabilities: ["vision"] } as OrvletEngineModel;
const gguf = { ...fullPrecision, id: "gguf/model", format: "gguf" } as OrvletEngineModel;

test("the request schemas accept only 16, 8 and 4 weight bits", () => {
  for (const weightBits of [16, 8, 4]) {
    assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits }).success, true);
    assert.equal(
      hostOrvletEngineRequestSchema.safeParse({
        type: "orvlet-engine-request", requestId: "6f1d8e0a-2b3c-4d5e-8f90-123456789abc", operation: "load",
        model: "m", weightBits,
      }).success,
      true,
    );
  }
  for (const weightBits of [2, 3, 6, 32, "4"]) {
    assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits }).success, false, String(weightBits));
  }
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 4, draftModel: "mlx/small" }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 4, mtpDepth: 2 }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 4, kvBits: 8 }).success, true, "independent of the KV cache");
});

test("Load sends weightBits only for a full-precision MLX text model without a draft or MTP", () => {
  assert.equal(weightQuantizationEligible(fullPrecision), true);
  assert.equal(weightQuantizationEligible(quantized), false);
  assert.equal(weightQuantizationEligible(vision), true);
  assert.equal(weightQuantizationEligible(gguf), false);

  const q4 = engineLoadRequest(fullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4, kvBits: 8 });
  assert.deepEqual(q4.options, { kvBits: 8, weightBits: 4 });
  assert.equal(q4.note, undefined);
  assert.equal(engineLoadRequest(fullPrecision, DEFAULT_ENGINE_LOAD_CHOICES).options.weightBits, undefined);

  const already = engineLoadRequest(quantized, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 8 });
  assert.equal(already.options.weightBits, undefined);
  assert.match(already.note ?? "", /already quantized/u);
  const textOnly = engineLoadRequest(vision, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 8 });
  assert.equal(textOnly.options.weightBits, 8);
  assert.match(textOnly.note ?? "", /loads text-only; images and audio are refused/u);
  const ggufLoad = engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 });
  assert.equal("weightBits" in ggufLoad.options, false);
  assert.match(ggufLoad.note ?? "", /GGUF models load at their stored precision/u);
  const withMTP = engineLoadRequest(fullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4, mtpDepth: 2 });
  assert.equal(withMTP.options.weightBits, undefined);
  assert.match(withMTP.note ?? "", /cannot run with a draft model or native MTP/u);
});

test("the estimate before Load is labeled and uses the quantized weight size", () => {
  const total = 64 * 1024 ** 3;
  const sixteen = loadOptionsFitInput(fullPrecision, total, DEFAULT_ENGINE_LOAD_CHOICES);
  const four = loadOptionsFitInput(fullPrecision, total, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 });
  assert.equal(sixteen.weightsNote, undefined);
  assert.equal(four.weightsBytes, Math.round((16 * 1024 ** 3 * 4.5) / 16));
  assert.ok(estimateModelFit(four).requiredBytes! < estimateModelFit(sixteen).requiredBytes!);
  assert.match(estimateModelFit(four).explanation, /Weights about 4\.5 GB \(estimate for 4-bit weights quantized at load; loading reads one layer at a time\)/u);
  // A quantized model keeps its size whatever the choice.
  const kept = loadOptionsFitInput(quantized, total, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 });
  assert.equal(kept.weightsBytes, quantized.sizeBytes);
});

test("the Load options card shows the Weights control next to an independent KV cache control", () => {
  const html = renderToStaticMarkup(createElement(EngineLoadOptions, {
    choices: { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 8 }, model: fullPrecision, installedModels: [fullPrecision], loadNote: null, onChange: () => {},
  }));
  assert.match(html, /Weights \(full-precision MLX\)/u);
  assert.match(html, /aria-label="Weights"/u);
  assert.match(html, /aria-label="Key\/value cache"/u);
  // The closed select renders no option text; the choices it offers:
  assert.deepEqual(ENGINE_WEIGHT_CHOICES.map((choice) => choice.value), ["16", "8", "4"]);
  assert.deepEqual(ENGINE_WEIGHT_CHOICES.map((choice) => choice.label),
    ["Model's own precision", "8-bit (quantize at load)", "4-bit (quantize at load)"]);
});

test("status shows the actual loaded weight precision, and presets keep the choice", () => {
  const loadedModelSchema = orvletEngineStatusSchema.shape.model.unwrap().unwrap();
  const loaded = loadedModelSchema.parse({
    id: fullPrecision.id, name: "SmolLM", format: "mlx", contextTokens: 2048, weightsBytes: 76_000_000,
    loadedAt: 1, loadSeconds: 0.4, supportsTools: false,
    isq: { bits: 4, groupSize: 64, quantizedLayers: 211, sourceBytes: 269_000_000, residentBytes: 76_000_000,
      unquantizedBytes: 1_000_000, seconds: 0.3 },
  }) as NonNullable<OrvletEngineStatus["model"]>;
  assert.equal(loaded.isq?.residentBytes, 76_000_000);
  assert.ok(loadedModelDetails(loaded).includes("4-bit weights (quantized at load)"));
  assert.equal(loadedModelSchema.safeParse({ ...loaded, isq: { ...loaded.isq, bits: 6 } }).success, false);

  const named = formToPreset({ ...emptyPresetForm(fullPrecision.id), alias: "small", weightBits: "4" });
  assert.ok("preset" in named);
  if (!("preset" in named)) return;
  assert.equal(named.preset.weightBits, 4);
  assert.equal(orvletEnginePresetSchema.safeParse(named.preset).success, true);
  assert.equal(presetToForm(named.preset).weightBits, "4");
  assert.match(describePreset(named.preset), /4-bit weights \(quantized at load\)/u);
  const unchanged = formToPreset({ ...emptyPresetForm(fullPrecision.id), alias: "full" });
  assert.ok("preset" in unchanged && unchanged.preset.weightBits === undefined);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", weightBits: 6 }).success, false);
  assert.deepEqual(orvletEnginePresetProblems([{ model: "m", weightBits: 4, mtpDepth: 2 }]).filter((p) => /weight/u.test(p)).length, 1);
});

// The engine catalog lists a full-precision MLX folder as format "safetensors" with no quantization
// (ModelDiscovery.folderEntry); only a quantized folder is "mlx". This is the real catalog shape the
// Electron run showed, so every MLX-only path must accept it.
const catalogFullPrecision = {
  id: "mlx-community--SmolLM-135M-Instruct-fp16",
  name: "SmolLM-135M-Instruct-fp16",
  source: "orvlet",
  format: "safetensors",
  path: "/models/mlx-community--SmolLM-135M-Instruct-fp16",
  kind: "chat",
  readiness: "ready",
  sizeBytes: 269_060_153,
  contextTokens: 2048,
  kvBytesPerToken: 1024,
} as unknown as OrvletEngineModel;

test("a full-precision MLX folder in the real catalog shape (format safetensors) loads on the MLX path", () => {
  assert.equal(weightQuantizationEligible(catalogFullPrecision), true);
  const q4 = engineLoadRequest(catalogFullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 });
  assert.deepEqual(q4.options, { weightBits: 4 });
  assert.equal(q4.note, undefined, "no GGUF note for an MLX model");
  // The other MLX-only options take the MLX branch too: a quantized KV cache and decode batching.
  const kv8 = engineLoadRequest(catalogFullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, kvBits: 8 });
  assert.deepEqual(kv8.options, { kvBits: 8 });
  assert.equal(kv8.note, undefined);
  const batched = engineLoadRequest(catalogFullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, parallel: 2 });
  assert.equal(batched.options.parallel, 2);
  assert.equal(batched.note, undefined);
  // The labeled estimate uses the quantized size and the chosen KV precision.
  const four = loadOptionsFitInput(catalogFullPrecision, 64 * 1024 ** 3, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 });
  assert.equal(four.weightsBytes, Math.round((269_060_153 * 4.5) / 16));
  assert.match(estimateModelFit(four).explanation, /estimate for 4-bit weights quantized at load/u);
  const sixteenKv = libraryFitInput(catalogFullPrecision, 64 * 1024 ** 3, "serving", 16);
  const eightKv = libraryFitInput(catalogFullPrecision, 64 * 1024 ** 3, "serving", 8);
  assert.ok((eightKv.kvCacheBytesPerToken ?? 0) < (sixteenKv.kvCacheBytesPerToken ?? 0));
  // A quantized MLX folder (format mlx) can draft for it, and a GGUF model cannot.
  const draft = { ...catalogFullPrecision, id: "mlx/q4-small", format: "mlx", quantization: "4-bit", sizeBytes: 1 } as OrvletEngineModel;
  assert.deepEqual(draftCandidates([catalogFullPrecision, draft, { ...gguf, sizeBytes: 1 }], catalogFullPrecision).map((m) => m.id), ["mlx/q4-small"]);
  // GGUF keeps its own branch and note.
  assert.match(engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4 }).note ?? "", /GGUF models load at their stored precision/u);
});

test("the paged KV cache (row 1121) and load-time weight quantization are refused together, as the engine does", () => {
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 4, pagedKVCache: true }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 8, pagedKVCache: true }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ weightBits: 16, pagedKVCache: true }).success, true);
  // On the Local Models page the weight choice wins, the paged cache is left out and the card says so.
  const both = engineLoadRequest(catalogFullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, weightBits: 4, pagedKVCache: true });
  assert.deepEqual(both.options, { weightBits: 4 });
  assert.match(both.note ?? "", /paged KV cache cannot be combined with load-time weight quantization/u);
  // Without a weight choice the paged cache is still sent.
  const paged = engineLoadRequest(catalogFullPrecision, { ...DEFAULT_ENGINE_LOAD_CHOICES, pagedKVCache: true });
  assert.deepEqual(paged.options, { pagedKVCache: true });
});
