import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type { IPlatformService, OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainExportModelGguf, TrainPruneModel } from "../src/settings/model-library/TrainPruneModelRow1561.js";

const model = {
  id: "mlx-community/tiny-llama",
  name: "Tiny llama",
  source: "huggingface",
  format: "safetensors",
  path: "/models/tiny-llama",
  sizeBytes: 1024,
  kind: "chat",
  readiness: "ready",
} satisfies OrvletEngineModel;

const state = {
  addon: { managed: false, managedPath: "/data/training/python", assessment: { training: { ok: true } } },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

async function choose(label: string, value: string) {
  const trigger = testDom.window.document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value);
  assert.ok(option, `missing ${value} option`);
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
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

test("Prune submits a declared policy and quality floor that the request schema accepts", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const files = ["/data/heldout.jsonl", "/data/calibration.jsonl"];
  const platform = { selectFile: async () => files.shift() } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainPruneModel state={state} models={[model]} call={call} />
        </PlatformProvider>,
      ),
    );
    const run = container.querySelector<HTMLButtonElement>('[data-testid="train-prune-run"]')!;
    assert.equal(run.disabled, true);
    await choose("Model to prune", "mlx-community/tiny-llama");
    await fill("Pruned model name", "tiny pruned");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () => buttons.find((item) => item.textContent?.includes("Held-out file"))!.click());
    await act(async () => buttons.find((item) => item.textContent?.includes("Calibration file"))!.click());
    await fill("Keep MLP neurons percent", "50");
    await fill("KV groups to remove", "1");
    await fill("Layers to remove", "3, 4");
    await choose("Recovery", "Distill from original");
    await fill("Maximum held-out loss ratio", "1.4");
    assert.equal(run.disabled, false);
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const sent = calls.at(-1)!;
    assert.deepEqual(sent, {
      op: "pruneModel",
      model: "mlx-community/tiny-llama",
      name: "tiny pruned",
      heldOutPath: "/data/heldout.jsonl",
      calibrationPath: "/data/calibration.jsonl",
      policy: {
        mlp: { keepFraction: 0.5 },
        attention: { removeKvGroups: 1 },
        layers: { remove: [3, 4] },
        importance: "magnitude",
        qualityFloor: { maxLossRatio: 1.4 },
        recovery: { mode: "distill", steps: 60, batchSize: 4, maxSequenceLength: 160, learningRate: 0.00002 },
      },
    });
    assert.equal(trainingRequestSchema.safeParse(sent).success, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Prune routed experts (row 1709) sends an experts policy with protected facets that the request schema accepts", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const files = ["/data/heldout.jsonl", "/data/calibration.jsonl"];
  const platform = { selectFile: async () => files.shift() } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  const moe = { ...model, id: "mlx-community/Qwen3-30B-A3B-3bit", format: "mlx", quantization: "3bit" } satisfies OrvletEngineModel;
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainPruneModel state={state} models={[moe]} call={call} />
        </PlatformProvider>,
      ),
    );
    const run = container.querySelector<HTMLButtonElement>('[data-testid="train-prune-run"]')!;
    await choose("Model to prune", "mlx-community/Qwen3-30B-A3B-3bit");
    await fill("Pruned model name", "qwen3 moe reap25");
    await choose("What to remove", "Routed experts (mixture of experts)");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () => buttons.find((item) => item.textContent?.includes("Held-out file"))!.click());
    assert.equal(run.disabled, true, "expert pruning needs a calibration file");
    await act(async () => buttons.find((item) => item.textContent?.includes("Calibration file"))!.click());
    await fill("Remove experts percent", "50");
    assert.equal(run.disabled, true, "half or more of the experts cannot be removed");
    await fill("Remove experts percent", "25");
    await fill("Protected facets", "code, math");
    await fill("Maximum held-out loss ratio", "1.2");
    assert.equal(run.disabled, false);
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const sent = calls.at(-1)!;
    assert.deepEqual(sent, {
      op: "pruneModel",
      model: "mlx-community/Qwen3-30B-A3B-3bit",
      name: "qwen3 moe reap25",
      heldOutPath: "/data/heldout.jsonl",
      calibrationPath: "/data/calibration.jsonl",
      policy: {
        experts: { removeFraction: 0.25, protectedFacets: ["code", "math"] },
        importance: "magnitude",
        qualityFloor: { maxLossRatio: 1.2 },
        recovery: { mode: "none" },
      },
    });
    assert.equal(trainingRequestSchema.safeParse(sent).success, true);
    // The schema refuses experts combined with a dense unit or with recovery.
    const policy = (sent as Extract<TrainingRequest, { op: "pruneModel" }>).policy;
    assert.equal(trainingRequestSchema.safeParse({ ...sent, policy: { ...policy, mlp: { keepFraction: 0.5 } } }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...sent, policy: { ...policy, recovery: { mode: "adopt" } }, recoveredModel: "x" }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...sent, policy: { ...policy, experts: { removeFraction: 0.5 } } }).success, false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Export to GGUF sends the existing exportGguf route for a Library safetensors model and stays hidden without the converter", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  const withConversion = {
    ...state,
    addon: { ...state.addon, assessment: { training: { ok: true }, ggufConversion: { ok: true } } },
  } as unknown as TrainingStateView;
  try {
    await act(async () => root.render(<TrainExportModelGguf state={state} models={[model]} call={call} />));
    assert.equal(container.querySelector('[data-testid="train-export-model-gguf"]'), null);
    await act(async () => root.render(<TrainExportModelGguf state={withConversion} models={[model]} call={call} />));
    const run = container.querySelector<HTMLButtonElement>('[data-testid="train-export-model-gguf-run"]')!;
    assert.equal(run.disabled, true);
    await choose("Model to export", "mlx-community/tiny-llama");
    await fill("GGUF output name", "tiny pruned gguf");
    assert.equal(run.disabled, false);
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const sent = calls.at(-1)!;
    assert.deepEqual(sent, { op: "exportGguf", model: "mlx-community/tiny-llama", name: "tiny pruned gguf", quantization: "F16" });
    assert.equal(trainingRequestSchema.safeParse(sent).success, true);
  } finally {
    await act(async () => root.unmount());
  }
});
