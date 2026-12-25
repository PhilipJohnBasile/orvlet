// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainAdapterBundleRow2639.test.tsx
// Row 2639 (specs/adapter-export-bundle-row-2639.md): Train → Adapters → Export bundle asks Main for a
// bundle in the folder the user picks; the training data is off unless the box is ticked.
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

function state(): TrainingStateView {
  return {
    addon: { managed: false, managedPath: "/training/python", assessment: { python: "3.14.6", packages: {}, training: { ok: true } } as never },
    jobs: [],
    adapters: [adapter("bundle-a")],
    converterAvailable: false,
    engineAvailable: true,
    modelsDirectory: "/models",
  };
}

async function render(call: (request: unknown) => Promise<unknown>, folder: string | null, view = state()) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { onSettingsChanged: () => () => {}, selectDirectory: async () => folder } as unknown as IPlatformService;
  const services = { settingService: { get: async () => ({}), update: async () => {} }, providerSettingsService: {} } as unknown as IServiceAccessor;
  await act(async () => root.render(
    <OrvletIntlProvider>
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TrainAdaptersCard state={view} models={[]} call={call as never} onReveal={() => {}} />
        </ServiceProvider>
      </PlatformProvider>
    </OrvletIntlProvider>,
  ));
  return { container, root };
}

const verification = { version: 1, device: "cpu", adapterLayers: 4, prompt: "p", promptSHA256: "a".repeat(64), answer: "four", answerTokens: 1, seconds: 2.5, logitsFinite: true };

test("Export bundle sends the chosen folder with the dataset off, then on when ticked, and reports the result", async () => {
  const calls: unknown[] = [];
  const { container, root } = await render(async (request) => {
    calls.push(request);
    const includeDataset = (request as { includeDataset: boolean }).includeDataset;
    return { ok: true, adapterBundle: { path: "/out/bundle-a.orvlet-bundle", files: 7, bytes: 2048, datasetIncluded: includeDataset, verification } };
  }, "/out");
  try {
    const exportButton = container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!;
    assert.ok(exportButton);
    assert.equal(exportButton.disabled, false);
    await act(async () => exportButton.click());
    assert.deepEqual(calls[0], { op: "exportAdapterBundle", adapterId: "bundle-a", outputDirectory: "/out", includeDataset: false, acknowledgeResearchOnly: false });
    assert.match(container.querySelector("[data-testid='train-adapter-bundle-note']")?.textContent ?? "", /bundle-a\.orvlet-bundle.*CPU.*training data is not included/su);

    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-dataset']")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!.click());
    assert.deepEqual(calls[1], { op: "exportAdapterBundle", adapterId: "bundle-a", outputDirectory: "/out", includeDataset: true, acknowledgeResearchOnly: false });
    assert.match(container.querySelector("[data-testid='train-adapter-bundle-note']")?.textContent ?? "", /The training data is included/u);

    // Row 2737: marking the export research-only reaches Main as the acknowledgement.
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-research-only']")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!.click());
    assert.deepEqual(calls[2], { op: "exportAdapterBundle", adapterId: "bundle-a", outputDirectory: "/out", includeDataset: true, acknowledgeResearchOnly: true });
  } finally {
    await act(async () => root.unmount());
  }
});

test("cancelling the folder picker sends nothing; a refused export shows Main's reason; the button needs the add-on", async () => {
  const none = await render(async () => assert.fail("no request without a folder"), null);
  try {
    await act(async () => none.container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!.click());
    assert.equal(none.container.querySelector("[data-testid='train-adapter-bundle-note']"), null);
  } finally {
    await act(async () => none.root.unmount());
  }
  const refused = await render(async () => ({ ok: false, error: "The adapter did not pass the CPU check: zero weights" }), "/out");
  try {
    await act(async () => refused.container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!.click());
    assert.match(refused.container.querySelector("[role='alert']")?.textContent ?? "", /did not pass the CPU check/u);
  } finally {
    await act(async () => refused.root.unmount());
  }
  const noAddon = await render(async () => ({ ok: true }), "/out", { ...state(), addon: { managed: false, managedPath: "/training/python" } });
  try {
    assert.equal(noAddon.container.querySelector<HTMLButtonElement>("[data-testid='train-adapter-bundle-export']")!.disabled, true);
  } finally {
    await act(async () => noAddon.root.unmount());
  }
});
