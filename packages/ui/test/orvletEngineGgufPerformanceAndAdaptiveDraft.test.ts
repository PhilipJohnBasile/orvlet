// GGUF performance controls and adaptive draft length in Load options and presets
// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineLoadOptionsSchema,
  orvletEnginePresetSchema,
  orvletEngineBenchmarkReceiptSchema,
} from "@orvlet/shared/orvlet-engine-runtime";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  describePreset,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
  loadedModelDetails,
  presetToForm,
  wholeNumberChoice,
} from "../src/settings/local-models/engineRuntimeShared.js";

const gguf = { id: "gguf/example", format: "gguf", contextTokens: 8192 } as unknown as OrvletEngineModel;
const mlx = { id: "mlx/example", format: "mlx", contextTokens: 8192 } as unknown as OrvletEngineModel;

test("GGUF loads send GPU layers, threads, mmap and mlock; defaults send nothing", () => {
  assert.deepEqual(engineLoadRequest(gguf, DEFAULT_ENGINE_LOAD_CHOICES).options, {});
  const result = engineLoadRequest(gguf, {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    gpuLayers: "12",
    cpuThreads: "4",
    mmap: "off",
    mlock: true,
  });
  assert.deepEqual(result.options, { gpuLayers: 12, cpuThreads: 4, mmap: "off", mlock: true });
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(result.options).success, true);
  // Empty or invalid text keeps the default rather than sending a bad value.
  const blank = engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, gpuLayers: "", cpuThreads: "x" });
  assert.deepEqual(blank.options, {});
  assert.equal(wholeNumberChoice("0", 0, 1024), 0);
  assert.equal(wholeNumberChoice("2000", 0, 1024), undefined);
  assert.equal(wholeNumberChoice("-1", 0, 1024), undefined);
});

test("MLX loads leave the GGUF controls out and say so", () => {
  const result = engineLoadRequest(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, gpuLayers: "8" });
  assert.deepEqual(result.options, {});
  assert.match(result.note ?? "", /GGUF models/u);
});

test("an MLX draft carries the adaptive cut-off only with a draft model", () => {
  const withDraft = engineLoadRequest(mlx, {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    draftModel: "mlx/small",
    draftCutoff: "0.5",
  });
  assert.equal(withDraft.options.draftMinContinueProbability, 0.5);
  assert.equal(withDraft.options.draftModel, "mlx/small");
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(withDraft.options).success, true);
  const without = engineLoadRequest(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, draftCutoff: "0.5" });
  assert.equal(without.options.draftMinContinueProbability, undefined);
  const off = engineLoadRequest(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: "mlx/small", draftCutoff: "off" });
  assert.equal(off.options.draftMinContinueProbability, undefined);
});

test("schemas bound the settings and check the draft cut-off against the draft", () => {
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ gpuLayers: 1025 }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ cpuThreads: 0 }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mmap: "maybe" }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ draftMinContinueProbability: 0.5 }).success, false);
  assert.equal(
    orvletEngineLoadOptionsSchema.safeParse({ draftModel: "d", draftMinContinueProbability: 1 }).success,
    false,
  );
  assert.equal(
    orvletEngineLoadOptionsSchema.safeParse({ draftModel: "d", draftTokens: 2, draftMinTokens: 3 }).success,
    false,
  );
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", moeCacheBytes: 64 * 1024 * 1024 }).success, true);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", moeCacheBytes: 1_099_511_627_776 }).success, true);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", moeCacheBytes: 64 * 1024 * 1024 - 1 }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", moeCacheBytes: 1_099_511_627_777 }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", moeCacheBytes: 1.5 }).success, false);
  assert.equal(
    orvletEnginePresetSchema.safeParse({ model: "m", draftModel: "d", draftMinContinueProbability: 0.4, draftMinTokens: 0 })
      .success,
    true,
  );
});

test("the presets editor round-trips the new settings", () => {
  const form = {
    ...emptyPresetForm(gguf.id),
    gpuLayers: "20",
    cpuThreads: "6",
    moeCacheBytes: "6442450944",
    mmap: "on" as const,
    mlock: true,
    draftModel: "mlx/small",
    draftMinContinueProbability: "0.6",
    draftMinTokens: "2",
  };
  const saved = formToPreset(form);
  assert.ok("preset" in saved, JSON.stringify(saved));
  if (!("preset" in saved)) return;
  assert.equal(saved.preset.gpuLayers, 20);
  assert.equal(saved.preset.cpuThreads, 6);
  assert.equal(saved.preset.moeCacheBytes, 6_442_450_944);
  assert.equal(saved.preset.mmap, "on");
  assert.equal(saved.preset.mlock, true);
  assert.equal(saved.preset.draftMinContinueProbability, 0.6);
  assert.equal(saved.preset.draftMinTokens, 2);
  const back = presetToForm(saved.preset);
  assert.equal(back.gpuLayers, "20");
  assert.equal(back.moeCacheBytes, "6442450944");
  assert.equal(back.mmap, "on");
  assert.equal(back.draftMinContinueProbability, "0.6");
  assert.match(describePreset(saved.preset), /20 GPU layers · 6 CPU threads · 6144 MiB expert cache/u);
  const bad = formToPreset({ ...form, gpuLayers: "2000" });
  assert.ok("error" in bad);
});

test("status and receipts carry the reported settings", () => {
  const model = {
    id: "gguf/example",
    format: "gguf",
    gpuLayers: 8,
    offloadedLayers: 8,
    layerCount: 16,
    cpuThreads: 6,
    mmap: "off",
    mlock: true,
    draftModel: "mlx/small",
    draftMinContinueProbability: 0.5,
    draftMeanTokens: 2.25,
  } as unknown as NonNullable<OrvletEngineStatus["model"]>;
  const details = loadedModelDetails(model);
  assert.ok(details.includes("8 of 16 layers on GPU"), details.join(" | "));
  assert.ok(details.includes("6 CPU threads"));
  assert.ok(details.includes("memory mapping off"));
  assert.ok(details.includes("memory locked"));
  assert.ok(details.includes("adaptive draft below 50%, 2.3 tokens per round"), details.join(" | "));
  const statusShape = orvletEngineStatusSchema.shape.model.unwrap().unwrap().shape;
  for (const key of ["gpuLayers", "offloadedLayers", "layerCount", "cpuThreads", "mmap", "mlock", "draftMeanTokens"]) {
    assert.ok(key in statusShape, key);
  }
  const receiptModel = orvletEngineBenchmarkReceiptSchema.shape.model.shape;
  for (const key of ["gpuLayers", "offloadedLayers", "cpuThreads", "mmap", "mlock", "draftMinContinueProbability"]) {
    assert.ok(key in receiptModel, key);
  }
});
