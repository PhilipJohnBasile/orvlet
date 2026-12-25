import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  WISP2_DOWNLOAD_BYTES,
  WISP2_PINNED_REVISION,
  WISP2_REPOSITORY,
  modelTrioEngineModelId,
  wispDownloadRequest,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { DEFAULT_FILE_EDITOR_SETTINGS, useFileEditorSettings } from "../src/lib/fileEditorSettings.js";
import { AiCompletionSettingsRows } from "../src/settings/AiCompletionSettingsRows.js";
import { WispLibraryEntry } from "../src/settings/model-library/WispLibraryEntry.js";
import { buildCuratedExploreEntries } from "../src/settings/model-library/curatedExploreEntries.js";

const hardware = { platform: "darwin", architecture: "arm64", totalBytes: 8 * 1024 ** 3 };
const modelId = modelTrioEngineModelId(WISP2_REPOSITORY);
const wisp = {
  id: modelId,
  name: "Wisp-2 0.8B",
  source: "orvlet",
  format: "mlx",
  path: "/models/Wisp-2",
  sizeBytes: WISP2_DOWNLOAD_BYTES,
  kind: "chat",
  readiness: "MLX language model",
  repository: WISP2_REPOSITORY,
} satisfies OrvletEngineModel;
const override = { providerId: "personal-engine-id", modelId };
const provider = { providerId: override.providerId, templateId: "orvlet-engine", enabled: true, models: [] };
const catalogWithWisp = { providers: [{ ...provider, models: [{ modelId, enabled: true }] }] };
const chatModel = { providerId: "chat-provider", modelId: "large-chat" };

function providerFixture(installed = false) {
  const downloads: unknown[] = [];
  const added: unknown[] = [];
  const service = {
    getLocalMachineMemory: async () => hardware,
    getOrvletEngineState: async () => ({ process: "stopped", generation: 0 }),
    listOrvletEngineModels: async () => installed ? [wisp] : [],
    listOrvletEngineDownloads: async () => [],
    startOrvletEngineDownload: async (request: unknown) => {
      downloads.push(request);
      return { ...wispDownloadRequest(), id: "wisp-download", phase: "paused" };
    },
    getView: async () => ({ providers: [provider] }),
    addDiscoveredModels: async (providerId: unknown, runtime: unknown, models: unknown) => {
      added.push({ providerId, runtime, models });
      return catalogWithWisp;
    },
  };
  return { service, downloads, added };
}

async function render(child: React.ReactElement, providerSettingsService: unknown, editorCompletionService?: unknown) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ServiceProvider, {
      services: { providerSettingsService, editorCompletionService } as never,
      children: child,
    }));
  });
  return {
    container,
    button(name: string) {
      const button = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
      assert.ok(button, `Expected button ${name}`);
      return button;
    },
    async close() {
      await act(async () => root.unmount());
      container.remove();
      await act(async () => useFileEditorSettings.getState().update(DEFAULT_FILE_EDITOR_SETTINGS));
    },
  };
}

function editorFixture() {
  const descriptions: unknown[] = [];
  const editorCompletionService = {
    listFimComparisonModels: async () => [
      { ...override, providerName: "Orvlet Engine", format: "qwen" },
      { ...chatModel, providerName: "Chat Provider", unavailableReason: "No local FIM format" },
    ],
    describe: async (request: { modelOverride?: typeof override }) => {
      descriptions.push(request);
      return { available: true, local: true, path: request.modelOverride ? "fim" : "chat", fimFormat: request.modelOverride ? "qwen" : undefined, ...(request.modelOverride ?? chatModel) };
    },
  };
  return { descriptions, editorCompletionService };
}

test("the AI completions recommendation offers an explicit pinned download on a supported Mac", async () => {
  const { service, downloads } = providerFixture();
  const { editorCompletionService } = editorFixture();
  const view = await render(createElement(AiCompletionSettingsRows), service, editorCompletionService);
  try {
    assert.match(view.container.textContent ?? "", /Wisp-2 0\.8B \(local autocomplete\)/u);
    assert.match(view.container.textContent ?? "", /Apache-2\.0 · About 854 MiB/u);
    const picker = view.container.querySelector('[aria-label="Completion model"]');
    assert.equal(picker?.textContent, "Follow current chat model");
    assert.deepEqual(downloads, []);
    await act(async () => view.button("Download").click());
    assert.deepEqual(downloads, [wispDownloadRequest()]);
    assert.equal(view.button("In Downloads").disabled, true);
    assert.equal(useFileEditorSettings.getState().settings.completionModel, null);
  } finally {
    await view.close();
  }
});

test("using installed Wisp registers the Engine catalog id and changes only the dedicated preference", async () => {
  const { service, downloads, added } = providerFixture(true);
  const { editorCompletionService, descriptions } = editorFixture();
  const view = await render(createElement(AiCompletionSettingsRows), service, editorCompletionService);
  try {
    await act(async () => view.button("Use for completions").click());
    assert.deepEqual(useFileEditorSettings.getState().settings, { ...DEFAULT_FILE_EDITOR_SETTINGS, completionModel: override });
    assert.match(view.container.textContent ?? "", /privacy filtering is off.*two recently opened files/u);
    assert.deepEqual(descriptions.at(-1), { workspacePath: "/", fimFormat: "auto", modelOverride: override });
    assert.equal(added.length, 1);
    assert.match(JSON.stringify(added[0]), /orvlet\/philipjohnbasile--Wisp-2-0\.8B-MLX-8bit/u);
    assert.deepEqual(downloads, []);
    assert.match(view.container.querySelector('[aria-label="Completion model"]')?.textContent ?? "", /Orvlet Engine · .*Wisp/u);
  } finally {
    await view.close();
  }
});

test("the completion picker keeps a saved custom pair even when its provider is missing from results", async () => {
  const custom = { providerId: "custom-provider", modelId: "my-local-model" };
  useFileEditorSettings.getState().update({ completionModel: custom });
  const { editorCompletionService, descriptions } = editorFixture();
  const view = await render(createElement(AiCompletionSettingsRows), undefined, editorCompletionService);
  try {
    assert.equal(view.container.querySelector('[aria-label="Completion model"]')?.textContent, "custom-provider · my-local-model");
    assert.deepEqual(descriptions.at(-1), { workspacePath: "/", fimFormat: "auto", modelOverride: custom });
    assert.doesNotMatch(view.container.textContent ?? "", /local autocomplete/u);
  } finally {
    await view.close();
  }
});

test("the Starter card shows the revision and gates its download using local hardware facts", async () => {
  const { service, downloads } = providerFixture();
  const props = { models: [], downloads: [], hardware, onDownloadStarted: () => undefined };
  const view = await render(createElement(WispLibraryEntry, { ...props, memoryTotalBytes: 4 * 1024 ** 3 }), service);
  try {
    assert.match(view.container.textContent ?? "", /Pinned revision f744fc61/u);
    assert.match(view.container.textContent ?? "", /27 ms.*M5 Max/u);
    assert.match(view.container.textContent ?? "", /Wisp needs at least 8 GB/u);
    assert.equal(view.container.querySelector(`[title="${WISP2_PINNED_REVISION}"]`)?.textContent?.trim(), "Pinned revision f744fc61");
    assert.equal(view.button("Download").disabled, true);
    await act(async () => view.button("Download").click());
    assert.deepEqual(downloads, []);
  } finally {
    await view.close();
  }
});

test("the Starter card selects installed Wisp and hands eligible downloads to the library", async () => {
  const { service, downloads } = providerFixture(true);
  let started = 0;
  const props = { downloads: [], hardware, memoryTotalBytes: hardware.totalBytes, onDownloadStarted: () => { started++; } };
  const missing = await render(createElement(WispLibraryEntry, { ...props, models: [] }), service);
  try {
    await act(async () => missing.button("Download").click());
    assert.deepEqual(downloads, [wispDownloadRequest()]);
    assert.equal(started, 1);
  } finally {
    await missing.close();
  }
  const installed = await render(createElement(WispLibraryEntry, { ...props, models: [wisp] }), service);
  try {
    assert.match(installed.container.textContent ?? "", /On this Mac/u);
    await act(async () => installed.button("Use for editor completions").click());
    assert.deepEqual(useFileEditorSettings.getState().settings.completionModel, override);
    assert.equal(started, 1);
  } finally {
    await installed.close();
  }
  useFileEditorSettings.getState().update({ completionModel: override });
  const reopened = await render(createElement(WispLibraryEntry, { ...props, models: [wisp] }), service);
  try {
    assert.ok(reopened.button("Selected for completions").disabled);
  } finally {
    await reopened.close();
  }
});

test("Explore includes the static Wisp editor-role metadata", () => {
  const entry = buildCuratedExploreEntries().find((candidate) => candidate.id === WISP2_REPOSITORY);
  assert.ok(entry);
  assert.equal(entry.displayName, "Wisp-2 0.8B");
  assert.equal(entry.format, "mlx");
  assert.equal(entry.source, "huggingface");
  assert.equal(entry.architecture, "qwen3_5");
  assert.equal(entry.licenseName, "Apache-2.0");
  assert.equal(entry.quantization, "8-bit");
  assert.equal(entry.roleBadge, "Editor FIM");
  assert.deepEqual(entry.capabilities, ["coding"]);
});

test("the chip switches between installed Wisp and chat using the editor preference only", async () => {
  const { CompletionModelChip } = await import("../src/file-editor/CompletionModelChip.js");
  const { service, downloads, added } = providerFixture(true);
  let reads = 0;
  const local = { ...service, listOrvletEngineModels: async () => { reads++; return [wisp]; } };
  useFileEditorSettings.getState().update({ aiCompletions: true });
  const view = await render(createElement(CompletionModelChip, {
    status: { kind: "ready", text: "Local", latencyMs: 27, warmCompletion: { selection: null, latencyMs: 27 } },
  }), local);
  try {
    assert.equal(reads, 0);
    const button = view.container.querySelector("button")!;
    assert.match(button.textContent!, /Chat model.*27 ms/u);
    assert.match(button.getAttribute("aria-label")!, /Chat model.*27 ms/u);
    await act(async () => button.click());
    assert.equal(reads, 1);
    assert.equal(added.length, 1);
    assert.deepEqual(useFileEditorSettings.getState().settings.completionModel, override);
    assert.equal(button.textContent, "Wisp-2 0.8B");
    await act(async () => button.click());
    assert.equal(useFileEditorSettings.getState().settings.completionModel, null);
    assert.equal(reads, 1);
    assert.deepEqual(downloads, []);
  } finally {
    await view.close();
  }
});

test("missing Wisp jumps through Appearance to the focused AI completions switch", async () => {
  const { CompletionModelChip } = await import("../src/file-editor/CompletionModelChip.js");
  const { consumeInitialSettingsSection } = await import("../src/lib/settingsNavigation.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { AppearanceSectionContent } = await import("../src/settingsCodePreview.js");
  const { DEFAULT_CODE_PREVIEW_SETTINGS } = await import("../src/lib/codePreviewSettings.js");
  const { service, downloads } = providerFixture(false);
  useFileEditorSettings.getState().update({ aiCompletions: true });
  const { useTabStore, TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  function WindowContent() {
    const settingsActive = useTabStore((state) => state.tabs.some((tab) => tab.id === state.activeTabId && tab.kind === "settings"));
    if (!settingsActive) return createElement(CompletionModelChip, { status: { kind: "ready", text: "Local", latencyMs: 200 } });
    return createElement(AppearanceSectionContent, {
      theme: "dark", codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS, uiFontSizePx: 14,
      setCodePreviewSettings() {}, setTheme() {}, setUiFontSizePx() {},
    });
  }
  const view = await render(createElement(TabStoreProvider, { children:
    createElement(OrvletIntlProvider, { children: createElement(WindowContent) }),
  }), service, editorFixture().editorCompletionService);
  try {
    await act(async () => view.button("Chat model").click());
    assert.equal(consumeInitialSettingsSection(), "appearance");
    assert.equal(document.activeElement?.getAttribute("aria-label"), "AI completions");
    assert.deepEqual(downloads, []);
  } finally { await view.close(); }
});

test("curated Explore lists Wisp-2.1 1.5B Pro and installedWispModel recognizes mounted Wisp-2.1 bundles", async () => {
  const {
    formatWispCompletionLabel,
    installedPreferredWispModel,
    installedWisp2Model,
    installedWispModel,
  } = await import("../src/lib/wispCompletionModel.js");
  const curated = buildCuratedExploreEntries();
  const pro = curated.find((entry) => entry.id === "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX");
  assert.ok(pro, "Wisp-2.1 1.5B Pro should appear in curated Explore entries");
  assert.equal(pro.architecture, "qwen2");
  assert.equal(pro.licenseName, "Apache-2.0");

  const mountedPro = {
    ...wisp,
    id: "library/bolt/Wisp-2.1-1.5B-Pro-MLX",
    name: "Wisp-2.1 1.5B Pro",
    repository: undefined,
  } satisfies OrvletEngineModel;
  const mountedFast = {
    ...wisp,
    id: "library/bolt/Wisp-2.1-0.5B-Fast-MLX",
    name: "Wisp-2.1 0.5B Fast",
    repository: undefined,
  } satisfies OrvletEngineModel;

  // Preferred matcher prefers Wisp-2.1 1.5B Pro > Wisp-2.1 0.5B Fast > Wisp-2 0.8B.
  assert.equal(installedPreferredWispModel([wisp, mountedFast, mountedPro])?.id, mountedPro.id);
  assert.equal(installedPreferredWispModel([wisp, mountedFast])?.id, mountedFast.id);
  assert.equal(installedPreferredWispModel([wisp])?.id, wisp.id);
  assert.equal(installedWispModel([wisp, mountedPro])?.id, mountedPro.id);
  assert.equal(installedWispModel([wisp])?.id, wisp.id);

  // Strict Wisp-2 matcher never matches Wisp-2.1 checkpoints.
  assert.equal(installedWisp2Model([mountedPro, mountedFast]), undefined);
  assert.equal(installedWisp2Model([mountedPro, wisp])?.id, wisp.id);
  assert.equal(installedWisp2Model([wisp])?.id, wisp.id);

  // Completion label formatter renders clean names for Wisp-2 and Wisp-2.1 variants.
  assert.equal(formatWispCompletionLabel(WISP2_REPOSITORY), "Wisp-2 0.8B");
  assert.equal(formatWispCompletionLabel(modelId), "Wisp-2 0.8B");
  assert.equal(formatWispCompletionLabel("philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX"), "Wisp-2.1 1.5B Pro");
  assert.equal(formatWispCompletionLabel("library/bolt/Wisp-2.1-1.5B-Pro-MLX"), "Wisp-2.1 1.5B Pro");
  assert.equal(formatWispCompletionLabel("wisp-2.1-1.5b-fim"), "Wisp-2.1 1.5B Pro");
  assert.equal(formatWispCompletionLabel("library/bolt/Wisp-2.1-0.5B-Fast-MLX"), "Wisp-2.1 0.5B Fast");
});

test("when only Wisp-2.1 is installed, Wisp-2 0.8B cards keep Download and CompletionModelChip selects & labels Wisp-2.1 cleanly", async () => {
  const { CompletionModelChip } = await import("../src/file-editor/CompletionModelChip.js");
  const mountedPro = {
    ...wisp,
    id: "library/bolt/Wisp-2.1-1.5B-Pro-MLX",
    name: "Wisp-2.1 1.5B Pro",
    repository: undefined,
  } satisfies OrvletEngineModel;
  const mountedFastId = "library/bolt/Wisp-2.1-0.5B-Fast-MLX";
  const proOverride = { providerId: override.providerId, modelId: mountedPro.id };
  const base = providerFixture(false);
  const service = {
    ...base.service,
    listOrvletEngineModels: async () => [mountedPro],
    addDiscoveredModels: async (providerId: unknown, runtime: unknown, models: unknown) => {
      base.added.push({ providerId, runtime, models });
      return { providers: [{ ...provider, models: [{ modelId: mountedPro.id, enabled: true }] }] };
    },
  };

  // Starter Wisp-2 0.8B card must NOT show "On this Mac" or hide Download when only Wisp-2.1 is present.
  let started = 0;
  const starter = await render(
    createElement(WispLibraryEntry, {
      models: [mountedPro],
      downloads: [],
      hardware,
      memoryTotalBytes: hardware.totalBytes,
      onDownloadStarted: () => { started += 1; },
    }),
    service,
  );
  try {
    assert.doesNotMatch(starter.container.textContent ?? "", /On this Mac/u);
    await act(async () => starter.button("Download").click());
    assert.deepEqual(base.downloads, [wispDownloadRequest()]);
    assert.equal(started, 1);
  } finally {
    await starter.close();
  }

  // Settings Wisp-2 0.8B recommendation row also keeps Download when only Wisp-2.1 is present.
  const settingsRow = await render(createElement(AiCompletionSettingsRows), service, editorFixture().editorCompletionService);
  try {
    assert.equal(settingsRow.button("Download").disabled, false);
  } finally {
    await settingsRow.close();
  }

  // CompletionModelChip prefers Wisp-2.1 1.5B Pro and renders clean labels, title, aria-label, and error toast copy.
  useFileEditorSettings.getState().update({ aiCompletions: true, completionModel: null });
  const chip = await render(createElement(CompletionModelChip, { status: { kind: "ready", text: "Local" } }), service);
  try {
    const button = chip.container.querySelector("button")!;
    assert.equal(button.getAttribute("title"), "Use installed Nonian or Wisp model or open AI completion settings");
    await act(async () => button.click());
    assert.deepEqual(useFileEditorSettings.getState().settings.completionModel, proOverride);
    assert.equal(button.textContent, "Wisp-2.1 1.5B Pro");
    assert.equal(button.getAttribute("aria-label"), "Wisp-2.1 1.5B Pro. Switch completions to chat model");
    assert.equal(button.getAttribute("title"), "Switch completions to chat model");

    // 0.5B Fast renders cleanly too.
    await act(async () => useFileEditorSettings.getState().update({ completionModel: { providerId: override.providerId, modelId: mountedFastId } }));
    assert.equal(button.textContent, "Wisp-2.1 0.5B Fast");
    assert.equal(button.getAttribute("aria-label"), "Wisp-2.1 0.5B Fast. Switch completions to chat model");
  } finally {
    await chip.close();
  }

  // Error toast names the resolved Wisp-2.1 model instead of hardcoding Wisp-2.
  const failingService = {
    ...service,
    addDiscoveredModels: async () => { throw new Error("engine busy"); },
  };
  useFileEditorSettings.getState().update({ aiCompletions: true, completionModel: null });
  const failingChip = await render(
    createElement(CompletionModelChip, { status: { kind: "ready", text: "Local" } }),
    failingService,
  );
  try {
    const button = failingChip.container.querySelector("button")!;
    await act(async () => button.click());
    // The first toast's root mounts on commit. Its pending message is delivered on the next frame.
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    const host = testDom.window.document.querySelector("#orvlet-toast-host");
    assert.match(host?.textContent ?? "", /Could not select Wisp-2\.1 1\.5B Pro for completions\./u);
  } finally {
    await failingChip.close();
  }
});

test("when both Wisp-2 0.8B and Wisp-2.1 are installed, Wisp-2 0.8B surfaces track 0.8B selection independently", async () => {
  const mountedPro = {
    ...wisp,
    id: "library/bolt/Wisp-2.1-1.5B-Pro-MLX",
    name: "Wisp-2.1 1.5B Pro",
    repository: undefined,
  } satisfies OrvletEngineModel;
  const bothModels = [mountedPro, wisp];
  const proOverride = { providerId: override.providerId, modelId: mountedPro.id };
  const base = providerFixture(true);
  const service = {
    ...base.service,
    listOrvletEngineModels: async () => bothModels,
  };
  const props = { models: bothModels, downloads: [], hardware, memoryTotalBytes: hardware.totalBytes, onDownloadStarted: () => undefined };

  // 1. With Wisp-2 0.8B selected alongside Wisp-2.1, both 0.8B surfaces report "Selected for completions".
  useFileEditorSettings.getState().update({ completionModel: override });
  const starterSelected = await render(createElement(WispLibraryEntry, props), service);
  try {
    assert.match(starterSelected.container.textContent ?? "", /On this Mac/u);
    assert.equal(starterSelected.button("Selected for completions").disabled, true);
  } finally {
    await starterSelected.close();
  }

  useFileEditorSettings.getState().update({ completionModel: override });
  const rowSelected = await render(createElement(AiCompletionSettingsRows), service, editorFixture().editorCompletionService);
  try {
    assert.equal(rowSelected.button("Selected for completions").disabled, true);
  } finally {
    await rowSelected.close();
  }

  // 2. With Wisp-2.1 selected alongside Wisp-2 0.8B, 0.8B surfaces stay actionable and switch explicitly to 0.8B.
  useFileEditorSettings.getState().update({ completionModel: proOverride });
  const starterWithPro = await render(createElement(WispLibraryEntry, props), service);
  try {
    assert.match(starterWithPro.container.textContent ?? "", /On this Mac/u);
    const useButton = starterWithPro.button("Use for editor completions");
    assert.equal(useButton.disabled, false);
    await act(async () => useButton.click());
    assert.deepEqual(useFileEditorSettings.getState().settings.completionModel, override);
  } finally {
    await starterWithPro.close();
  }

  useFileEditorSettings.getState().update({ completionModel: proOverride });
  const rowWithPro = await render(createElement(AiCompletionSettingsRows), service, editorFixture().editorCompletionService);
  try {
    const useButton = rowWithPro.button("Use for completions");
    assert.equal(useButton.disabled, false);
    await act(async () => useButton.click());
    assert.deepEqual(useFileEditorSettings.getState().settings.completionModel, override);
  } finally {
    await rowWithPro.close();
  }
});

test("CompletionModelChip renders Nonian Scale 1.5B in both text and aria-label for UUID library mounts", async () => {
  const { CompletionModelChip } = await import("../src/file-editor/CompletionModelChip.js");
  const { service } = providerFixture(false);
  const nonianUuid = {
    ...wisp,
    id: "library/550e8400-e29b-41d4-a716-446655440000/editor",
    name: "editor",
    source: "library" as const,
    repository: "Nonian-1.0/editor",
    path: "/models/Nonian-1.0/editor",
  };
  const local = { ...service, listOrvletEngineModels: async () => [nonianUuid] };
  useFileEditorSettings.getState().update({
    aiCompletions: true,
    completionModel: { providerId: "orvlet-engine", modelId: nonianUuid.id },
  });
  const view = await render(createElement(CompletionModelChip, { status: null }), local);
  try {
    await act(async () => { await Promise.resolve(); });
    const button = view.container.querySelector("button")!;
    assert.equal(button.textContent, "Nonian Scale 1.5B");
    assert.match(button.getAttribute("aria-label") ?? "", /^Nonian Scale 1\.5B\./u);
  } finally {
    await view.close();
  }
});
