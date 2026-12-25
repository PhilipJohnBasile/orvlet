import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  type IPlatformService,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainNewJobCard } from "../src/settings/model-library/TrainNewJobCard.js";

const model = {
  id: "orvlet/base",
  name: "Base",
  source: "orvlet",
  format: "mlx",
  path: "/models/base",
  sizeBytes: 100,
  kind: "chat",
  readiness: "ready",
} as const;

const state = {
  addon: {
    python: "/python",
    managed: false,
    managedPath: "/data/training/python",
    assessment: {
      python: "3.14.0",
      executable: "/python",
      prefix: "/python-env",
      virtualEnvironment: true,
      machine: "arm64",
      packages: { mlx: "0.32.0", "mlx-lm": "0.31.3" },
      training: { ok: true },
      ggufConversion: { ok: false, reason: "Not installed" },
    },
  },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

async function choose(container: HTMLElement, label: string, value: string) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () =>
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent?.trim() === value,
  );
  assert.ok(option, `missing ${value} option`);
  await act(async () =>
    option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
}

async function typeInto(element: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}

test("Train form exposes DT-LoRA stable rank and submits it; blank stays plain LoRA (row 2003)", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/tmp/examples.jsonl" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") {
      return { ok: true, validation: { ok: true, format: "text", examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 4 } };
    }
    return { ok: true };
  };
  const start = async () => {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    await act(async () => button.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const started = calls.filter((request) => request.op === "startTraining");
    return started[started.length - 1] as Extract<TrainingRequest, { op: "startTraining" }>;
  };
  try {
    await act(async () => root.render(
      <PlatformProvider platform={platform}>
        <TrainNewJobCard models={[model]} state={state} call={call} />
      </PlatformProvider>,
    ));
    await choose(container, "Base model", "orvlet/base");
    const chooseDataset = container.querySelector<HTMLElement>('[data-testid="train-choose-dataset"]')!;
    await act(async () => chooseDataset.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const plain = await start();
    assert.equal(plain.hyperparameters.dtLora, undefined, "blank stable rank keeps plain LoRA");

    const rank = container.querySelector<HTMLInputElement>('[data-testid="train-dt-lora-stable-rank"]');
    assert.ok(rank, "the DT-LoRA stable-rank field is visible for SFT LoRA");
    await typeInto(rank, "4");
    const fraction = container.querySelector<HTMLInputElement>('[data-testid="train-dt-lora-stable-fraction"]');
    assert.ok(fraction, "the stable fraction appears once a rank is set");
    await typeInto(fraction, "0.6");
    const submitted = await start();
    assert.deepEqual(submitted.hyperparameters.dtLora, { stableRank: 4, stableFraction: 0.6 });

    const packing = container.querySelector<HTMLButtonElement>('[aria-label="Pack sequences"]')!;
    await act(async () => packing.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.equal(container.querySelector('[data-testid="train-dt-lora"]'), null, "DT-LoRA is hidden when sequence packing is on");
  } finally {
    await act(async () => root.unmount());
  }
});
