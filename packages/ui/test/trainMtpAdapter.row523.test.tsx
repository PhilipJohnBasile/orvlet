// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainMtpAdapter.row523.test.tsx
// Row 523 (specs/train-mtp-adapters.md, "Train and export product path"): the Train view starts an MTP-head
// adapter job through the Train and export request path and loads a recorded MTP adapter with its base and an
// MTP depth through the existing engine load command.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingStateView } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TrainMtpAdapterStart, TrainMtpAdaptersCard } from "../src/settings/model-library/TrainMtpAdapterRow523.js";
import { testDom } from "./domGlobals.js";

const record = {
  format: "orvlet.mtp-adapter-record" as const,
  version: 1 as const,
  id: "mtp-head-a1b2c3",
  name: "mtp-head",
  baseModel: "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed",
  datasetName: "Prepared x",
  preparedManifestSHA256: "a".repeat(64),
  weightsSHA256: "b".repeat(64),
  baseCheckpointSHA256: "c".repeat(64),
  tokenizerSHA256: "d".repeat(64),
  targets: ["mtp.fc" as const],
  rank: 8,
  iterations: 100,
  trainableParameters: 122880,
  finalTrainLoss: 0.71,
  finalValidLoss: null,
  createdAt: 1,
};

const view: TrainingStateView = {
  addon: { managed: false, managedPath: "/training/python" },
  jobs: [],
  adapters: [],
  mtpAdapters: [{ record, path: "/adapters/mtp-head-a1b2c3", sizeBytes: 245_942 }],
  converterAvailable: false,
  engineAvailable: true,
  modelsDirectory: "/models",
};

async function render(services: IServiceAccessor, element: React.ReactElement) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { onSettingsChanged: () => () => {} } as unknown as IPlatformService;
  await act(async () => root.render(
    <OrvletIntlProvider>
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>{element}</ServiceProvider>
      </PlatformProvider>
    </OrvletIntlProvider>,
  ));
  return { container, root };
}

test("Load with MTP loads the base with mtpDepth 2 and the recorded MTP adapter", async () => {
  const loads: unknown[][] = [];
  const services = {
    providerSettingsService: { loadOrvletEngineModel: async (...args: unknown[]) => void loads.push(args) },
  } as unknown as IServiceAccessor;
  const { container, root } = await render(services, <TrainMtpAdaptersCard state={view} call={async () => ({ ok: true })} />);
  try {
    assert.match(container.textContent ?? "", /MTP head adapters/u);
    assert.match(container.textContent ?? "", /mtp\.fc · rank 8 · 100 iterations · 122,880 trainable parameters/u);
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='train-mtp-adapter-load']")!.click());
    assert.deepEqual(loads, [["Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed", undefined, { mtpDepth: 2, mtpAdapter: "mtp-head-a1b2c3" }]]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Start sends startMtpAdapterTraining with the prepared dataset and needs one", async () => {
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest) => {
    calls.push(request);
    return { ok: true };
  };
  const prepared = { id: "047ab4ab-4fa7-4c49-bb1e-401ea8f67240", manifestSHA256: "e".repeat(64), format: "completions" as const, counts: { train: 100, valid: 16, test: 16 } };
  const services = {} as unknown as IServiceAccessor;
  const without = await render(services, <TrainMtpAdapterStart model={record.baseModel} prepared={undefined} name="head" disabled={false} call={call} />);
  try {
    assert.equal(without.container.querySelector<HTMLButtonElement>("[data-testid='train-mtp-start-button']")!.disabled, true);
  } finally {
    await act(async () => without.root.unmount());
  }
  const ready = await render(services, <TrainMtpAdapterStart model={record.baseModel} prepared={prepared} name="head" disabled={false} call={call} />);
  try {
    const startButton = ready.container.querySelector<HTMLButtonElement>("[data-testid='train-mtp-start-button']")!;
    assert.equal(startButton.disabled, false);
    await act(async () => startButton.click());
    assert.equal(calls.length, 1);
    const request = calls[0] as Extract<TrainingRequest, { op: "startMtpAdapterTraining" }>;
    assert.equal(request.op, "startMtpAdapterTraining");
    assert.equal(request.preparedDatasetId, prepared.id);
    assert.equal(request.hyperparameters.iterations, 100);
    assert.equal(request.hyperparameters.rank, 8);
  } finally {
    await act(async () => ready.root.unmount());
  }
});
