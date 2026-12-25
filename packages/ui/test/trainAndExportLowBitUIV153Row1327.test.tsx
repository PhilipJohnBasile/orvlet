// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainAndExportLowBitUIV153Row1327.test.tsx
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
  id: "mlx-community/large-text",
  name: "Large text model",
  source: "huggingface",
  format: "mlx",
  path: "/models/large-text",
  sizeBytes: 4_300_000_000,
  quantization: "4-bit",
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

test("Train exposes uniform 2-bit and 3-bit requests for a large MLX chat model", async () => {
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
    await choose("MLX model", model.id);

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="train-quantize-mlx-run"]',
    )!;
    for (const bits of [2, 3] as const) {
      await choose("Bits", `${bits}-bit`);
      assert.match(container.textContent ?? "", /2- and 3-bit weights use much less memory/u);
      await choose("Group size", "group 32");
      const name = `large ${bits}bit`;
      await fill("Quantized model name", name);
      await act(async () => button.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      const request = calls.at(-1);
      assert.deepEqual(request, {
        op: "quantizeMlx",
        model: model.id,
        name,
        bits,
        groupSize: 32,
        method: "uniform",
      });
      assert.equal(trainingRequestSchema.safeParse(request).success, true);
    }
  } finally {
    await act(async () => root.unmount());
  }
});
