import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type {
  OrvletEngineModel,
  TrainingRequest,
  TrainingResult,
  TrainingStateView,
} from "@orvlet/shared";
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
  await act(async () =>
    trigger.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent?.trim() === value,
  );
  assert.ok(option, `missing ${value} option`);
  await act(async () =>
    option.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
}

async function fill(label: string, value: string) {
  const input = testDom.window.document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  assert.ok(input, `missing ${label} input`);
  const setValue = Object.getOwnPropertyDescriptor(
    testDom.window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("Train submits the selected oQ level with its base precision and keeps uniform quantization available", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <TestProviders><TrainAdaptersCard state={state} models={[model]} call={call} onReveal={() => {}} /></TestProviders>,
      ),
    );
    await choose("MLX model", "mlx-community/tiny-text");
    await choose("MLX quantization method", "oQ calibrated");
    await choose("oQ level", "oQ3.5");
    await fill("Quantized model name", "tiny oq");
    assert.match(container.textContent ?? "", /calibrates locally with the model tokenizer/u);
    assert.doesNotMatch(container.textContent ?? "", /group size \(32\)/u);

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="train-quantize-mlx-run"]',
    )!;
    assert.equal(button.textContent?.trim(), "Quantize with oQ");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const oq = calls.at(-1);
    assert.ok(oq?.op === "quantizeMlx");
    assert.deepEqual(oq, {
      op: "quantizeMlx",
      model: "mlx-community/tiny-text",
      name: "tiny oq",
      bits: 3,
      groupSize: 64,
      method: "oq",
      oqLevel: "3.5",
    });
    assert.equal(trainingRequestSchema.safeParse(oq).success, true);
    assert.equal(trainingRequestSchema.safeParse({ ...oq, oqLevel: "8" }).success, false);

    await choose("MLX quantization method", "Uniform affine");
    assert.ok(container.querySelector('[aria-label="Bits"]'));
    assert.ok(container.querySelector('[aria-label="Group size"]'));
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "quantizeMlx",
      model: "mlx-community/tiny-text",
      name: "tiny oq",
      bits: 4,
      groupSize: 64,
      method: "uniform",
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Train submits the selected JANG mixed-precision profile", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(<TestProviders><TrainAdaptersCard state={state} models={[model]} call={call} onReveal={() => {}} /></TestProviders>),
    );
    await choose("MLX model", "mlx-community/tiny-text");
    await choose("MLX quantization method", "JANG mixed precision");
    await choose("JANG profile", "JANG_2L");
    await fill("Quantized model name", "tiny jang");
    assert.match(container.textContent ?? "", /does not implement JANGTQ codebooks or activation calibration/u);

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="train-quantize-mlx-run"]',
    )!;
    assert.equal(button.textContent?.trim(), "Quantize with JANG");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const jang = calls.at(-1);
    assert.deepEqual(jang, {
      op: "quantizeMlx",
      model: "mlx-community/tiny-text",
      name: "tiny jang",
      bits: 2,
      groupSize: 64,
      method: "jang",
      jangProfile: "JANG_2L",
    });
    assert.equal(trainingRequestSchema.safeParse(jang).success, true);
    assert.equal(trainingRequestSchema.safeParse({ ...jang, bits: 3 }).success, false);
    assert.equal(trainingRequestSchema.safeParse({ ...jang, oqLevel: "4" }).success, false);
  } finally {
    await act(async () => root.unmount());
  }
});
