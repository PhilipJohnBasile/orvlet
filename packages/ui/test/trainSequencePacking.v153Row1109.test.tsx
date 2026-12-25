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

test("SFT exposes opt-in packing and submits the user's packed-row choice", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/tmp/examples.jsonl" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "validateDataset") {
      return {
        ok: true,
        validation: {
          ok: true,
          format: "text",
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
          <TrainNewJobCard models={[model]} state={state} call={call} />
        </PlatformProvider>,
      ),
    );
    await choose(container, "Base model", "orvlet/base");
    const chooseDataset = container.querySelector<HTMLElement>('[data-testid="train-choose-dataset"]')!;
    await act(async () => chooseDataset.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const packing = container.querySelector<HTMLButtonElement>('[aria-label="Pack sequences"]');
    assert.ok(packing, "the SFT packing switch is visible");
    assert.equal(packing.getAttribute("aria-checked"), "false", "unsupported model families do not fail by default");
    await act(async () => packing.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.equal(packing.getAttribute("aria-checked"), "true");

    const start = container.querySelector<HTMLButtonElement>('[data-testid="train-start"]')!;
    assert.equal(start.disabled, false);
    await act(async () => start.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const submitted = calls.find((request) => request.op === "startTraining");
    assert.ok(submitted && submitted.op === "startTraining");
    assert.equal(submitted.hyperparameters.sequencePacking, true);
    assert.equal(submitted.hyperparameters.method, "sft");
  } finally {
    await act(async () => root.unmount());
  }
});
