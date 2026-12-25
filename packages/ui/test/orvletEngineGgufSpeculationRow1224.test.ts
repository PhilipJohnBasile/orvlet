// GGUF self-speculation (row 1224), GGUF native MTP (row 1114) and the MTP tuning binding (row 505)
// in the Local models load options, presets editor and loaded-model line. Pure helpers; no engine.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineLoadOptionsSchema,
  orvletEnginePresetProblems,
  orvletEnginePresetSchema,
} from "@orvlet/shared/orvlet-engine-runtime";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  ENGINE_SELF_SPECULATION_CHOICES,
  describePreset,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
  loadedModelDetails,
  presetToForm,
} from "../src/settings/local-models/engineRuntimeShared.js";

const gguf = { id: "unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf", format: "gguf", contextTokens: 262_144 } as unknown as OrvletEngineModel;
const mlx = { id: "mlx-community/Qwen3-0.6B-4bit", format: "mlx", contextTokens: 40_960 } as unknown as OrvletEngineModel;
const binding = { device: "Apple M5 Max / 137438953472", modelIdentity: "ab".repeat(32), depth: 2, measuredAt: "2026-10-06T23:00:00Z" };

test("a GGUF load sends its own MTP depth or one self-speculation strategy", () => {
  assert.deepEqual(ENGINE_SELF_SPECULATION_CHOICES.map((choice) => choice.value), ["ngram-simple", "ngram-map-k", "ngram-mod"]);
  const mtp = engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, mtpDepth: 2 });
  assert.deepEqual(mtp.options, { mtpDepth: 2 });
  assert.equal(mtp.note, undefined, "GGUF native MTP is no longer dropped");
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(mtp.options).success, true);

  const ngram = engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, selfSpeculation: "ngram-mod" });
  assert.deepEqual(ngram.options, { selfSpeculation: "ngram-mod" });
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(ngram.options).success, true);

  const both = engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, selfSpeculation: "ngram-simple", mtpDepth: 1 });
  assert.deepEqual(both.options, { mtpDepth: 1 });
  assert.match(both.note ?? "", /cannot run together; native MTP was used/u);

  const onMlx = engineLoadRequest(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, selfSpeculation: "ngram-simple" });
  assert.equal(onMlx.options.selfSpeculation, undefined, "MLX loads never carry the GGUF strategy");
  assert.match(onMlx.note ?? "", /for GGUF models/u);
});

test("load options and presets refuse combinations the Engine would refuse", () => {
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ selfSpeculation: "early-exit" }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ selfSpeculation: "ngram-mod", mtpDepth: 1 }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ selfSpeculation: "ngram-mod", parallel: 2 }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: gguf.id, selfSpeculation: "ngram-cache" }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: gguf.id, selfSpeculation: "ngram-mod", draftModel: "x" }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: gguf.id, mtpDepth: 1, mtpTuning: binding }).success, false,
    "a binding must name the saved depth");
  assert.equal(orvletEnginePresetSchema.safeParse({ model: gguf.id, mtpDepth: 2, mtpTuning: binding }).success, true);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: gguf.id, mtpDepth: 2,
    mtpTuning: { ...binding, modelIdentity: "not-a-hash" } }).success, false);
  // A preset saved before these fields existed parses unchanged.
  assert.deepEqual(orvletEnginePresetSchema.parse({ model: mlx.id, mtpDepth: 1 }), { model: mlx.id, mtpDepth: 1 });
  assert.deepEqual(orvletEnginePresetProblems([{ model: gguf.id, selfSpeculation: "ngram-simple", parallel: 3 }]),
    [`The defaults for ${gguf.id}: Self-speculation needs one request at a time; set parallel to 1.`]);
});

test("the presets editor keeps MTP depth, its binding and the strategy through an edit", () => {
  const preset = orvletEnginePresetSchema.parse({ model: gguf.id, alias: "fast-gguf", temperature: 0.2, mtpDepth: 2, mtpTuning: binding });
  const form = presetToForm(preset);
  assert.equal(form.mtpDepth, "2");
  assert.deepEqual(form.mtpTuning, binding);
  const unchanged = formToPreset({ ...form, temperature: "0.3" });
  assert.ok("preset" in unchanged);
  if (!("preset" in unchanged)) return;
  assert.equal(unchanged.preset.mtpDepth, 2);
  assert.deepEqual(unchanged.preset.mtpTuning, binding, "an unrelated edit keeps the tuned binding");
  const retuned = formToPreset({ ...form, mtpDepth: "1" });
  assert.ok("preset" in retuned);
  if (!("preset" in retuned)) return;
  assert.equal(retuned.preset.mtpDepth, 1);
  assert.equal(retuned.preset.mtpTuning, undefined, "a hand-changed depth drops the binding of another depth");
  assert.match(describePreset(preset), /native MTP depth 2 \(tuned\)/u);

  const ngram = formToPreset({ ...emptyPresetForm(gguf.id), selfSpeculation: "ngram-map-k" });
  assert.ok("preset" in ngram);
  if (!("preset" in ngram)) return;
  assert.equal(ngram.preset.selfSpeculation, "ngram-map-k");
  assert.equal(presetToForm(ngram.preset).selfSpeculation, "ngram-map-k");
  assert.match(describePreset(ngram.preset), /self-speculation ngram-map-k/u);
  const conflict = formToPreset({ ...emptyPresetForm(gguf.id), selfSpeculation: "ngram-map-k", mtpDepth: "1" });
  assert.ok("error" in conflict);
});

test("the loaded model line names what ran, what was accepted and why a requested depth did not run", () => {
  const base = { id: gguf.id, name: "Qwen3.5 4B", format: "gguf", contextTokens: 4096, weightsBytes: 1, loadedAt: 1,
    loadSeconds: 1, supportsTools: true } as NonNullable<OrvletEngineStatus["model"]>;
  assert.ok(loadedModelDetails({ ...base, mtpDepth: 2, mtpAcceptance: 0.61 }).includes("native MTP depth 2 (61% accepted)"));
  assert.ok(loadedModelDetails({ ...base, selfSpeculation: "ngram-simple", selfSpeculationAcceptance: 0.5 })
    .includes("self-speculation ngram-simple (50% accepted)"));
  assert.ok(loadedModelDetails({ ...base, mtpRequestedDepth: 2, mtpTuningStale: "device" })
    .includes("tuned MTP depth 2 was measured on another Mac; ordinary decoding until you tune again"));
  assert.ok(loadedModelDetails({ ...base, mtpRequestedDepth: 2, mtpTuningStale: "model" })
    .includes("tuned MTP depth 2 was measured on other model files; ordinary decoding until you tune again"));
  const unavailable = loadedModelDetails({ ...base, mtpRequestedDepth: 1,
    mtpUnavailable: "This GGUF declares no MTP (nextn) layers, so it loads with ordinary decoding." });
  assert.ok(unavailable.some((detail) => detail.startsWith("native MTP unavailable: This GGUF declares no MTP")));
});
