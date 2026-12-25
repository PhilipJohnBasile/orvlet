import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingJob, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainNewJobCard } from "../src/settings/model-library/TrainNewJobCard.js";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";

// Row 1555 (specs/train-training-modes-row1555.md): the New fine-tune card exposes the adapter type
// and optimizer, sends them in the public request, and shows the exact model's admission result.

const model = { id: "orvlet/base", name: "Base", source: "orvlet", format: "mlx", path: "/models/base", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;
const state = {
  addon: { python: "/python", managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

async function choose(container: HTMLElement, label: string, value: string) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value);
  assert.ok(option, `missing ${value} option`);
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

function estimateFor(request: Extract<TrainingRequest, { op: "estimate" }>, refusal?: string): TrainingResult {
  const hp = request.hyperparameters;
  return {
    ok: true,
    estimate: {
      level: "fits",
      explanation: "test",
      requiredBytes: 4 * 1024 ** 3,
      qlora: false,
      trainableParameters: 2_000_000,
      fineTuneType: hp.fineTuneType,
      optimizer: hp.optimizer,
      admission: refusal ? { ok: false, code: "quantized-full", message: refusal } : { ok: true },
      table: [],
    },
  } as unknown as TrainingResult;
}

test("adapter type and optimizer reach the estimate and start requests, and a refused mode cannot start", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const refusal = "Full fine-tuning needs unquantized weights, and this model is 4-bit quantized. Choose LoRA or DoRA (QLoRA), or a 16-bit or 32-bit model.";
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") {
      return { ok: true, validation: { ok: true, format: "chat", examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 4 } } as unknown as TrainingResult;
    }
    if (request.op === "estimate") return estimateFor(request, request.hyperparameters.fineTuneType === "full" ? refusal : undefined);
    return { ok: true };
  };
  const platform = { selectFile: async () => "/tmp/rows.jsonl" } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainNewJobCard models={[model]} state={state} call={call} />
        </PlatformProvider>,
      ),
    );
    await choose(container, "Base model", "orvlet/base");
    await act(async () => container.querySelector<HTMLElement>('[data-testid="train-choose-dataset"]')!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await wait(0);
    const name = container.querySelector<HTMLInputElement>('[aria-label="Adapter name"]')!;
    assert.ok(name.value, "the dataset names the adapter");

    // Defaults are what every earlier job trained: LoRA with Adam.
    assert.match(container.querySelector('[data-testid="train-fine-tune-type"]')?.textContent ?? "", /LoRA/u);
    assert.match(container.querySelector('[data-testid="train-optimizer"]')?.textContent ?? "", /Adam/u);

    await choose(container, "Adapter type", "DoRA");
    await choose(container, "Optimizer", "AdamW");
    await wait(450);
    const estimate = [...calls].reverse().find((request) => request.op === "estimate");
    assert.ok(estimate && estimate.op === "estimate");
    assert.equal(estimate.hyperparameters.fineTuneType, "dora");
    assert.equal(estimate.hyperparameters.optimizer, "adamw");
    assert.match(container.querySelector('[data-testid="train-estimate"]')?.textContent ?? "", /DoRA · AdamW · about 2\.0M trainable parameters/u);
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    assert.equal(start.disabled, false);
    await act(async () => start.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await wait(0);
    const submitted = calls.find((request) => request.op === "startTraining");
    assert.ok(submitted && submitted.op === "startTraining");
    assert.equal(submitted.hyperparameters.fineTuneType, "dora");
    assert.equal(submitted.hyperparameters.optimizer, "adamw");
    assert.equal(submitted.hyperparameters.rank, 8);

    // Full fine-tuning: the exact model's refusal is shown and Start is disabled; adapter-only fields are hidden.
    await choose(container, "Adapter type", "Full fine-tuning");
    await wait(450);
    assert.match(container.querySelector('[data-testid="train-mode-refusal"]')?.textContent ?? "", /4-bit quantized/u);
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!.disabled, true);
    assert.equal(container.querySelector('[aria-label="LoRA rank"]'), null);
    assert.ok(container.querySelector('[data-testid="train-full-explanation"]'));

    // A stale combination (a saved DoRA setting with GRPO) is reported on its field, never sent.
    await choose(container, "Adapter type", "DoRA");
    await choose(container, "Training method", "Reward (GRPO)");
    assert.match(container.textContent ?? "", /fineTuneType: GRPO trains LoRA only/u);
    const before = calls.filter((request) => request.op === "startTraining").length;
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!.disabled, true);
    assert.equal(calls.filter((request) => request.op === "startTraining").length, before);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a job row shows the mode the worker counted, not the request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const job = {
    id: "full-a1", kind: "train", name: "full run", state: "completed", createdAt: 1, updatedAt: 2, attempt: 1,
    trainingMode: {
      fineTuneType: "full", optimizer: "muon", trainableParameters: 106_202_880, totalParameters: 134_861_376, trainableTensors: 252,
      trainableBytes: 424_811_520, adapterModules: 0, magnitudeModules: 0, trainedLayers: 30, quantizedBase: false, float32MasterWeights: true,
    },
  } as unknown as TrainingJob;
  try {
    await act(async () => root.render(<TrainJobsCard jobs={[job]} call={async () => ({ ok: true })} onReveal={() => {}} />));
    assert.match(
      container.querySelector('[data-testid="train-job-mode"]')?.textContent ?? "",
      /^Full fine-tuning · Muon · 106M of 135M parameters trainable \(79%\) · 30 layers trained in place$/u,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
