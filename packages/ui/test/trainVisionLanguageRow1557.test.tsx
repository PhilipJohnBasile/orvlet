import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { type IPlatformService, type TrainingJob, type TrainingRequest, type TrainingResult, type TrainingStateView } from "@orvlet/shared";
import { TestProviders } from "./providerTestHarness.js";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";
import { TrainTab } from "../src/settings/model-library/TrainTab.js";

const model = { id: "mlx-community/Qwen3-VL-2B-Instruct-4bit", name: "Qwen3-VL", source: "orvlet", format: "mlx", path: "/models/vl", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;

function state(visionLanguage: { ok: boolean; reason?: string }, jobs: TrainingJob[] = []): TrainingStateView {
  return {
    addon: {
      python: "/python",
      managed: false,
      managedPath: "/data/training/python",
      assessment: {
        python: "3.14.0",
        executable: "/python",
        packages: { mlx: "0.32.0", "mlx-lm": "0.31.3" },
        training: { ok: true },
        ggufConversion: { ok: false, reason: "Not installed" },
        visionLanguage,
      },
    },
    jobs,
    adapters: [],
    converterAvailable: false,
    engineAvailable: false,
    modelsDirectory: "/models",
  } as unknown as TrainingStateView;
}

async function choose(container: HTMLElement, label: string, value: string) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value);
  assert.ok(option, `missing ${value} option`);
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

const click = (element: Element) => act(async () => element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));

test("the Train tab starts a vision-language job from a model, a dataset folder and bounded settings", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = {
    selectDirectory: async () => "/data/colors",
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      calls.push(request);
      return { ok: true, state: state({ ok: true }) };
    },
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-vlm-start"]')!;
    assert.ok(start, "the card is shown when the add-on is ready");
    assert.equal(start.disabled, true, "nothing chosen yet");
    await choose(container, "Vision-language model", model.id);
    await click(container.querySelector('[data-testid="train-vlm-choose"]')!);
    assert.equal(start.disabled, false);
    const iterations = container.querySelector<HTMLInputElement>('[aria-label="Vision-language iterations"]')!;
    assert.equal(iterations.value, "120", "frozen default");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(iterations, "0");
      iterations.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.equal(start.disabled, true, "out-of-range iterations cannot start");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(iterations, "60");
      iterations.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await click(start);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const submitted = calls.find((request) => request.op === "startVisionLanguageTraining");
    assert.ok(submitted && submitted.op === "startVisionLanguageTraining");
    assert.equal(submitted.model, model.id);
    assert.equal(submitted.datasetDirectory, "/data/colors");
    assert.equal(submitted.hyperparameters.iterations, 60);
    assert.equal(submitted.replayResponses, "base-model");
    assert.equal(submitted.hyperparameters.targetModules, null, "vision tower and projector are never requested");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an interpreter without mlx-vlm shows why and cannot start", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = {
    selectDirectory: async () => "/data/colors",
    trainAndExport: async () => ({ ok: true, state: state({ ok: false, reason: "This Python has no mlx-vlm." }) }),
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(container.querySelector('[data-testid="train-vlm-unavailable"]')?.textContent ?? "", /no mlx-vlm/u);
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-vlm-start"]')!.disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a vision-language job row shows progress, Stop, Resume and the evaluation with raw counts", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const summary = (imageCorrect: number) => ({
    imageExamples: 18, imageCorrect, imageAccuracy: imageCorrect / 18, controlExamples: 18, controlCorrect: 0, controlAccuracy: 0,
    textExamples: 12, textCorrect: 11, textAccuracy: 11 / 12, textMeanNll: 0.3,
  });
  const base: TrainingJob = { id: "colors-a1", kind: "vlm", name: "colors", state: "running", createdAt: 1, updatedAt: 1, attempt: 1, baseModel: model.id, iteration: 30, iterations: 120 };
  const done: TrainingJob = {
    ...base,
    id: "colors-a3",
    state: "completed",
    iteration: 120,
    visionLanguage: {
      passed: false,
      modelType: "qwen3_vl",
      base: summary(0),
      adapter: summary(2),
      checks: { imageAccuracyGain: false, counterfactualGap: false, textAccuracyDrop: true, textNllRise: true },
      completedIterations: 120,
      requestedIterations: 120,
      reportPath: "/r.json",
    },
  };
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <TrainJobsCard jobs={[base, { ...base, id: "colors-a2", state: "stopped" }, done]} call={call} onReveal={() => {}} />,
      ),
    );
    const rows = [...container.querySelectorAll('[data-testid="train-job"]')];
    assert.match(rows[0]!.textContent ?? "", /Vision-language adapter/u);
    assert.match(rows[0]!.textContent ?? "", /Iteration 30 of 120/u);
    assert.equal(rows[0]!.querySelector('[data-testid="train-job-pause"]'), null, "the worker has no checkpoints, so no Pause");
    assert.ok(rows[0]!.querySelector('[data-testid="train-job-stop"]'));
    const resume = rows[1]!.querySelector<HTMLElement>('[data-testid="train-job-resume"]');
    assert.ok(resume, "a stopped vision-language job can be restarted");
    await click(resume);
    assert.deepEqual(calls, [{ op: "resume", jobId: "colors-a2" }]);
    const evaluation = rows[2]!.querySelector('[data-testid="train-vlm-evaluation"]');
    assert.equal(evaluation?.getAttribute("data-passed"), "false");
    assert.match(evaluation?.textContent ?? "", /Evaluation not passed/u);
    assert.match(evaluation?.textContent ?? "", /base 0\/18 \(0%\) → adapter 2\/18 \(11%\)/u);
    assert.match(evaluation?.textContent ?? "", /base 11\/12 → adapter 11\/12/u);
  } finally {
    await act(async () => root.unmount());
  }
});
