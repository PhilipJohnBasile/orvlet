import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema, type IPlatformService, type TrainingRequest, type TrainingResult, type TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainDiffusionAdapterCard } from "../src/settings/model-library/TrainDiffusionAdapterCard.js";
import { JOB_KIND_LABELS } from "../src/settings/model-library/trainShared.js";

const state = {
  addon: { managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: true,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

async function fill(container: HTMLElement, label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  assert.ok(input, `missing ${label} input`);
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("the image adapter card sends the chosen folders and bounded settings, and refuses invalid ones", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const picks = ["/models/sd15", "/data/emblems"];
  const platform = { selectDirectory: async () => picks.shift() ?? null } as unknown as IPlatformService;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainDiffusionAdapterCard state={state} call={call} />
        </PlatformProvider>,
      ),
    );
    const start = () => container.querySelector<HTMLButtonElement>('[data-testid="train-diffusion-start"]')!;
    assert.match(container.textContent ?? "", /Stable Diffusion 1\.x\/2\.x model .* or a local FLUX\.2 Klein/u, "the card names both supported bases");
    assert.equal(start().disabled, true);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-diffusion-model"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-diffusion-dataset"]')!.click());
    await fill(container, "Adapter name", "emblem style");
    await fill(container, "Training steps", "40");
    await fill(container, "Adapter rank", "4");
    assert.equal(start().disabled, false);

    await fill(container, "Training resolution", "100");
    assert.equal(start().disabled, true);
    assert.match(container.textContent ?? "", /multiple of 64/u);
    await fill(container, "Training resolution", "256");
    await fill(container, "Adapter rank", "65");
    assert.equal(start().disabled, true);
    await fill(container, "Adapter rank", "4");

    await act(async () => start().click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), {
      op: "trainDiffusionAdapter",
      modelPath: "/models/sd15",
      datasetPath: "/data/emblems",
      name: "emblem style",
      rank: 4,
      alpha: 4,
      steps: 40,
      resolution: 256,
      seed: 1,
    });
    assert.equal(trainingRequestSchema.safeParse(calls.at(-1)).success, true);
    assert.equal(JOB_KIND_LABELS.diffusion, "Image adapter");
  } finally {
    await act(async () => root.unmount());
  }
});
