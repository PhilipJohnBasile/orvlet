import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type { IPlatformService, OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainShortlistDrafter } from "../src/settings/model-library/TrainShortlistDrafterRow1690.js";

const model = {
  id: "mlx-community/Qwen3-0.6B-bf16",
  name: "Qwen3 0.6B",
  source: "huggingface",
  format: "safetensors",
  path: "/models/qwen3",
  sizeBytes: 1024,
  kind: "chat",
  readiness: "ready",
} satisfies OrvletEngineModel;

const state = {
  addon: { managed: false, managedPath: "/data/training/python", assessment: { training: { ok: true } } },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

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

test("Train drafter submits a trainDrafter request the protocol schema accepts", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/data/prompts.jsonl" } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainShortlistDrafter state={state} models={[model]} call={call} />
        </PlatformProvider>,
      ),
    );
    const run = container.querySelector<HTMLButtonElement>('[data-testid="train-drafter-run"]')!;
    assert.equal(run.disabled, true);
    await choose("Drafter target model", "mlx-community/Qwen3-0.6B-bf16");
    await fill("Drafter name", "qwen3 drafter");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () => buttons.find((item) => item.textContent?.includes("Prompt file"))!.click());
    await fill("Shortlist rank", "64");
    await fill("Shortlist candidates", "96");
    await fill("Drafter training steps", "80");
    await fill("Shortlist training steps", "40");
    assert.equal(run.disabled, false);
    await fill("Shortlist candidates", "0");
    assert.equal(run.disabled, true);
    await fill("Shortlist candidates", "96");
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const sent = calls.at(-1)!;
    assert.deepEqual(sent, {
      op: "trainDrafter",
      model: "mlx-community/Qwen3-0.6B-bf16",
      name: "qwen3 drafter",
      datasetPath: "/data/prompts.jsonl",
      rank: 64,
      candidates: 96,
      denseSteps: 80,
      shortlistSteps: 40,
    });
    assert.equal(trainingRequestSchema.safeParse(sent).success, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Train drafter stays hidden until the training add-on is ready", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const notReady = { ...state, addon: { ...state.addon, assessment: { training: { ok: false } } } } as unknown as TrainingStateView;
  try {
    await act(async () => root.render(<TrainShortlistDrafter state={notReady} models={[model]} call={async () => ({ ok: true })} />));
    assert.equal(container.querySelector('[data-testid="train-shortlist-drafter"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
