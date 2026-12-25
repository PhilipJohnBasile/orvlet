// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainAdapterHotSwapRow1107.test.tsx
// Row 1107 (specs/orvlet-engine-lora-hot-swap-v153-row-1107.md): Train → Adapters attaches, swaps and
// detaches adapters through the existing engine load command, with no new persisted adapter state.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingAdapterView, TrainingStateView } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TrainAdaptersCard } from "../src/settings/model-library/TrainAdaptersCard.js";
import { testDom } from "./domGlobals.js";

function adapter(id: string): TrainingAdapterView {
  return {
    record: {
      format: "orvlet.adapter",
      version: 1,
      id,
      name: id,
      baseModel: "mlx-community/Qwen3-0.6B-4bit",
      datasetName: "codeword chat",
      datasetSHA256: "a".repeat(64),
      trainExamples: 20,
      validExamples: 4,
      hyperparameters: {
        method: "sft",
        sequencePacking: false,
        dpoBeta: 0.1,
        grpoGroupSize: 4,
        grpoTemperature: 0.7,
        grpoClipEpsilon: 0.2,
        grpoKlCoefficient: 0.04,
        grpoEpochs: 2,
        iterations: 100,
        batchSize: 4,
        learningRate: 0.0001,
        numLayers: 16,
        rank: 8,
        scale: 20,
        dropout: 0,
        maxSequenceLength: 2048,
        stepsPerEval: 50,
        validationBatches: 25,
        saveEvery: 50,
        gradientCheckpointing: false,
        maskPrompt: true,
        seed: 0,
      },
      iterations: 100,
      finalTrainLoss: 0.0003,
      finalValidLoss: 0.0005,
      peakMemoryBytes: null,
      trainedSeconds: null,
      tokensPerSecond: null,
      mlxLm: null,
      python: null,
      createdAt: 1,
      adapterSHA256: "e".repeat(64),
    },
    sizeBytes: 11_558_226,
    path: `/adapters/${id}`,
    evaluationReports: [],
  };
}

function state(engineAvailable: boolean): TrainingStateView {
  return {
    addon: { managed: false, managedPath: "/training/python" },
    jobs: [],
    adapters: [adapter("codeword-a"), adapter("codeword-b")],
    converterAvailable: false,
    engineAvailable,
    modelsDirectory: "/models",
  };
}

async function render(services: IServiceAccessor, view: TrainingStateView) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { onSettingsChanged: () => () => {} } as unknown as IPlatformService;
  await act(async () => root.render(
    <OrvletIntlProvider>
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TrainAdaptersCard state={view} models={[]} call={async () => ({ ok: true })} onReveal={() => {}} />
        </ServiceProvider>
      </PlatformProvider>
    </OrvletIntlProvider>,
  ));
  return { container, root };
}

function button(container: HTMLElement, adapterId: string, testId: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`[data-adapter-id='${adapterId}'] [data-testid='${testId}']`);
  assert.ok(found, `${testId} on ${adapterId}`);
  return found;
}

test("Try in engine and Use base model attach, swap and detach through the engine load command only", async () => {
  const loads: unknown[][] = [];
  const settingUpdates: unknown[] = [];
  const services = {
    settingService: { get: async () => ({}), update: async (patch: unknown) => void settingUpdates.push(patch) },
    providerSettingsService: {
      loadOrvletEngineModel: async (...args: unknown[]) => {
        loads.push(args);
        return {};
      },
    },
  } as unknown as IServiceAccessor;
  const { container, root } = await render(services, state(true));
  try {
    await act(async () => button(container, "codeword-a", "train-adapter-try").click());
    assert.match(container.textContent ?? "", /Loaded mlx-community\/Qwen3-0\.6B-4bit with this adapter/u);
    await act(async () => button(container, "codeword-b", "train-adapter-try").click());
    await act(async () => button(container, "codeword-b", "train-adapter-base").click());
    assert.match(container.textContent ?? "", /Loaded mlx-community\/Qwen3-0\.6B-4bit without an adapter\./u);
    assert.deepEqual(loads, [
      ["mlx-community/Qwen3-0.6B-4bit", undefined, { adapter: "codeword-a" }],
      ["mlx-community/Qwen3-0.6B-4bit", undefined, { adapter: "codeword-b" }],
      ["mlx-community/Qwen3-0.6B-4bit"],
    ]);
    assert.deepEqual(settingUpdates, [], "adapter changes persist no settings");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Use base model is unavailable without the engine and reports a refused load", async () => {
  const unavailable = await render({
    settingService: { get: async () => ({}), update: async () => {} },
    providerSettingsService: { loadOrvletEngineModel: async () => assert.fail("no load without the engine") },
  } as unknown as IServiceAccessor, state(false));
  try {
    assert.equal(button(unavailable.container, "codeword-a", "train-adapter-base").disabled, true);
    assert.equal(button(unavailable.container, "codeword-a", "train-adapter-try").disabled, true);
  } finally {
    await act(async () => unavailable.root.unmount());
  }

  const refused = await render({
    settingService: { get: async () => ({}), update: async () => {} },
    providerSettingsService: {
      loadOrvletEngineModel: async () => {
        throw new Error("The adapter 'codeword-b' changed after training (its checksum does not match its record).");
      },
    },
  } as unknown as IServiceAccessor, state(true));
  try {
    await act(async () => button(refused.container, "codeword-b", "train-adapter-try").click());
    assert.match(refused.container.querySelector("[role='alert']")?.textContent ?? "", /changed after training/u);
    const base = button(refused.container, "codeword-b", "train-adapter-base");
    assert.equal(base.disabled, false, "the row can be used again after a refused change");
  } finally {
    await act(async () => refused.root.unmount());
  }
});
