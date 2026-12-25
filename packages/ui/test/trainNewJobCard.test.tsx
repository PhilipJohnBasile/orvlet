import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  presetHyperparameters,
  type ExternalRetrainPlan,
  type IPlatformService,
  type TrainingJob,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainNewJobCard } from "../src/settings/model-library/TrainNewJobCard.js";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";
import { TrainTab } from "../src/settings/model-library/TrainTab.js";
import { TestProviders } from "./providerTestHarness.js";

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

function state(trainingReady = true): TrainingStateView {
  return {
    addon: {
      python: trainingReady ? "/python" : undefined,
      managed: false,
      managedPath: "/data/training/python",
      assessment: trainingReady
        ? {
            python: "3.14.0",
            executable: "/python",
            prefix: "/python-env",
            virtualEnvironment: true,
            machine: "arm64",
            packages: { mlx: "0.32.0", "mlx-lm": "0.31.3" },
            training: { ok: true },
            ggufConversion: { ok: false, reason: "Not installed" },
          }
        : undefined,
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

test("GRPO requires completion data and submits the selected bounded settings", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/tmp/answers.jsonl" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") {
      return {
        ok: true,
        validation: {
          ok: true,
          format: "completions",
          examples: 20,
          errors: [],
          errorCount: 0,
          preview: [],
          characters: 100,
          estimatedTokens: 25,
          longestEstimatedTokens: 4,
        },
      };
    }
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainNewJobCard models={[model]} state={state()} call={call} />
        </PlatformProvider>,
      ),
    );
    await choose(container, "Base model", "orvlet/base");
    const chooseDataset = container.querySelector<HTMLElement>(
      '[data-testid="train-choose-dataset"]',
    )!;
    await act(async () =>
      chooseDataset.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(
      container.querySelector('[data-testid="train-dataset-validation"]')?.getAttribute("data-ok"),
      "true",
    );

    await choose(container, "Training method", "Reward (GRPO)");
    assert.ok(container.querySelector('[data-testid="train-grpo-explanation"]'));
    assert.equal(
      (container.querySelector('[aria-label="GRPO group size"]') as HTMLInputElement).value,
      "4",
    );
    assert.equal(
      (container.querySelector('[aria-label="GRPO epochs"]') as HTMLInputElement).value,
      "2",
    );
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    assert.equal(start.disabled, false, "valid completion data and a selected model enable GRPO");
    assert.equal(start.textContent?.trim(), "Start GRPO");

    await choose(container, "Training method", "Preference (DPO)");
    assert.equal(start.disabled, true, "preference tuning cannot start from completion data");
    assert.match(container.textContent ?? "", /DPO requires preference data/u);

    await choose(container, "Training method", "Reward (GRPO)");
    await act(async () =>
      start.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const submitted = calls.find((request) => request.op === "startTraining");
    assert.ok(submitted && submitted.op === "startTraining");
    assert.equal(submitted.hyperparameters.method, "grpo");
    assert.equal(submitted.hyperparameters.grpoGroupSize, 4);
    assert.equal(submitted.datasetPath, "/tmp/answers.jsonl");
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 1431: decision training needs a prepared dataset and shows the provenance declaration", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { selectFile: async () => "/tmp/answers.jsonl" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    if (request.op === "validateDataset") {
      return { ok: true, validation: { ok: true, format: "completions", examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 4 } };
    }
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainNewJobCard models={[model]} state={state()} call={call} />
        </PlatformProvider>,
      ),
    );
    await choose(container, "Base model", "orvlet/base");
    const chooseDataset = container.querySelector<HTMLElement>('[data-testid="train-choose-dataset"]')!;
    await act(async () => chooseDataset.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    await choose(container, "Training method", "Decision (candidate scoring)");
    assert.ok(container.querySelector('[data-testid="train-decision-provenance"]'), "the provenance declaration is shown");
    assert.equal((container.querySelector('[aria-label="Decision Brier λ"]') as HTMLInputElement).value, "0.5");
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    assert.equal(start.textContent?.trim(), "Start decision training");
    assert.equal(start.disabled, true, "a single source file cannot start decision training");
    assert.match(container.textContent ?? "", /Decision training requires a prepared completions dataset/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("New fine-tune binds a plan by exact model and dataset hash and refuses a stale selection", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const plan: ExternalRetrainPlan = {
    format: "orvlet.external-retrain-plan", version: 1,
    id: "78073ef5-88bf-40e0-b631-aa62eb4709e7", decisionId: "78073ef5-88bf-40e0-b631-aa62eb4709e8",
    createdAt: 1, trainer: "local-fine-tune", incumbentArtifactId: "incumbent",
    lineId: model.id, candidateArtifactId: "candidate", candidateJobId: "candidate", dataScope: "reviewed",
    datasetSHA256: "d".repeat(64), evaluationSetSHA256: "e".repeat(64), evaluationSetVersion: "v2",
    metricName: "heldout-mean-token-loss", metricDirection: "lower",
    maxComputeSeconds: 600, tolerance: 0, requiresExplicitApproval: true,
  };
  let sha256 = plan.datasetSHA256;
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/tmp/answers.jsonl" } as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") return {
      ok: true,
      validation: { ok: true, format: "completions", sha256, examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 4 },
    };
    return { ok: true };
  };
  const lifecycle = { driftDecisions: [], stageRecords: [], evaluationRecords: [], classicalArtifacts: [], retrainPlans: [plan] };
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainNewJobCard models={[model]} state={{ ...state(), lifecycle }} call={call} /></PlatformProvider>));
    await choose(container, "Base model", "orvlet/base");
    const pick = container.querySelector<HTMLButtonElement>('[data-testid="train-choose-dataset"]')!;
    await act(async () => pick.click());
    assert.equal(container.querySelector("select"), null, "retrain plan uses custom Select, not native select");
    await choose(container, "Local retraining plan", `${plan.incumbentArtifactId} · ${plan.evaluationSetVersion} · ${plan.maxComputeSeconds} s`);
    sha256 = "f".repeat(64);
    await act(async () => pick.click());
    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    assert.equal(start.disabled, true);
    assert.match(container.textContent ?? "", /clear the plan before starting/u);
    sha256 = plan.datasetSHA256;
    await act(async () => pick.click());
    assert.equal(start.disabled, false);
    await act(async () => start.click());
    const started = calls.find((request) => request.op === "startTraining");
    assert.equal(started?.retrainPlanId, plan.id);
    assert.equal(started?.datasetPath, "/tmp/answers.jsonl");
  } finally {
    await act(async () => root.unmount());
  }
});

test("TrainTab waits for a working Python add-on before exposing the New job form", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let snapshot = state(false);
  const platform = {
    trainAndExport: async () => ({ ok: true, state: snapshot }),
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
    assert.equal(container.querySelector('[data-testid="train-new"]'), null);
    await act(async () => root.unmount());

    snapshot = state(true);
    const nextRoot = createRoot(container);
    await act(async () =>
      nextRoot.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(container.querySelector('[data-testid="train-new"]'));
    await act(async () => nextRoot.unmount());
  } finally {
    if (container.hasChildNodes()) container.replaceChildren();
  }
});

test("GRPO job rows display only aggregate training and validation rewards", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const job: TrainingJob = {
    id: "reward-a1",
    kind: "train",
    name: "reward run",
    state: "completed",
    createdAt: 1,
    updatedAt: 2,
    attempt: 1,
    hyperparameters: { ...presetHyperparameters("quick"), method: "grpo" },
    trainReward: 0.75,
    validReward: 0.5,
  };
  try {
    await act(async () =>
      root.render(
        <TrainJobsCard jobs={[job]} call={async () => ({ ok: true })} onReveal={() => {}} />,
      ),
    );
    const rewards = container.querySelector('[data-testid="train-grpo-reward"]');
    assert.match(rewards?.textContent ?? "", /train 0\.750 · validation 0\.500/u);
    assert.doesNotMatch(rewards?.textContent ?? "", /prompt|expected|completion/i);
  } finally {
    await act(async () => root.unmount());
  }
});
