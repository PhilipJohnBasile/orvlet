import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IServiceAccessor, ProviderSettingsView } from "@orvlet/services";
import { createFileService, createProviderRuntime } from "@orvlet/services/node";
import type { IPlatformService } from "@orvlet/shared";
import { parseProviderConfig, serializeProviderModelMetadataFile, type ModelId } from "@orvlet/provider";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { projectProviderSettingsViewToFormProviders } from "../src/lib/providerSettingsFormProjection.js";
import { ProviderModelMetadataTransferDialog } from "../src/settings/model-provider-section/ProviderModelMetadataTransferDialog.js";
import { testDom } from "./domGlobals.js";

import type { ProviderModelMetadataEntry } from "@orvlet/provider";
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";
import {
  buildProviderModelMetadataExportEntries,
  buildProviderModelMetadataPreview,
} from "../src/settings/model-provider-section/ProviderModelMetadataTransferModel.js";

function formModel(
  modelId: string,
  config: ProviderSettingsFormModel["config"],
): ProviderSettingsFormModel {
  return {
    kind: "candidate",
    modelId,
    builtin: false,
    personalConfig: {},
    config,
    hasPersonalConfig: true,
    executable: true,
    selectable: true,
  };
}

test("preview contains only exact-ID models with changed supported fields", () => {
  const models = [
    formModel("chat-a", {
      properties: {
        contextWindow: 16_384,
        price: { inputPerMillion: 1 },
        inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
        outputFormat: { supportsText: true },
      },
      optionSpecs: { maxOutputTokens: { max: 4_096 } },
    }),
    formModel("chat-b", {
      properties: { contextWindow: 32_768 },
    }),
  ];
  const sourceModels: ProviderModelMetadataEntry[] = [
    {
      modelId: "chat-a",
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      price: { inputPerMillion: 1, outputPerMillion: 4 },
      inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: true },
      outputFormat: { supportsText: true },
    },
    { modelId: "chat-b", contextWindow: 32_768 },
    { modelId: "chat-not-configured", contextWindow: 65_536 },
  ];

  const preview = buildProviderModelMetadataPreview(models, sourceModels);

  assert.equal(preview.matchedCount, 2);
  assert.deepEqual(preview.unmatchedModelIds, ["chat-not-configured"]);
  assert.deepEqual(preview.entries, [
    {
      modelId: "chat-a",
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      price: { outputPerMillion: 4 },
      inputFormat: { supportsImage: true, supportsPdf: true },
    },
  ]);
  assert.deepEqual(
    preview.rows[0]?.fields.map((field) => field.field),
    ["Context window", "Maximum output", "Output price", "Image input", "PDF input"],
  );
});

test("export projection skips unset values and excludes unsupported metadata", () => {
  const entries = buildProviderModelMetadataExportEntries([
    formModel("chat-with-unset-limits", {
      properties: {
        contextWindow: null,
        price: null,
        inputFormat: {
          supportsText: true,
          supportsImage: null,
          supportsVideo: null,
          supportsAudio: true,
          supportsPdf: null,
        },
        outputFormat: { supportsText: true },
      },
      optionSpecs: { maxOutputTokens: { max: null } },
    }),
    formModel("chat-with-known-false-capabilities", {
      properties: {
        inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
      },
    }),
  ]);

  assert.deepEqual(entries, [
    {
      modelId: "chat-with-unset-limits",
      outputFormat: { supportsText: true },
    },
    {
      modelId: "chat-with-known-false-capabilities",
      inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
  ]);
});

test("preview treats null current modalities as unset when comparing imported facts", () => {
  const preview = buildProviderModelMetadataPreview(
    [
      formModel("chat-with-null-capabilities", {
        properties: {
          inputFormat: { supportsImage: null, supportsVideo: null, supportsPdf: null },
        },
      }),
    ],
    [{ modelId: "chat-with-null-capabilities", inputFormat: { supportsImage: true } }],
  );

  assert.deepEqual(preview.entries, [
    { modelId: "chat-with-null-capabilities", inputFormat: { supportsImage: true } },
  ]);
  assert.deepEqual(preview.rows[0]?.fields, [
    { field: "Image input", current: undefined, imported: true },
  ]);
});


function TransferHarness({ view, providerId, onApply }: {
  view: ProviderSettingsView;
  providerId: string;
  onApply: React.ComponentProps<typeof ProviderModelMetadataTransferDialog>["onApply"];
}) {
  const [open, setOpen] = useState(true);
  const provider = projectProviderSettingsViewToFormProviders(view)
    .find((item) => item.providerId === providerId);
  assert.ok(provider);
  return <ProviderModelMetadataTransferDialog
    providerId={providerId} providerName={provider.providerName ?? providerId}
    models={provider.models} settingsRevision={view.revision}
    open={open} onOpenChange={setOpen} onApply={onApply}
  />;
}

async function settleTransfer() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

function transferButton(name: string) {
  const button = testDom.window.document.querySelector<HTMLButtonElement>(
    `[data-testid="provider-model-metadata-${name}"]`,
  );
  assert.ok(button);
  return button;
}

async function createMountedTransferFixture(pauseInitialRead = false) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row159-mounted-"));
  const personalFilePath = join(dir, "provider-config.json");
  const metadataPath = join(dir, "chosen-metadata.json");
  const runtime = createProviderRuntime({
    orvletBuiltinFilePath: fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url)),
    orvletBuiltinActiveFilePath: join(dir, "builtin-active.json"),
    personalFilePath, personalPollingIntervalMs: false, watch: false,
  });
  const fileService = createFileService();
  let releaseRead!: () => void;
  let signalRead!: () => void;
  const reading = new Promise<void>((resolve) => { signalRead = resolve; });
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  let pauseNextRead = pauseInitialRead;
  const readFileRange = fileService.readFileRange.bind(fileService);
  // Timing control delegates all actual bytes and validation to the public Local Host file service.
  const controlledFileService = new Proxy(fileService, {
    get(target, property, receiver) {
      if (property !== "readFileRange") return Reflect.get(target, property, receiver);
      return async (...args: Parameters<typeof readFileRange>) => {
        if (pauseNextRead) {
          pauseNextRead = false;
          signalRead();
          await readGate;
        }
        return readFileRange(...args);
      };
    },
  });
  const services = { fileService: controlledFileService } as unknown as IServiceAccessor;
  let selectedFiles = 0;
  const platform = { selectFile: async () => { selectedFiles += 1; return metadataPath; } } as unknown as IPlatformService;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root: Root = createRoot(container);
  const appliedRevisions: number[] = [];
  const settlements: Promise<unknown>[] = [];
  await runtime.start();
  const { providerId } = await runtime.providerSettings.createPersonalProvider({
    providerName: "Mounted transfer fixture",
    initialConfig: parseProviderConfig({ api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18080/v1" } }),
  });
  const modelId = "previewed-chat" as ModelId;
  const addedModelId = "initially-unmatched-chat" as ModelId;
  const original = await runtime.providerSettings.addPersonalModel(providerId, modelId, {
    properties: { contextWindow: 8_192 },
  });
  await writeFile(metadataPath, serializeProviderModelMetadataFile({
    providerId: "file-source", providerName: "Selected fixture",
    models: [{ modelId, contextWindow: 32_768 }, { modelId: addedModelId, contextWindow: 65_536 }],
  }));
  const onApply = (entries: readonly ProviderModelMetadataEntry[], basedOnRevision: number) => {
    appliedRevisions.push(basedOnRevision);
    const promise = runtime.providerSettings.applyProviderModelMetadata({ providerId, entries, basedOnRevision });
    settlements.push(promise);
    return promise;
  };
  const mount = async (view: ProviderSettingsView) => {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <PlatformProvider platform={platform}>
          <TransferHarness view={view} providerId={providerId} onApply={onApply} />
        </PlatformProvider>
      </ServiceProvider>,
    ));
  };
  const waitForRead = async () => {
    for (let attempt = 0; attempt < 100 && transferButton("import").disabled; attempt += 1) {
      await settleTransfer();
    }
    assert.equal(transferButton("import").disabled, false, "the controlled real file read settled");
  };
  await mount(original);
  return {
    runtime, providerId, modelId, addedModelId, original, mount, reading, releaseRead,
    appliedRevisions, selectedFiles: () => selectedFiles,
    configText: () => readFile(personalFilePath, "utf8"),
    async choose() { await act(async () => transferButton("import").click()); },
    async chooseAndRead() { await this.choose(); await waitForRead(); },
    waitForRead,
    async apply() {
      await act(async () => transferButton("apply").click());
      await Promise.allSettled(settlements);
      await settleTransfer();
    },
    async addModel() {
      return runtime.providerSettings.addPersonalModel(providerId, addedModelId, {
        properties: { contextWindow: 16_384 },
      });
    },
    async dispose() {
      releaseRead();
      await act(async () => root.unmount());
      container.remove();
      await fileService.disposeAllAndWait();
      runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function assertStaleTransfer() {
  assert.equal(Boolean(testDom.window.document.querySelector('[data-testid="provider-model-metadata-preview"]')), false,
    "a changed target must not silently recompute a usable preview");
  assert.equal(transferButton("apply").disabled, true);
  assert.match(testDom.window.document.querySelector('[role="alert"]')?.textContent ?? "", /changed|revision|preview again|choose.*again/iu);
}

function projectedModel(view: ProviderSettingsView, providerId: string, modelId: string) {
  return projectProviderSettingsViewToFormProviders(view).find((item) => item.providerId === providerId)
    ?.models.find((model) => model.modelId === modelId);
}

test("mounted transfer refuses same-provider revision and membership changes, then allows a fresh explicit preview", async () => {
  const fixture = await createMountedTransferFixture();
  try {
    const beforePreview = await fixture.configText();
    assert.equal(fixture.selectedFiles(), 0, "the picker is admitted only by explicit Choose");
    await fixture.chooseAndRead();
    const preview = testDom.window.document.querySelector('[data-testid="provider-model-metadata-preview"]');
    assert.ok(preview, "the actual dialog reads and parses the chosen file before Apply");
    assert.match(preview.textContent ?? "", /1 exact model ID matches/u);
    assert.match(preview.textContent ?? "", /1 file models are unmatched/u);
    assert.equal(transferButton("apply").disabled, false);
    assert.equal(fixture.appliedRevisions.length, 0, "file selection and preview never admit a provider mutation");
    assert.equal(await fixture.configText(), beforePreview);
    const changed = await fixture.addModel();
    assert.notEqual(changed.revision, fixture.original.revision);
    const beforeStaleApply = await fixture.configText();
    await fixture.mount(changed);
    await fixture.apply();
    const afterApply = await fixture.configText();
    const finalView = await fixture.runtime.providerSettings.getView();
    console.log(JSON.stringify({
      row: 159, actualMountedDialog: true, actualPublicFileAndProviderServices: true,
      sameProvider: true, previewRevision: fixture.original.revision, currentRevision: changed.revision,
      selectedFiles: fixture.selectedFiles(), previewBeforeApplyWrote: false,
      appliedRevisions: fixture.appliedRevisions, staleApplyWrote: afterApply !== beforeStaleApply,
      resultingRevision: finalView.revision,
    }));
    assert.equal(afterApply, beforeStaleApply, "a stale preview cannot silently rebase onto a new revision");
    assert.equal(finalView.revision, changed.revision);
    assert.equal(projectedModel(finalView, fixture.providerId, fixture.addedModelId)?.config.properties?.contextWindow, 16_384);
    assertStaleTransfer();

    await fixture.chooseAndRead();
    const freshPreview = testDom.window.document.querySelector('[data-testid="provider-model-metadata-preview"]');
    assert.match(freshPreview?.textContent ?? "", /2 exact model ID matches/u);
    assert.equal(await fixture.configText(), beforeStaleApply, "fresh preview still has no write");
    await fixture.apply();
    const freshView = await fixture.runtime.providerSettings.getView();
    assert.deepEqual(fixture.appliedRevisions, [changed.revision]);
    assert.equal(projectedModel(freshView, fixture.providerId, fixture.modelId)?.config.properties?.contextWindow, 32_768);
    assert.equal(projectedModel(freshView, fixture.providerId, fixture.addedModelId)?.config.properties?.contextWindow, 65_536);
    assert.equal(freshView.providers.find((item) => item.providerId === fixture.providerId)?.effectiveConfig.api?.baseUrl, "http://127.0.0.1:18080/v1");
  } finally {
    await fixture.dispose();
  }
});

test("mounted transfer binds the selection revision while the real file read remains pending", async () => {
  const fixture = await createMountedTransferFixture(true);
  try {
    await fixture.choose();
    await fixture.reading;
    assert.equal(transferButton("import").disabled, true);
    const changed = await fixture.addModel();
    const beforeCompletion = await fixture.configText();
    await fixture.mount(changed);
    fixture.releaseRead();
    await fixture.waitForRead();
    assertStaleTransfer();
    await fixture.apply();
    assert.deepEqual(fixture.appliedRevisions, []);
    assert.equal(await fixture.configText(), beforeCompletion);
    assert.equal((await fixture.runtime.providerSettings.getView()).revision, changed.revision);
    await fixture.chooseAndRead();
    assert.equal(transferButton("apply").disabled, false, "Choose again captures the current target after the old read");
    assert.equal(await fixture.configText(), beforeCompletion);
  } finally {
    await fixture.dispose();
  }
});

test("same-provider membership A-to-B-to-A with a newer authoritative revision cannot revive the old preview", async () => {
  const fixture = await createMountedTransferFixture();
  try {
    await fixture.chooseAndRead();
    const changed = await fixture.addModel();
    await fixture.mount(changed);
    const restored = await fixture.runtime.providerSettings.deletePersonalModel(fixture.providerId, fixture.addedModelId);
    assert.ok(restored.revision > changed.revision);
    const originalIds = projectProviderSettingsViewToFormProviders(fixture.original)
      .find((item) => item.providerId === fixture.providerId)!.models.map((model) => model.modelId);
    const restoredIds = projectProviderSettingsViewToFormProviders(restored)
      .find((item) => item.providerId === fixture.providerId)!.models.map((model) => model.modelId);
    assert.deepEqual(restoredIds, originalIds, "membership returns to A while the public owner revision advances");
    await fixture.mount(restored);
    const beforeStaleApply = await fixture.configText();
    assertStaleTransfer();
    await fixture.apply();
    assert.deepEqual(fixture.appliedRevisions, []);
    assert.equal(await fixture.configText(), beforeStaleApply);
    await fixture.chooseAndRead();
    assert.match(testDom.window.document.querySelector('[data-testid="provider-model-metadata-preview"]')?.textContent ?? "", /1 file models are unmatched/u);
    await fixture.apply();
    assert.deepEqual(fixture.appliedRevisions, [restored.revision]);
    const finalView = await fixture.runtime.providerSettings.getView();
    assert.equal(projectedModel(finalView, fixture.providerId, fixture.addedModelId), undefined,
      "fresh sparse Apply never adds an unmatched model");
    assert.equal(projectedModel(finalView, fixture.providerId, fixture.modelId)?.config.properties?.contextWindow, 32_768);
  } finally {
    await fixture.dispose();
  }
});
