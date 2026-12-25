import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingJob, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { canonicalPlanFromEstimate, planTraining, planTrainingJob, presetHyperparameters, trainingModelShape } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainNewJobCard } from "../src/settings/model-library/TrainNewJobCard.js";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";

// Rows 2811 and 2808 (specs/train-early-stopping-row-2811.md, specs/train-memory-time-plan-row-2808.md).

const GIB = 1024 ** 3;
const model = { id: "orvlet/base", name: "Base", source: "orvlet", format: "mlx", path: "/models/base", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;
const state = {
  addon: { python: "/python", managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const shape = trainingModelShape({ model_type: "qwen3", hidden_size: 4096, num_hidden_layers: 32, intermediate_size: 12288, vocab_size: 151_936, quantization: { bits: 4 } }, 5 * GIB)!;

test("the held-out loss curve has a legend and a Stopped early badge with the reason", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const job: TrainingJob = {
    id: "stopped-early", kind: "train", name: "early", state: "completed", createdAt: 1, updatedAt: 2, attempt: 1, iteration: 200, iterations: 600,
    hyperparameters: { ...presetHyperparameters("quick"), earlyStopPatience: 3 },
    trainLoss: [{ iteration: 1, loss: 2 }, { iteration: 100, loss: 1.2 }, { iteration: 200, loss: 0.9 }],
    validLoss: [{ iteration: 0, loss: 2.1 }, { iteration: 50, loss: 1.4 }, { iteration: 100, loss: 1.5 }, { iteration: 150, loss: 1.6 }, { iteration: 200, loss: 1.45 }],
    stopReason: "validationNoImprovement",
    earlyStop: { patience: 3, minDelta: 0, bestIteration: 50, bestValidLoss: 1.4, validationsSinceBest: 3 },
    detail: "Stopped early at iteration 200 of 600: held-out loss did not improve for 3 validations in a row. The best held-out loss was 1.400 at iteration 50. The adapter keeps every update applied up to the stop.",
  };
  try {
    await act(async () => root.render(<TrainJobsCard jobs={[job]} call={async () => ({ ok: true })} onReveal={() => {}} />));
    const legend = container.querySelector('[data-testid="train-loss-legend"]')?.textContent ?? "";
    assert.match(legend, /training/u);
    assert.match(legend, /held-out/u);
    const chart = container.querySelector('[data-testid="train-loss-chart"]')!;
    assert.equal(chart.querySelectorAll("polyline").length, 2, "training and held-out loss on one chart");
    assert.match(chart.getAttribute("aria-label") ?? "", /held-out loss from 2\.10 to 1\.45/u);
    const reason = container.querySelector('[data-testid="train-job-stop-reason"]')!;
    assert.equal(reason.getAttribute("data-stop-reason"), "validationNoImprovement");
    assert.match(reason.textContent ?? "", /Stopped early.*iteration 200 of 600.*best held-out loss was 1\.400 at iteration 50/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a finished planned job lists predicted against measured memory and time", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const plan = planTraining({ shape, hyperparameters: { ...presetHyperparameters("quick"), iterations: 100 }, totalMemoryBytes: 32 * GIB, meanExampleTokens: 200 });
  const job: TrainingJob = {
    id: "planned", kind: "train", name: "planned", state: "completed", createdAt: 1, updatedAt: 2, attempt: 1, iteration: 100, iterations: 100,
    // The job record saves the canonical shape (specs/model-studio-plan-row2808.md), converted from the estimate plan.
    plan: canonicalPlanFromEstimate(plan), peakMemoryBytes: Math.round(plan.predictedPeakMemoryBytes * 0.9),
    memoryProfile: { phases: { imports: 1, load: 2, dataset: 0.5, train: plan.predictedStepSeconds * 100 * 1.2, save: 0.3 } },
  };
  try {
    await act(async () => root.render(<TrainJobsCard jobs={[job]} call={async () => ({ ok: true })} onReveal={() => {}} />));
    const text = container.querySelector('[data-testid="train-job-memory-profile"]')?.textContent ?? "";
    assert.match(text, /Plan vs run, peak memory: predicted .+, measured .+ \(90%\)/u);
    assert.match(text, /Plan vs run, step time: predicted .+, measured .+ \(120%\)/u);
    assert.match(text, /Plan vs run, total time: predicted /u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Configure shows the Mac plan and the engine warning, and sends the dataset's mean length", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") {
      return { ok: true, validation: { ok: true, format: "chat", examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 4000, longestEstimatedTokens: 400 } } as unknown as TrainingResult;
    }
    if (request.op === "estimate") {
      const plan = canonicalPlanFromEstimate(planTraining({ shape, hyperparameters: request.hyperparameters, totalMemoryBytes: 24 * GIB, ...(request.meanExampleTokens ? { meanExampleTokens: request.meanExampleTokens } : {}), engine: { footprintBytes: 22 * GIB, model: "orvlet/running-chat" } }));
      return { ok: true, estimate: { level: "fits", explanation: "test", requiredBytes: plan.predictedPeakBytes, qlora: true, trainableParameters: 2_000_000, fineTuneType: "lora", optimizer: "adam", admission: { ok: true }, table: [], plan } } as unknown as TrainingResult;
    }
    if (request.op === "planTraining") {
      // The shipped plan area (TrainStudioPlan) reads this reply; reduced settings keep the job
      // fitting alone on a 24 GB Mac so the engine-conflict warning is the one that fires.
      const trainingPlan = planTrainingJob({
        shape,
        hyperparameters: { ...request.hyperparameters, batchSize: 2, maxSequenceLength: 512, gradientCheckpointing: true },
        totalMemoryBytes: 24 * GIB,
        engineFootprintBytes: 22 * GIB,
        engineModel: "orvlet/running-chat",
      });
      return { ok: true, trainingPlan } as unknown as TrainingResult;
    }
    return { ok: true };
  };
  const platform = { selectFile: async () => "/tmp/rows.jsonl" } as unknown as IPlatformService;
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainNewJobCard models={[model]} state={state} call={call} /></PlatformProvider>));
    assert.equal(container.querySelectorAll('[aria-label="Stop early after"]').length, 1);
    assert.equal(container.querySelectorAll('[aria-label="Early-stop minimum gain"]').length, 1);
    const trigger = container.querySelector<HTMLElement>('[aria-label="Base model"]')!;
    await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === "orvlet/base")!;
    await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => container.querySelector<HTMLElement>('[data-testid="train-choose-dataset"]')!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await wait(450);
    const estimate = [...calls].reverse().find((request) => request.op === "estimate");
    assert.ok(estimate && estimate.op === "estimate");
    assert.equal(estimate.meanExampleTokens, 200, "4,000 estimated tokens over 20 examples");
    const figures = container.querySelector('[data-testid="train-plan-summary"]')?.textContent ?? "";
    assert.match(figures, /Plan for this Mac: peak .+ · .+ per step · .+ in total \(rough default\)/u);
    assert.equal(container.querySelector('[data-testid="train-plan"]')?.getAttribute("data-fit"), "engine-conflict");
    assert.match(container.querySelector('[data-testid="train-plan-basis"]')?.textContent ?? "", /rough default speed.*Orvlet Engine is using 22\.0 GB for orvlet\/running-chat/u);
    const warning = container.querySelector('[data-testid="train-plan-warning"]')?.textContent ?? "";
    assert.match(warning, /will not fit alongside the running engine/u);
    assert.match(warning, /orvlet\/running-chat/u);
    await act(async () => container.querySelector<HTMLElement>('[data-testid="train-start"]')!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await wait(0);
    const started = calls.find((request) => request.op === "startTraining");
    assert.ok(started && started.op === "startTraining");
    assert.equal(started.meanExampleTokens, 200);
  } finally {
    await act(async () => root.unmount());
  }
});
