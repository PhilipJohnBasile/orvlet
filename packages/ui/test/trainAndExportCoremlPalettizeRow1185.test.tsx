import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type { OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { TrainAdaptersCard } from "../src/settings/model-library/TrainAdaptersCard.js";
import { TestProviders } from "./providerTestHarness.js";

const encoder = {
  id: "library/all-MiniLM-L6-v2",
  name: "all-MiniLM-L6-v2",
  source: "library",
  format: "safetensors",
  path: "/models/all-MiniLM-L6-v2",
  sizeBytes: 90_868_376,
  kind: "embedding",
  readiness: "ready",
} satisfies OrvletEngineModel;

const chat = { ...encoder, id: "mlx-community/tiny-text", format: "mlx", kind: "chat" } satisfies OrvletEngineModel;

const assessment = {
  python: "3.13.14",
  executable: "/venv/bin/python3",
  training: { ok: false, reason: "no mlx-lm" },
  ggufConversion: { ok: true },
  coremlPalettization: { ok: true },
  packages: { coremltools: "9.0", torch: "2.14.0" },
};

const state = {
  addon: { python: "/venv/bin/python3", managed: false, managedPath: "/data/training/python", assessment },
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

test("Train submits a Core ML palettization request for a safetensors sentence encoder", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () => root.render(<TestProviders><TrainAdaptersCard state={state} models={[encoder, chat]} call={call} onReveal={() => {}} /></TestProviders>));
    const section = container.querySelector('[data-testid="train-palettize-coreml"]');
    assert.ok(section, "the palettization section renders for a safetensors embedding model");
    assert.match(container.textContent ?? "", /Every fifth line of the sentence file is held out/u);
    const button = container.querySelector<HTMLButtonElement>('[data-testid="train-palettize-coreml-run"]')!;
    assert.equal(button.disabled, true, "nothing chosen yet");

    await choose("Sentence encoder", "library/all-MiniLM-L6-v2");
    const options = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].map((item) => item.textContent?.trim());
    assert.ok(!options.includes("mlx-community/tiny-text"), "chat models are not offered");
    await fill("Sentence file", "/data/sentences.txt");
    await fill("Palettized model name", "minilm 4bit");
    assert.equal(button.disabled, false);
    assert.equal(button.textContent?.trim(), "Palettize");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "palettizeCoreml",
      model: "library/all-MiniLM-L6-v2",
      name: "minilm 4bit",
      mode: "ptq",
      bits: 4,
      groupSize: 32,
      textPath: "/data/sentences.txt",
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);

    await choose("Palettization method", "Training-aware (differentiable k-means)");
    assert.match(container.textContent ?? "", /Differentiable k-means/u);
    await choose("Palette bits", "2-bit");
    await choose("Palette grouping", "one table per tensor");
    await fill("Training steps", "250");
    assert.equal(button.textContent?.trim(), "Palettize with training");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "palettizeCoreml",
      model: "library/all-MiniLM-L6-v2",
      name: "minilm 4bit",
      mode: "trainingAware",
      bits: 2,
      groupSize: 0,
      textPath: "/data/sentences.txt",
      steps: 250,
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);
    await fill("Training steps", "0");
    assert.equal(button.disabled, true, "steps outside 1..5000 disable the run");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the section stays hidden without a palettizable encoder and disabled without coremltools", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TestProviders><TrainAdaptersCard state={state} models={[chat]} call={async () => ({ ok: true })} onReveal={() => {}} /></TestProviders>));
    assert.equal(container.querySelector('[data-testid="train-palettize-coreml"]'), null);
    const missing = { ...state, addon: { ...state.addon, assessment: { ...assessment, coremlPalettization: { ok: false, reason: "Core ML palettization needs coremltools in this Python." } } } };
    await act(async () => root.render(<TestProviders><TrainAdaptersCard state={missing} models={[encoder]} call={async () => ({ ok: true })} onReveal={() => {}} /></TestProviders>));
    await choose("Sentence encoder", "library/all-MiniLM-L6-v2");
    await fill("Sentence file", "/data/sentences.txt");
    await fill("Palettized model name", "minilm");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-palettize-coreml-run"]')!.disabled, true);
    assert.match(container.textContent ?? "", /needs coremltools in this Python/u);
  } finally {
    await act(async () => root.unmount());
  }
});
