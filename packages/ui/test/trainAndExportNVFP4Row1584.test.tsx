import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type { OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { TrainAdaptersCard } from "../src/settings/model-library/TrainAdaptersCard.js";
import { TestProviders } from "./providerTestHarness.js";

const model = {
  id: "mlx-community/tiny-text",
  name: "Tiny text model",
  source: "huggingface",
  format: "mlx",
  path: "/models/tiny-text",
  sizeBytes: 1024,
  kind: "chat",
  readiness: "ready",
} satisfies OrvletEngineModel;

const state = {
  addon: { managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: true,
  modelsDirectory: "/models",
} satisfies TrainingStateView;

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

test("Train submits NVFP4 mode with its fixed four-bit, group-16 recipe", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () => root.render(<TestProviders><TrainAdaptersCard state={state} models={[model]} call={call} onReveal={() => {}} /></TestProviders>));
    await choose("MLX model", "mlx-community/tiny-text");
    await choose("MLX quantization method", "NVFP4 (4-bit, group 16)");
    await fill("Quantized model name", "tiny nvfp4");
    assert.match(container.textContent ?? "", /4-bit E2M1 format with one E4M3 scale per 16 weights/u);
    assert.match(container.textContent ?? "", /Apple silicon/u);

    const button = container.querySelector<HTMLButtonElement>('[data-testid="train-quantize-mlx-run"]')!;
    assert.equal(button.textContent?.trim(), "Quantize with NVFP4");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "quantizeMlx",
      model: "mlx-community/tiny-text",
      name: "tiny nvfp4",
      bits: 4,
      groupSize: 16,
      method: "nvfp4",
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);
    assert.equal(trainingRequestSchema.safeParse({ ...calls.at(-1), bits: 3 }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...calls.at(-1), oqLevel: "4" }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...calls.at(-1), groupSize: 32 }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...calls.at(-1), method: "uniform" }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ op: "quantizeMlx", model: "m", name: "n", bits: 4, groupSize: 16, method: "palette" }).success, false);
  } finally {
    await act(async () => root.unmount());
  }
});
