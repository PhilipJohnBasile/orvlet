import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { type IPlatformService, type TrainingJob, type TrainingRequest, type TrainingResult, type TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";
import { TrainVisionLanguageCard } from "../src/settings/model-library/TrainVisionLanguageCard.js";

// Row 1635 (specs/train-vlm-grpo-row-1635.md): the vision-language card's GRPO method and the GRPO job summary.
const model = { id: "mlx-community/SmolVLM2-500M-Video-Instruct-mlx", name: "SmolVLM2", source: "orvlet", format: "mlx", path: "/models/smolvlm", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;

function state(): TrainingStateView {
  return {
    addon: {
      python: "/python",
      managed: false,
      managedPath: "/data/training/python",
      assessment: {
        python: "3.14.0",
        executable: "/python",
        packages: { mlx: "0.32.0", "mlx-lm": "0.31.3", "mlx-vlm": "0.6.13" },
        training: { ok: true },
        ggufConversion: { ok: false, reason: "Not installed" },
        visionLanguage: { ok: true },
      },
    },
    jobs: [],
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

test("choosing GRPO switches to GRPO defaults and starts a GRPO vision-language job", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectDirectory: async () => "/data/counting" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true, state: state() };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainVisionLanguageCard models={[model] as never} state={state()} call={call} />
        </PlatformProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(container.querySelector('[data-testid="train-vlm-grpo-help"]'), null, "supervised is the default method");
    await choose(container, "Vision-language training method", "GRPO (image questions with verifiable answers)");
    assert.match(container.querySelector('[data-testid="train-vlm-grpo-help"]')?.textContent ?? "", /exact answer, regular expression, JSON check or your reward script/u);
    const iterations = container.querySelector<HTMLInputElement>('[aria-label="Vision-language iterations"]')!;
    assert.equal(iterations.value, "30", "GRPO default iterations");
    await choose(container, "Vision-language model", model.id);
    await click(container.querySelector('[data-testid="train-vlm-choose"]')!);
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-vlm-start"]')!;
    assert.equal(start.disabled, false);
    const script = container.querySelector<HTMLInputElement>('[data-testid="train-vlm-reward-script"]')!;
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(script, value);
        script.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
    await type("../reward.py");
    assert.equal(start.disabled, true, "a reward script outside the dataset folder cannot start");
    await type("reward.py");
    assert.equal(start.disabled, false);
    assert.match(container.querySelector('[data-testid="train-vlm-reward-script-note"]')?.textContent ?? "", /network access denied/u);
    await click(start);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const submitted = calls.find((request) => request.op === "startVisionLanguageGrpoTraining");
    assert.ok(submitted && submitted.op === "startVisionLanguageGrpoTraining");
    assert.equal(submitted.datasetDirectory, "/data/counting");
    assert.equal(submitted.hyperparameters.groupSize, 4);
    assert.equal(submitted.hyperparameters.iterations, 30);
    assert.equal(submitted.rewardScript, "reward.py");
    assert.equal(calls.some((request) => request.op === "startVisionLanguageTraining"), false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a GRPO job row shows held-out reward counts and the reloaded adapter's chat answer", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const done: TrainingJob = {
    id: "counting-a1", kind: "vlm", name: "counting", state: "completed", createdAt: 1, updatedAt: 1, attempt: 1, baseModel: model.id, iteration: 30, iterations: 30,
    visionLanguageGrpo: {
      passed: true,
      modelType: "smolvlm",
      base: { examples: 30, rewardSum: 6, meanReward: 0.2 },
      adapter: { examples: 30, rewardSum: 15, meanReward: 0.5 },
      checks: { heldOutRewardGain: true, chatAnswered: true, allIterationsCompleted: true, appliedUpdates: true },
      appliedUpdates: 28,
      chatAnswer: "3",
      chatCorrect: true,
      completedIterations: 30,
      requestedIterations: 30,
      reportPath: "/r.json",
    },
  };
  try {
    await act(async () => root.render(<TrainJobsCard jobs={[done]} call={async () => ({ ok: true })} onReveal={() => {}} />));
    const evaluation = container.querySelector('[data-testid="train-vlm-grpo-evaluation"]');
    assert.equal(evaluation?.getAttribute("data-passed"), "true");
    assert.match(evaluation?.textContent ?? "", /base 6\/30 \(20%\) → adapter 15\/30 \(50%\)/u);
    assert.match(evaluation?.textContent ?? "", /28 updates/u);
    assert.match(evaluation?.textContent ?? "", /“3” \(correct\)/u);
    assert.equal(container.querySelector('[data-testid="train-vlm-evaluation"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
