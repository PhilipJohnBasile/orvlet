// GGUF layer map tuning (row 1275, specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): the
// receipt boundary, the preset fields, the target-only preset change and the Host bridge. Fixture data.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletEnginePresetSchema, orvletEnginePresetProblems } from "../packages/shared/src/orvlet-engine-runtime.js";
import {
  hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema, orvletEngineStatusSchema,
  orvletEngineTopologyPresetWinnerRequestSchema, orvletEngineTopologyTuneReceiptSchema,
  orvletEngineTopologyTuneRequestSchema, saveTopologyWinner, topologyTuneWithheldReasons,
} from "../packages/shared/src/orvlet-engine.js";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.js";

const identity = "a".repeat(64);
const reading = (thermalState = 0) =>
  ({ powerMode: "performance", dutyCycle: 1, thermalState, lowPowerMode: false, powerSource: "ac" });
const sample = (rate: number, matches = true, thermal = 0) => ({ outputTokens: 64, generationTokensPerSecond: rate,
  durationMs: 1000, promptTokens: 140, matchesBaseline: matches, conditions: { start: reading(), end: reading(thermal) } });
const candidate = (end: number, rates: number[], metal: number, fits: boolean, matches = true) => ({
  cpuLayerRanges: end === 0 ? [] : [{ start: 0, end }], cpuLayers: end, hostWeightBytes: 100 + end * 10,
  metalWeightBytes: metal, fits, samples: rates.map((rate) => sample(rate, matches)),
  medianGenerationTokensPerSecond: [...rates].sort((a, b) => a - b)[1]!, outputMatchesBaseline: matches,
});
const receipt = () => ({
  object: "orvlet.gguf-topology-tune", version: "test", createdAt: "2026-10-11T00:00:00Z", model: "qwen.gguf",
  loadedAt: 1, machine: { chip: "fixture", memoryBytes: 1024, osVersion: "fixture" },
  settings: { promptTokens: 128, maxTokens: 64, runs: 3, metalBudgetBytes: 390 }, layerCount: 28, metalBudgetBytes: 390,
  candidates: [candidate(0, [100, 101, 99], 400, false), candidate(3, [90, 91, 92], 360, true),
    candidate(7, [80, 81, 82], 300, true), candidate(14, [60, 61, 62], 200, true)],
  recommended: [{ start: 0, end: 3 }] as { start: number; end: number }[] | null,
  device: "Apple M5 Max / 137438953472", modelIdentity: identity,
  conditions: { start: reading(), end: reading(), worstThermalState: 0, minimumDutyCycle: 1, lowPowerModeObserved: false,
    powerSources: ["ac"], powerModes: ["performance"], recommendationWithheld: [] as string[] },
});

test("the receipt boundary recomputes fit, medians, correctness and the recommended map", () => {
  const parsed = orvletEngineTopologyTuneReceiptSchema.parse(receipt());
  assert.deepEqual(parsed.recommended, [{ start: 0, end: 3 }], "the default is over the budget, 0-2 on CPU is fastest");
  const invented = receipt(); invented.recommended = [{ start: 0, end: 7 }];
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(invented).success, false, "a slower map cannot be named");
  const fit = receipt(); fit.candidates[0]!.fits = true;
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(fit).success, false, "fit follows the Metal bytes");
  const median = receipt(); median.candidates[1]!.medianGenerationTokensPerSecond = 95;
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(median).success, false);
  const changed = receipt(); changed.candidates[1] = candidate(3, [90, 91, 92], 360, true, false);
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(changed).success, false, "a map that changed output cannot win");
  changed.recommended = [{ start: 0, end: 7 }];
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(changed).success, true);
  const none = receipt(); for (const entry of none.candidates) { entry.fits = false; entry.metalWeightBytes = 500; }
  none.recommended = null;
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(none).success, true, "nothing fits: no recommendation");
  const runs = receipt(); runs.candidates[2]!.samples.pop();
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(runs).success, false, "every map has one sample per run");
  const first = receipt(); first.candidates.reverse();
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(first).success, false, "the default placement is the reference");
});

test("a refused candidate carries no samples and a hidden thermal event is rejected", () => {
  const refused = receipt();
  Object.assign(refused.candidates[0]!, { samples: [], medianGenerationTokensPerSecond: 0, metalWeightBytes: 0,
    hostWeightBytes: 0, cpuLayers: 0, fits: false, refused: "The memory governor refused the load." });
  delete (refused.candidates[0] as { outputMatchesBaseline?: boolean }).outputMatchesBaseline;
  for (const entry of refused.candidates.slice(1)) {
    for (const value of entry.samples) delete (value as { matchesBaseline?: boolean }).matchesBaseline;
    delete (entry as { outputMatchesBaseline?: boolean }).outputMatchesBaseline;
  }
  // No reference output: correctness is "not compared", the fastest fitting map still wins, and the
  // boundary rejects a receipt that claims a comparison or names a slower map.
  const parsed = orvletEngineTopologyTuneReceiptSchema.parse(refused);
  assert.deepEqual(parsed.recommended, [{ start: 0, end: 3 }]);
  assert.ok(parsed.candidates.every((entry) => entry.outputMatchesBaseline === undefined));
  const claimed = structuredClone(refused); claimed.candidates[1]!.outputMatchesBaseline = true;
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(claimed).success, false, "no comparison can be claimed");
  const slower = structuredClone(refused); slower.recommended = [{ start: 0, end: 7 }];
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(slower).success, false);
  const hot = receipt(); hot.candidates[3]!.samples[2]!.conditions.end = reading(2);
  hot.conditions.worstThermalState = 2;
  assert.equal(orvletEngineTopologyTuneReceiptSchema.safeParse(hot).success, false, "serious thermal pressure must be reported");
  hot.conditions.recommendationWithheld = ["thermal-serious"];
  assert.deepEqual(topologyTuneWithheldReasons(orvletEngineTopologyTuneReceiptSchema.parse(hot)), ["thermal-serious"]);
});

test("the request is bounded and the preset fields mirror the Engine's checks", () => {
  const value = { tuningId: "00000000-0000-4000-8000-000000000001", model: "qwen.gguf", settings: { runs: 3 } };
  assert.equal(orvletEngineTopologyTuneRequestSchema.safeParse(value).success, true);
  assert.equal(orvletEngineTopologyTuneRequestSchema.safeParse({ ...value, settings: { runs: 2 } }).success, false, "at least three runs");
  assert.equal(orvletEngineTopologyTuneRequestSchema.safeParse({ ...value, settings: { metalBudgetBytes: 0 } }).success, false);
  const binding = { device: "d", modelIdentity: identity, cpuLayerRanges: [{ start: 0, end: 3 }], measuredAt: "now" };
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", cpuLayerRanges: [{ start: 0, end: 3 }], topologyTuning: binding }).success, true);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", cpuLayerRanges: [{ start: 2, end: 4 }, { start: 0, end: 1 }] }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", cpuLayerRanges: [{ start: 0, end: 3 }], gpuLayers: 4 }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", cpuLayerRanges: [], topologyTuning: binding }).success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", cpuLayerRanges: [], gpuLayers: 4 }).success, true, "an empty map is the default");
  assert.deepEqual(orvletEnginePresetProblems([{ model: "m", cpuLayerRanges: [{ start: 0, end: 1 }], gpuLayers: 2 } as never]).length, 1);
  const status = orvletEngineStatusSchema.shape.model.unwrap().unwrap();
  const model = status.parse({ id: "m", name: "m", format: "gguf", contextTokens: 512, weightsBytes: 1, loadedAt: 1,
    loadSeconds: 1, supportsTools: true, cpuLayers: 3, topologySource: "preset", topologyTuningStale: null });
  assert.equal(model.topologySource, "preset");
});

test("Apply changes only the target preset's map and binding; Restore puts the earlier preset back", () => {
  const presets = [{ model: "qwen.gguf", temperature: 0.3 }, { model: "other", seed: 2 }];
  const tuning = { device: "d", modelIdentity: identity, cpuLayerRanges: [{ start: 0, end: 3 }], measuredAt: "now" };
  const applied = saveTopologyWinner(presets, "qwen.gguf", undefined,
    { kind: "apply", cpuLayerRanges: [{ start: 0, end: 3 }], tuning });
  assert.equal(applied.changed, true);
  assert.deepEqual(applied.presets[0], { model: "qwen.gguf", temperature: 0.3, cpuLayerRanges: [{ start: 0, end: 3 }], topologyTuning: tuning });
  assert.deepEqual(applied.presets[1], presets[1]);
  const restored = saveTopologyWinner(applied.presets, "qwen.gguf", undefined, { kind: "restore", preset: presets[0]! });
  assert.deepEqual(restored.presets, presets);
  const created = saveTopologyWinner([], "qwen.gguf", "fast", { kind: "apply", cpuLayerRanges: [],
    tuning: { ...tuning, cpuLayerRanges: [] } });
  assert.deepEqual(created.presets, [{ model: "qwen.gguf", alias: "fast", cpuLayerRanges: [], topologyTuning: { ...tuning, cpuLayerRanges: [] } }]);
  assert.deepEqual(saveTopologyWinner(created.presets, "qwen.gguf", "fast", { kind: "restore", preset: null }).presets, [],
    "restoring removes the preset Apply created");
  assert.throws(() => saveTopologyWinner([{ model: "qwen.gguf", gpuLayers: 4 }], "qwen.gguf", undefined,
    { kind: "apply", cpuLayerRanges: [{ start: 0, end: 3 }], tuning }), /GPU layers/u);
  const command = { operationId: "00000000-0000-4000-8000-000000000002", model: "qwen.gguf", expectedPreset: null };
  assert.equal(orvletEngineTopologyPresetWinnerRequestSchema.safeParse({ ...command,
    change: { kind: "apply", cpuLayerRanges: [{ start: 0, end: 7 }], tuning } }).success, false, "the binding names the same map");
  assert.equal(orvletEngineTopologyPresetWinnerRequestSchema.safeParse({ ...command,
    change: { kind: "restore", preset: { model: "other" } } }).success, false);
});

test("the real Host bridge reaches the bounded sweep and its cancellation", async () => {
  const requests: ReturnType<typeof hostOrvletEngineRequestSchema.parse>[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain(message) {
    requests.push(hostOrvletEngineRequestSchema.parse(message));
    queueMicrotask(() => bridge.handleResult(hostOrvletEngineResultSchema.parse({
      type: "orvlet-engine-result", requestId: message.requestId, ok: true,
      ...(message.operation === "tuneGGUFTopology"
        ? { state: { process: "running", generation: 3 }, topologyTuning: receipt() }
        : { topologyTuningCancelled: true }),
    })));
  } });
  const id = "00000000-0000-4000-8000-000000000001";
  const result = await bridge.tuneGGUFTopology!({ model: "qwen.gguf", tuningId: id, settings: { runs: 3 } });
  assert.equal(result.state.generation, 3);
  assert.deepEqual(result.receipt.recommended, [{ start: 0, end: 3 }]);
  assert.equal(await bridge.cancelGGUFTopology!(id), true);
  assert.deepEqual(requests.map((request) => request.operation), ["tuneGGUFTopology", "cancelGGUFTopology"]);
  assert.equal(requests[0]!.topologyTune!.settings!.runs, 3);
  assert.equal(requests[1]!.tuningId, id);
  bridge.dispose();
});
