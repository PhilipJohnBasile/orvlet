// Row 2803/2805: the GGUF calibration panel gathers project traces, measures presets (size, KL, task score) and hands the
// ranked per-tensor overrides to the export. Run with:
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainGgufCalibrationRow2803.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema, type GgufCalibrationReport, type IPlatformService, type OrvletEngineModel, type TrainingRequest, type TrainingResult, type TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainGgufCalibration } from "../src/settings/model-library/TrainGgufCalibrationRow2803.js";

const model = {
  id: "Qwen3-1.7B-Q8_0",
  name: "Qwen3 1.7B Q8_0",
  source: "orvlet",
  format: "gguf",
  path: "/models/qwen3-1.7b/Qwen3-1.7B-Q8_0.gguf",
  sizeBytes: 1_107_408_544,
  kind: "chat",
  readiness: "ready",
  quantization: "Q8_0",
} satisfies OrvletEngineModel;

const state = {
  addon: { managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: true,
  modelsDirectory: "/models",
} satisfies TrainingStateView;

const report = {
  modelId: model.id,
  context: 512,
  sourceBytes: 1_107_408_544,
  calibration: { kind: "traces", conversations: 20, heldOut: 4, characters: 90_000, genericCharacters: 64_000 },
  rows: [
    { preset: "Q4_K_M", calibration: "none", bytes: 1_000_000_000, ratio: 0.9, kl: 0.12, taskScore: 0.5, referenceTaskScore: 0.6, perplexity: 34, referencePerplexity: 32, top1Agreement: 0.8, tensorTypes: [], milliseconds: 10 },
    { preset: "Q4_K_M", calibration: "generic", bytes: 1_000_000_000, ratio: 0.9, kl: 0.09, taskScore: 0.54, referenceTaskScore: 0.6, perplexity: 33, referencePerplexity: 32, top1Agreement: 0.82, tensorTypes: [], milliseconds: 10 },
    { preset: "Q4_K_M", calibration: "traces", bytes: 1_000_000_000, ratio: 0.9, kl: 0.05, taskScore: 0.58, referenceTaskScore: 0.6, perplexity: 32.5, referencePerplexity: 32, top1Agreement: 0.85, tensorTypes: [], milliseconds: 10 },
    { preset: "Q4_K_M", calibration: "ranked", bytes: 1_050_000_000, ratio: 0.95, kl: 0.04, taskScore: 0.6, referenceTaskScore: 0.6, perplexity: 32.1, referencePerplexity: 32, top1Agreement: 0.89, tensorTypes: ["^blk\\.0\\.attn_q\\.weight$=q6_k"], milliseconds: 10 },
  ],
  rankings: [
    {
      baseType: "q4_k",
      upgradeType: "q6_k",
      baseBytes: 1_000_000_000,
      sourceBytes: 1_107_408_544,
      selectedBytes: 1_050_000_000,
      selectedCount: 1,
      budgetPercent: 5,
      tensors: [
        { name: "blk.0.attn_q.weight", rank: 1, bytesBase: 1_000, bytesUpgrade: 2_000, errorBase: 0.002, errorUpgrade: 0.0004, gainPerByte: 0.0000016, importance: 2.5, type: "q6_k", pattern: "^blk\\.0\\.attn_q\\.weight$", selected: true },
        { name: "blk.1.ffn_down.weight", rank: 2, bytesBase: 1_000, bytesUpgrade: 2_000, errorBase: 0.001, errorUpgrade: 0.0009, gainPerByte: 0.0000001, importance: 1.5, type: "q4_k", pattern: "^blk\\.1\\.ffn_down\\.weight$", selected: false },
      ],
    },
  ],
  milliseconds: 1_000,
} satisfies GgufCalibrationReport;

async function click(selector: string) {
  const element = testDom.window.document.querySelector<HTMLElement>(selector);
  assert.ok(element, `missing ${selector}`);
  await act(async () => element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
}
async function fill(label: string, value: string) {
  const input = testDom.window.document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  assert.ok(input, `missing ${label} input`);
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("GGUF calibration gathers traces, shows size/KL per preset, ranks bits and exports with them (rows 2803/2805)", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    const parsed = trainingRequestSchema.parse(request);
    requests.push(parsed);
    if (parsed.op === "gatherCalibrationTraces") {
      return { ok: true, calibrationTraces: { path: "/data/training/calibration/gather-1/traces.jsonl", conversations: 20, skipped: 2, characters: 90_000, heldOut: 4, sources: [{ label: "Claude Code project traces", files: 20, conversations: 20 }] } };
    }
    if (parsed.op === "measureGgufCalibration") return { ok: true, ggufCalibration: report };
    return { ok: true };
  };
  try {
    await act(async () => root.render(
      <PlatformProvider platform={{ selectFile: async () => "/data/calibration.txt", selectDirectory: async () => "/traces" } as unknown as IPlatformService}>
        <TrainGgufCalibration models={[model]} state={state} call={call} workspacePath="/work/project" />
      </PlatformProvider>,
    ));
    assert.match(container.textContent ?? "", /Quantize a GGUF/u);

    // The model select lists an already quantized GGUF: calibration is how it is re-quantized.
    const trigger = container.querySelector<HTMLElement>('[aria-label="GGUF calibration model"]');
    assert.ok(trigger);
    await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === model.id);
    assert.ok(option);
    await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await fill("GGUF calibration output name", "qwen3-1.7b-calibrated");

    // Trace gathering needs the traces source selected first.
    const source = container.querySelector<HTMLElement>('[aria-label="Calibration set"]');
    assert.ok(source);
    await act(async () => source.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const traces = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === "This project's agent traces");
    assert.ok(traces);
    await act(async () => traces.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

    await click('[data-testid="gguf-calibration-gather"]');
    assert.match(container.textContent ?? "", /20 conversations/u);
    assert.match(container.textContent ?? "", /4 held out/u);
    const gather = requests.find((request) => request.op === "gatherCalibrationTraces");
    assert.deepEqual(gather, { op: "gatherCalibrationTraces", workspacePath: "/work/project" });

    await click('[data-testid="gguf-calibration-measure"]');
    const measured = requests.find((request) => request.op === "measureGgufCalibration");
    assert.equal(measured?.op === "measureGgufCalibration" && measured.calibration.kind, "traces");
    assert.equal(measured?.op === "measureGgufCalibration" && measured.rank, true);
    assert.match(container.textContent ?? "", /KL/u);
    assert.match(container.textContent ?? "", /60\.0%/u, "the ranked row's task score is shown");
    assert.match(container.textContent ?? "", /1 of 2 tensors promoted/u);
    assert.match(container.textContent ?? "", /blk\.0\.attn_q\.weight/u);

    // The ranked overrides became the panel's overrides, and go to the export with the trace calibration.
    await click('[data-testid="gguf-calibration-quantize"]');
    const exported = requests.find((request) => request.op === "exportGguf");
    assert.ok(exported && exported.op === "exportGguf");
    assert.deepEqual(exported.calibration, { kind: "traces", path: "/data/training/calibration/gather-1/traces.jsonl" });
    assert.deepEqual(exported.tensorTypes, [{ pattern: "^blk\\.0\\.attn_q\\.weight$", type: "q6_k" }]);
    assert.equal(exported.quantization, "Q4_K_M");
  } finally {
    await act(async () => root.unmount());
  }
});

test("GGUF calibration refuses to measure without a calibration set and shows the project requirement (rows 2803/2805)", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    trainingRequestSchema.parse(request);
    return { ok: true };
  };
  try {
    await act(async () => root.render(
      <PlatformProvider platform={{ selectFile: async () => null, selectDirectory: async () => null } as unknown as IPlatformService}>
        <TrainGgufCalibration models={[model]} state={state} call={call} workspacePath={null} />
      </PlatformProvider>,
    ));
    const source = container.querySelector<HTMLElement>('[aria-label="Calibration set"]');
    assert.ok(source);
    await act(async () => source.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const traces = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === "This project's agent traces");
    assert.ok(traces);
    await act(async () => traces.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const measure = container.querySelector<HTMLButtonElement>('[data-testid="gguf-calibration-measure"]');
    assert.ok(measure?.disabled, "measure needs a calibration set");
    assert.match(container.textContent ?? "", /Open a project first/u);
    const gather = container.querySelector<HTMLButtonElement>('[data-testid="gguf-calibration-gather"]');
    assert.ok(gather?.disabled, "gathering needs a project");
  } finally {
    await act(async () => root.unmount());
  }
});
