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

test("Train submits recipe requantization for a Library model and for a pinned Hugging Face commit (row 1712)", async () => {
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
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="train-quantize-mlx-recipe-run"]')!;
    assert.equal(button().disabled, true);
    await choose("Recipe source", "mlx-community/tiny-text");
    await fill("Recipe file", "/recipes/qwen3.json");
    await fill("Recipe model name", "tiny recipe");
    assert.equal(button().disabled, false);
    await act(async () => button().click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), { op: "quantizeMlxRecipe", name: "tiny recipe", recipePath: "/recipes/qwen3.json", model: "mlx-community/tiny-text", freeDiskFloorGb: 20 });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);

    await choose("Recipe source", "Hugging Face repository at a commit");
    await fill("Repository", "Qwen/Qwen3-4B");
    await fill("Commit", "main");
    assert.equal(button().disabled, true, "a branch name is not a pinned commit");
    await fill("Commit", "1cfa9a7208912126459214e8b04321603b3df60c");
    await fill("Importance matrix file", "/recipes/imatrix.safetensors");
    await fill("Free-disk floor in GB", "0.5");
    await act(async () => button().click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "quantizeMlxRecipe", name: "tiny recipe", recipePath: "/recipes/qwen3.json", repository: "Qwen/Qwen3-4B",
      revision: "1cfa9a7208912126459214e8b04321603b3df60c", imatrixPath: "/recipes/imatrix.safetensors", freeDiskFloorGb: 0.5,
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);
    assert.equal(trainingRequestSchema.safeParse({ ...calls.at(-1), model: "m" }).success, false, "one source only");
    assert.equal(trainingRequestSchema.safeParse({ op: "quantizeMlxRecipe", name: "n", recipePath: "/r.json" }).success, false, "a source is required");
    assert.equal(trainingRequestSchema.safeParse({ op: "quantizeMlxRecipe", name: "n", recipePath: "r.json", model: "m" }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ op: "quantizeMlxRecipe", name: "n", recipePath: "/r.json", repository: "Qwen/Qwen3-4B" }).success, false);
    assert.match(container.textContent ?? "", /stops before free space falls below the floor/u);
  } finally {
    await act(async () => root.unmount());
  }
});
