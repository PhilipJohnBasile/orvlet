import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { orvletEngineStatusSchema, type OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { orvletEngineLoadOptionsSchema } from "@orvlet/shared/orvlet-engine-runtime";
import { EngineLoadOptions } from "../src/settings/local-models/EngineLoadOptions.js";
import { EnginePresetPrecisionFields } from "../src/settings/local-models/EnginePresetPrecisionFields.js";
import { engineLoadRequestWithBudget } from "../src/settings/local-models/engineMemoryBudget.js";
import { DEFAULT_ENGINE_LOAD_CHOICES, emptyPresetForm, formToPreset, presetToForm, loadedModelDetails } from "../src/settings/local-models/engineRuntimeShared.js";
import { EngineRuntimeTelemetry } from "../src/settings/model-library/EngineRuntimeTelemetry.js";
import { EngineApiRequestBuilderCard } from "../src/settings/engine-api/EngineApiRequestBuilderCard.js";
import { EngineFfiSnippets } from "../src/settings/engine-api/EngineFfiSnippets.js";

const mlx = { id: "fixture/mlx", name: "Fixture VLM", source: "orvlet", format: "mlx", kind: "chat",
  path: "/fixture/mlx", sizeBytes: 1024, readiness: "", capabilities: ["vision"] } satisfies OrvletEngineModel;
const gguf = { ...mlx, id: "fixture/gguf", format: "gguf" };

test("mixed libraries expose controls for both model formats and forward only the selected backend's options", () => {
  const choices = {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    powerLimitWatts: "70", moeCacheBytes: "134217728",
    kvKeyBits: 8, kvValueBits: 4,
    ggufBatchSize: "512", ggufMicroBatchSize: "128", maxImageTokens: "1024", kvPoolTokens: "4096",
    parallel: 2, textOnly: true, fusedDecode: true, expertShare: 50,
  } as const;
  const markup = renderToStaticMarkup(createElement(EngineLoadOptions, {
    choices, model: mlx, installedModels: [mlx, gguf], loadNote: null, onChange() {},
  }));
  for (const label of [
    "GPU power limit", "GGUF expert cache size", "KV key bits", "KV value mode", "KV value bits", "GGUF batch size",
    "GGUF micro-batch size", "image token cap", "paged KV hot tier", "GGUF KV pool", "Smelt expert share",
    "Fused one-token decode", "Text-only VLM load",
  ]) assert.ok(markup.includes(label), label);

  const ggufLoad = engineLoadRequestWithBudget(gguf, choices);
  assert.equal(ggufLoad.refusal, undefined);
  assert.equal(ggufLoad.options.moeCacheBytes, 134217728);
  assert.equal(ggufLoad.options.kvPoolTokens, 4096);
  assert.equal(ggufLoad.options.textOnly, undefined);
  assert.equal(ggufLoad.options.fusedDecode, undefined);
  const mlxLoad = engineLoadRequestWithBudget(mlx, { ...choices, parallel: 1 });
  assert.equal(mlxLoad.refusal, undefined);
  assert.equal(mlxLoad.options.moeCacheBytes, undefined);
  assert.equal(mlxLoad.options.ggufBatchSize, undefined);
  assert.equal(mlxLoad.options.textOnly, true);
  const paged = engineLoadRequestWithBudget(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, pagedKVCache: true, kvHotCacheMB: "128" });
  assert.equal(paged.refusal, undefined);
  assert.equal(paged.options.kvHotCacheMB, 128);
  assert.deepEqual(mlxLoad.options.fusedDecode, {});
  assert.equal(mlxLoad.options.expertShare, 50);

  assert.match(engineLoadRequestWithBudget(gguf, { ...choices, ggufMicroBatchSize: "1024" }).refusal ?? "", /must not exceed/);
  assert.match(engineLoadRequestWithBudget(gguf, { ...choices, moeCacheBytes: "no" }).refusal ?? "", /expert cache/);
  for (const options of [
    { kvKeyBits: 3 }, { kvValueBits: 3, kvValueMode: "affine" }, { kvValueBits: 16, kvValueMode: "turbo-quant" },
    { kvCacheMode: "turbo-quant-balanced", kvKeyBits: 8 }, { ggufBatchSize: 31 }, { maxImageTokens: 16_385 },
    { kvHotCacheMB: 63, pagedKVCache: true }, { kvPoolTokens: 513, parallel: 2 },
    { expertShare: 75 }, { fusedDecode: { projectionRows: 9 } },
  ]) assert.equal(orvletEngineLoadOptionsSchema.safeParse(options).success, false);
});

test("the precision editor and preset conversion round-trip native KV and batch choices", () => {
  const converted = formToPreset({
    ...emptyPresetForm(), model: mlx.id, kvKeyBits: 8, kvValueBits: 3, kvValueMode: "turbo-quant",
    ggufBatchSize: "512", ggufMicroBatchSize: "128", maxImageTokens: "768",
  });
  assert.ok("preset" in converted);
  assert.equal(converted.preset.kvValueMode, "turbo-quant");
  assert.equal(converted.preset.ggufBatchSize, 512);
  const form = presetToForm(converted.preset);
  assert.equal(form.maxImageTokens, "768");
  assert.deepEqual(formToPreset(form), converted);
  const markup = renderToStaticMarkup(createElement(EnginePresetPrecisionFields, { form, setForm() {} }));
  assert.match(markup, /KV key bits/);
  assert.match(markup, /KV value mode/);
  assert.match(markup, /KV value bits/);
});

test("parsed native status supplies W4A8, batching, fused provenance and observed per-layer precision", () => {
  const status = orvletEngineStatusSchema.parse({
    state: "ready", requestsServed: 1, requestsWaiting: 0, promptReuse: true,
    retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
    memory: { budgetBytes: 1024, availableBytes: 512, reservedBytes: 512, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, physicalBytes: 2048 },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    batching: { slots: 2, running: 1, waiting: 0, peak: 2, steps: 4, sharedSteps: 2, sharedPromptTokens: 16, sharesPrefixes: true },
    model: {
      id: mlx.id, name: mlx.name, format: mlx.format, contextTokens: 4096, weightsBytes: 1024, loadedAt: 0, loadSeconds: 1, supportsTools: true,
      kvKeyBits: 8, kvValueBits: 4, kvValueMode: "turbo-quant",
      observedKVPrecision: { scope: "completed_serial_mlx_full_attention", outputTokens: 2, layers: [{ index: 0, keyDType: "float16", valueDType: "bfloat16", offset: 8 }] },
      fusedDecode: { tuning: {}, kernels: [{ name: "fixture_kernel", sha256: "a".repeat(64), bytes: 100 }], fusedForwards: 7, baseForwards: 1 },
      w4a8Prefill: { optedIn: true, eligibleChip: true, active: false, gatePassed: false, wrappedLayers: 0,
        probedShapes: 2, maxLogitDiff: 0.5, top1Match: false, fallbackReason: "Probe failed" },
    },
  });
  assert.deepEqual(loadedModelDetails(status.model!), ["Q8 K + TQ4 V"]);
  assert.equal(loadedModelDetails({ ...status.model!, format: "gguf", kvValueMode: "affine", flashAttention: "off" })[0], "Q8 K + Q16 V");
  const markup = renderToStaticMarkup(createElement(EngineRuntimeTelemetry, { status }));
  for (const label of ["Q8 K + TQ4 V", "W4A8 fallback", "Probe failed", "Continuous batching", "7 fused forwards", "fixture_kernel", "bfloat16"])
    assert.ok(markup.includes(label), label);
});

test("API example and SDK surfaces mount their defaults", () => {
  const builder = renderToStaticMarkup(createElement(EngineApiRequestBuilderCard, {
    models: [mlx.id], onRun: async () => ({ totalMs: 10, responseText: "fixture" }),
  }));
  assert.match(builder, /Request builder preset/);
  assert.match(builder, /POST \/v1\/chat\/completions/);
  const sdk = renderToStaticMarkup(createElement(EngineFfiSnippets, { copy: async () => {} }));
  assert.match(sdk, /C FFI/);
  assert.match(sdk, /import OrvletInferenceFFI/);
});
