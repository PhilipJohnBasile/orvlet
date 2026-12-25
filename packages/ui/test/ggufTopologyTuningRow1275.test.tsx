// Settings → Local models → Recommend layer map (row 1275): the placement status line, the results
// dialog and the owned Apply / Restore previous flow through the shared tuning hook. Fixture services.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  GgufTopologyTuneDetails, canTuneGgufTopology, ggufTopologyStatusLine, useGgufTopologyTuning,
  type GgufTopologyTuneResult,
} from "../src/settings/local-models/GgufTopologyTuning.js";

const identity = "c".repeat(64);
const model = (loadedAt = 1, extra: Record<string, unknown> = {}) => ({ id: "qwen.gguf", name: "Qwen", format: "gguf",
  loadedAt, cpuLayers: 0, layerCount: 28, hostWeightBytes: 127_622_185, metalWeightBytes: 390_751_846, ...extra });
const state = (loadedAt = 1) => ({ process: "running", generation: 4, status: { model: model(loadedAt) } }) as unknown as OrvletEngineSupervisorState;
const sample = (rate: number) => ({ outputTokens: 64, generationTokensPerSecond: rate, durationMs: 900, matchesBaseline: true });
const receipt = {
  object: "orvlet.gguf-topology-tune", version: "fixture", createdAt: "2026-10-11T00:00:00Z", model: "qwen.gguf", loadedAt: 1,
  machine: { chip: "Apple M5 Max", memoryBytes: 137_438_953_472, osVersion: "27.0" },
  settings: { promptTokens: 128, maxTokens: 64, runs: 3 }, layerCount: 28, metalBudgetBytes: 390_000_000,
  candidates: [
    { cpuLayerRanges: [], cpuLayers: 0, hostWeightBytes: 127_622_185, metalWeightBytes: 390_751_846, fits: false,
      samples: [sample(200), sample(201), sample(199)], medianGenerationTokensPerSecond: 200, outputMatchesBaseline: true },
    { cpuLayerRanges: [{ start: 0, end: 3 }], cpuLayers: 3, hostWeightBytes: 157_000_000, metalWeightBytes: 361_000_000, fits: true,
      samples: [sample(150), sample(151), sample(152)], medianGenerationTokensPerSecond: 151, outputMatchesBaseline: true },
  ],
  recommended: [{ start: 0, end: 3 }], device: "Apple M5 Max / 1", modelIdentity: identity,
};

test("the status line names the placement, its source, the buffers and a stale tuning", () => {
  assert.equal(ggufTopologyStatusLine(model() as never),
    "Layer placement: default (all layers on Metal) · Metal weights 373 MB · host weights 122 MB");
  assert.match(ggufTopologyStatusLine(model(1, { cpuLayers: 3, topologySource: "preset" }) as never)!,
    /^Layer placement: 3 of 28 layers on CPU from the model preset · /u);
  assert.match(ggufTopologyStatusLine(model(1, { cpuLayers: 1, topologySource: "file" }) as never)!, /from the topology file beside the model/u);
  assert.match(ggufTopologyStatusLine(model(1, { topologyTuningStale: "device" }) as never)!,
    /measured on another Mac; default placement until you tune again/u);
  assert.equal(ggufTopologyStatusLine({ ...model(), format: "mlx" } as never), null);
  assert.equal(canTuneGgufTopology(model() as never), true);
  assert.equal(canTuneGgufTopology(model(1, { mtpDepth: 1 }) as never), false, "MTP loads are swept by the MTP tuner");
  assert.equal(canTuneGgufTopology(model(1, { gpuLayers: 10 }) as never), false);
});

test("the dialog shows each measured map with its buffers, rate and correctness", () => {
  const html = renderToStaticMarkup(<GgufTopologyTuneDetails result={{ ...receipt, engineGeneration: 4 } as GgufTopologyTuneResult} />);
  assert.match(html, /Recommended: 3 layers on CPU \(0–2\)/u);
  assert.match(html, /Default placement \(all layers on Metal\) · over budget/u);
  assert.match(html, /3 layers on CPU \(0–2\) · Recommended/u);
  assert.match(html, /Reference/u);
  assert.match(html, /Matches default placement/u);
  assert.match(html, /150\.0, 151\.0, 152\.0/u);
});

test("with the default placement refused, the dialog says no output was compared (row 1275)", () => {
  const notCompared = (rate: number) => ({ outputTokens: 64, generationTokensPerSecond: rate, durationMs: 900 });
  const refused = {
    ...receipt, engineGeneration: 4,
    candidates: [
      { cpuLayerRanges: [], cpuLayers: 0, hostWeightBytes: 0, metalWeightBytes: 0, fits: false, samples: [],
        medianGenerationTokensPerSecond: 0, refused: "The memory governor refused the load." },
      { cpuLayerRanges: [{ start: 0, end: 3 }], cpuLayers: 3, hostWeightBytes: 157_000_000, metalWeightBytes: 361_000_000, fits: true,
        samples: [notCompared(150), notCompared(151), notCompared(152)], medianGenerationTokensPerSecond: 151 },
    ],
  } as GgufTopologyTuneResult;
  const html = renderToStaticMarkup(<GgufTopologyTuneDetails result={refused} />);
  assert.match(html, /Recommended: 3 layers on CPU \(0–2\)/u);
  assert.match(html, /Not loaded/u);
  assert.match(html, /Not compared/u);
  assert.match(html, /data-testid="gguf-topology-uncompared"[^>]*>The default placement did not load, so no map.{1,8}s output could be compared/u);
  assert.doesNotMatch(html, /recommended only if its Metal weights fit the budget and its output matched/u,
    "the footer does not claim a comparison that did not run");
  const compared = renderToStaticMarkup(<GgufTopologyTuneDetails result={{ ...receipt, engineGeneration: 4 } as GgufTopologyTuneResult} />);
  assert.doesNotMatch(compared, /gguf-topology-uncompared/u, "a sweep with a reference shows no such warning");
});

function fixture() {
  let settings = { orvletEnginePresets: [{ model: "qwen.gguf", temperature: 0.2 }] } as AppSettings;
  const writes: Record<string, any>[] = [], errors: string[] = [], synced: unknown[] = [];
  let engine = state();
  const settingService = {
    get: () => Promise.resolve(structuredClone(settings)),
    applyOrvletEngineTopologyWinner(request: Record<string, any>) {
      writes.push(request);
      const current = settings.orvletEnginePresets!.find((preset) => preset.model === "qwen.gguf") ?? null;
      if (JSON.stringify(current) !== JSON.stringify(request.expectedPreset)) return Promise.resolve({ outcome: "conflict" });
      const next = request.change.kind === "apply"
        ? { ...current, model: "qwen.gguf", cpuLayerRanges: request.change.cpuLayerRanges, topologyTuning: request.change.tuning }
        : request.change.preset;
      settings = { ...settings, orvletEnginePresets: next ? [next] : [] };
      return Promise.resolve({ outcome: "applied" });
    },
    cancelOrvletEngineTopologyWinner: () => Promise.resolve(true),
  };
  const providerSettingsService = {
    getOrvletEngineState: () => Promise.resolve(engine),
    tuneOrvletEngineGGUFTopology: (request: { model: string }) => {
      assert.equal(request.model, "qwen.gguf");
      return Promise.resolve({ state: engine, receipt });
    },
    cancelOrvletEngineGGUFTopology: () => Promise.resolve(true),
  };
  return { writes, errors, synced, settingService, setEngine(value: OrvletEngineSupervisorState) { engine = value; },
    target: () => settings.orvletEnginePresets!.find((preset) => preset.model === "qwen.gguf") ?? null,
    services: { settingService, providerSettingsService } as unknown as IServiceAccessor,
    platform: { syncAppSettings: (patch: unknown) => synced.push(patch) } as unknown as IPlatformService };
}
let control!: ReturnType<typeof useGgufTopologyTuning>;
function Consumer({ f, current }: { f: ReturnType<typeof fixture>; current: OrvletEngineSupervisorState }) {
  control = useGgufTopologyTuning({ state: current, onState() {}, onError: (value) => f.errors.push(value) });
  return null;
}
const Probe = ({ f, current = state() }: { f: ReturnType<typeof fixture>; current?: OrvletEngineSupervisorState }) =>
  <PlatformProvider platform={f.platform}><ServiceProvider services={f.services}><Consumer f={f} current={current} /></ServiceProvider></PlatformProvider>;

test("Apply saves the measured map with its binding; Restore previous works after a reload", async () => {
  const f = fixture(), root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    assert.equal(control.open, true); assert.equal(control.canApply, true);
    await act(async () => control.apply());
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.target(), { model: "qwen.gguf", temperature: 0.2, cpuLayerRanges: [{ start: 0, end: 3 }],
      topologyTuning: { device: "Apple M5 Max / 1", modelIdentity: identity, cpuLayerRanges: [{ start: 0, end: 3 }],
        measuredAt: "2026-10-11T00:00:00Z" } });
    assert.equal(f.writes[0]!.change.kind, "apply"); assert.equal(f.synced.length, 1);
    assert.equal(control.canRestore, true);
    // The model is reloaded with the preset (later loadedAt); Restore previous is a settings-only revert.
    f.setEngine(state(2));
    await act(async () => root.render(<Probe f={f} current={state(2)} />));
    await act(async () => control.restore());
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.target(), { model: "qwen.gguf", temperature: 0.2 });
    assert.equal(f.writes[1]!.change.kind, "restore"); assert.equal(control.canRestore, false); assert.equal(f.synced.length, 2);
  } finally { await act(async () => root.unmount()); }
});

test("Apply refuses a receipt from an earlier load and Restore refuses a preset edited after Apply", async () => {
  const f = fixture(), root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    f.setEngine(state(2));
    await act(async () => control.apply());
    assert.equal(f.writes.length, 0); assert.match(f.errors[0]!, /measured model is stale/u);
    f.setEngine(state(1)); f.errors.length = 0;
    await act(async () => control.apply());
    assert.equal(f.writes.length, 1);
    await f.settingService.applyOrvletEngineTopologyWinner({ expectedPreset: f.target(),
      change: { kind: "restore", preset: { model: "qwen.gguf", temperature: 0.9 } } });
    await act(async () => control.restore());
    assert.match(f.errors[0]!, /edited during tuning/u);
    assert.deepEqual(f.target(), { model: "qwen.gguf", temperature: 0.9 }, "the later edit is kept");
  } finally { await act(async () => root.unmount()); }
});
