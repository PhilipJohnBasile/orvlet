// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Regression coverage for Shard 6 audit fixes:
// - CARBON-11: multi-port candidate provider names and disambiguated data-testids
// - CARBON-12: pure React OptionalEngineNotice context, OrvletEngineCard suppressed inline state,
//   focus-visible rings, semantic typography, and custom <Select> migrations
// - CARBON-13: BrowseModelInspectorPane verified publisher consistency, BrowseTab in-flight
//   fetchLiveDetails deduplication, and Escape defaultPrevented guard
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  DetectedLocalRuntime,
  IServiceAccessor,
  LocalRuntimeStatus,
  ProviderSettingsView,
} from "@orvlet/services";
import type { OrvletEngineModelDetails, OrvletEngineSearchResult } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ensureLocalRuntimeProviderModelReady } from "../src/lib/localModelHandoff.js";
import {
  detectedRuntimeProviderName,
  disambiguatedRuntimeTestId,
  runtimeEndpointTestIdSuffix,
} from "../src/settings/local-models/localModelsShared.js";
import { LocalRuntimeCard } from "../src/settings/local-models/LocalRuntimeCard.js";
import { OrvletEngineCard } from "../src/settings/local-models/OrvletEngineCard.js";
import { OptionalEngineNoticeProvider, useOptionalEngineNotice } from "../src/settings/OptionalEngineNotice.js";
import { ProviderTemplatePicker } from "../src/settings/model-provider-section/ProviderTemplatePicker.js";
import { BrowseModelInspectorPane } from "../src/settings/model-library/BrowseModelInspectorPane.js";
import { BrowseTab } from "../src/settings/model-library/BrowseTab.js";
import { buildCuratedExploreEntries } from "../src/settings/model-library/curatedExploreEntries.js";
import { LocalRetrainPlanField } from "../src/settings/model-library/LocalRetrainPlanField.js";
import { ModelLibrarySection } from "../src/settings/model-library/ModelLibrarySection.js";
import { GitGraphPane } from "../src/git-graph/GitGraphPane.js";
import { OnboardingFinishStep } from "../src/onboarding/OnboardingFlowParts.js";
import { OnboardingWelcomeAsciiVisual } from "../src/onboarding/OnboardingWelcomeAsciiVisual.js";
import { RemoteFilesView } from "../src/remote-files/RemoteFilesView.js";
import { TasteProfileSettings } from "../src/settings/TasteProfileSettings.js";
import { exportTasteProfile } from "@orvlet/shared";

const doc = testDom.window.document;
const GIB = 1024 ** 3;
const noopBroadcastService = {
  broadcast: () => {},
  onMessage: () => ({ dispose() {} }),
} as never;

async function mount(element: React.ReactElement, run: (container: HTMLElement) => void | Promise<void>) {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

/* ---------------------------------------------------------------- CARBON-11 */

test("CARBON-11: multi-port candidates preserve tier provider names while default single-port runtimes keep template defaults", () => {
  assert.equal(
    detectedRuntimeProviderName(
      { templateId: "kapitsa-openai", name: "Kapitsa (OpenAI)", baseUrl: "http://127.0.0.1:8238/v1" },
      "http://127.0.0.1:8238/v1",
    ),
    undefined,
  );
  assert.equal(
    detectedRuntimeProviderName(
      { templateId: "kapitsa-openai", name: "Kapitsa (Fast)", baseUrl: "http://127.0.0.1:8291/v1" },
      "http://127.0.0.1:8238/v1",
    ),
    "Kapitsa (Fast)",
  );
  assert.equal(
    detectedRuntimeProviderName(
      { templateId: "kapitsa-openai", name: "Kapitsa (Deep)", baseUrl: "http://127.0.0.1:8292/v1" },
      "http://127.0.0.1:8238/v1",
    ),
    "Kapitsa (Deep)",
  );
  assert.equal(
    detectedRuntimeProviderName(
      { templateId: "wisp-fim", name: "Wisp FIM (Ripple)", baseUrl: "http://127.0.0.1:8240/v1" },
      "http://127.0.0.1:8092/v1",
    ),
    "Wisp FIM (Ripple)",
  );
  assert.equal(
    detectedRuntimeProviderName(
      { templateId: "local-openai-compatible", name: "vLLM, oMLX or Rapid-MLX", baseUrl: "http://127.0.0.1:8000/v1" },
      "http://127.0.0.1:1234/v1",
    ),
    undefined,
    "ambiguous multi-runtime fallback descriptions are never saved as provider names",
  );

  assert.equal(runtimeEndpointTestIdSuffix("http://127.0.0.1:8291/v1"), "8291");
  assert.equal(runtimeEndpointTestIdSuffix("http://192.168.1.5:8291/v1"), "192-168-1-5-8291");
  assert.equal(disambiguatedRuntimeTestId("local-runtime-kapitsa", false, "http://127.0.0.1:8238/v1"), "local-runtime-kapitsa");
  assert.equal(disambiguatedRuntimeTestId("local-runtime-kapitsa", true, "http://127.0.0.1:8291/v1"), "local-runtime-kapitsa-8291");
});

test("CARBON-11: ensureLocalRuntimeProviderModelReady passes tier providerName for non-default multi-port Kapitsa", async () => {
  const createdInputs: unknown[] = [];
  let view: ProviderSettingsView = {
    revision: 1,
    providerOrder: [],
    providerTemplates: [
      {
        templateId: "kapitsa-openai",
        templateNameMap: { "en-US": "Kapitsa (OpenAI, on this Mac)" },
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8238/v1" } },
      },
    ],
    providers: [],
  } as unknown as ProviderSettingsView;

  const service = {
    getView: async () => view,
    createPersonalProvider: async (input?: { templateId?: string; providerName?: string; locale?: string }) => {
      createdInputs.push(input);
      const providerId = `kapitsa-openai-${createdInputs.length}` as never;
      view = {
        ...view,
        providers: [
          ...view.providers,
          {
            providerId,
            templateId: input?.templateId,
            providerName: input?.providerName ?? "Kapitsa (OpenAI, on this Mac)",
            enabled: true,
            executable: true,
            personalConfig: {},
            effectiveConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8238/v1" } },
            issues: [],
            models: [],
          } as never,
        ],
      };
      return { providerId, view };
    },
    savePersonalProviderOverlay: async (providerId: string, config: Record<string, unknown>) => {
      view = {
        ...view,
        providers: view.providers.map((provider) =>
          provider.providerId === providerId
            ? { ...provider, personalConfig: config as never, effectiveConfig: { ...provider.effectiveConfig, ...config } as never }
            : provider,
        ),
      };
      return view;
    },
    addDiscoveredModels: async () => view,
    setPersonalModelEnabled: async () => view,
  };

  const localFast: LocalRuntimeStatus = {
    runtime: "kapitsa",
    templateId: "kapitsa-openai",
    name: "Kapitsa (Fast)",
    baseUrl: "http://127.0.0.1:8291/v1",
    apiType: "openai-chat-completions",
    modelIds: ["local-fast"],
    requiresApiKey: false,
    models: [],
    notes: [],
    manageable: false,
  };

  await ensureLocalRuntimeProviderModelReady({
    service: service as never,
    runtime: localFast,
    model: { modelId: "local-fast", kind: "chat", loaded: true },
    locale: "en-US",
  });

  assert.deepEqual(createdInputs[0], {
    templateId: "kapitsa-openai",
    providerName: "Kapitsa (Fast)",
    locale: "en-US",
  });
});

test("CARBON-11: LocalRuntimeCard and ProviderTemplatePicker disambiguate duplicate multi-port data-testids", async () => {
  const detected: DetectedLocalRuntime[] = [
    {
      templateId: "kapitsa-openai",
      name: "Kapitsa (OpenAI)",
      baseUrl: "http://127.0.0.1:8238/v1",
      apiType: "openai-chat-completions",
      runtime: "kapitsa",
      modelIds: ["m1"],
    },
    {
      templateId: "kapitsa-openai",
      name: "Kapitsa (Fast)",
      baseUrl: "http://127.0.0.1:8291/v1",
      apiType: "openai-chat-completions",
      runtime: "kapitsa",
      modelIds: ["m2"],
    },
    {
      templateId: "wisp-gateway",
      name: "Wisp Gateway",
      baseUrl: "http://127.0.0.1:8090/v1",
      apiType: "openai-chat-completions",
      runtime: "wisp-gateway",
      modelIds: ["m3"],
    },
  ];
  const services = {
    providerSettingsService: {
      detectLocalRuntimes: async () => detected,
    },
  } as unknown as IServiceAccessor;

  await mount(
    <TooltipProvider>
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <ProviderTemplatePicker
            templates={[]}
            creating={false}
            onBack={() => {}}
            onCreateFromTemplate={async () => {}}
            onCreateCustom={async () => {}}
            onCreateFromDetected={async () => {}}
          />
        </ServiceProvider>
      </OrvletIntlProvider>
    </TooltipProvider>,
    async (container) => {
      await act(async () => { await Promise.resolve(); });
      const testIds = [...container.querySelectorAll<HTMLElement>('[data-testid^="model-provider-template-item-detected-"]')]
        .map((el) => el.getAttribute("data-testid"));
      assert.deepEqual(testIds, [
        "model-provider-template-item-detected-kapitsa-openai-8238",
        "model-provider-template-item-detected-kapitsa-openai-8291",
        "model-provider-template-item-detected-wisp-gateway",
      ]);
      assert.equal(new Set(testIds).size, testIds.length, "all detected picker data-testids are unique");
    },
  );

  // LocalRuntimeCard keeps clean base testIds when unique and appends port when disambiguated.
  const runtimeA: LocalRuntimeStatus = { ...detected[0]!, models: [], notes: [], manageable: false };
  const runtimeB: LocalRuntimeStatus = { ...detected[1]!, models: [], notes: [], manageable: false };
  await mount(
    <PlatformProvider platform={{} as never}>
      <div>
        <LocalRuntimeCard
          runtime={runtimeA}
          disambiguateRuntimeTestId
          disambiguateTemplateTestId
          providers={[]}
          pulls={[]}
          creating={false}
          onAddAsProvider={() => {}}
          onChanged={() => {}}
          onError={() => {}}
        />
        <LocalRuntimeCard
          runtime={runtimeB}
          disambiguateRuntimeTestId
          disambiguateTemplateTestId
          providers={[]}
          pulls={[]}
          creating={false}
          onAddAsProvider={() => {}}
          onChanged={() => {}}
          onError={() => {}}
        />
      </div>
    </PlatformProvider>,
    (container) => {
      assert.ok(container.querySelector('[data-testid="local-runtime-kapitsa-8238"]'));
      assert.ok(container.querySelector('[data-testid="local-runtime-kapitsa-8291"]'));
      assert.ok(container.querySelector('[data-testid="local-runtime-add-provider-kapitsa-openai-8238"]'));
      assert.ok(container.querySelector('[data-testid="local-runtime-add-provider-kapitsa-openai-8291"]'));
    },
  );
});

/* ---------------------------------------------------------------- CARBON-12 */

test("CARBON-12: OrvletEngineCard shows quiet inline status when suppressed and direct ModelLibrarySection renders notice cleanly", async () => {
  const missingDetail = "This build does not include the Orvlet Engine.";
  const services = {
    settingService: {
      get: async () => ({}),
      update: async () => ({}),
      onDidChange: () => ({ dispose() {} }),
    },
    providerSettingsService: {
      getOrvletEngineState: async () => ({ process: "unavailable", detail: missingDetail, generation: 0 }),
      listOrvletEngineModels: async () => [],
      listOrvletEngineDownloads: async () => [],
      getLocalMachineMemory: async () => ({ platform: "darwin", architecture: "arm64", totalBytes: 32 * GIB }),
      listLocalRuntimeApps: async () => [],
      getView: async () => ({ providers: [], providerOrder: [], providerTemplates: [], revision: 1 }),
      onDidChange: () => ({ dispose() {} }),
      listOrvletEngineModelBackups: async () => { throw new Error(missingDetail); },
      getOrvletEngineModelUpgrades: async () => { throw new Error(missingDetail); },
      listEncryptedModelVaults: async () => [],
    },
  } as unknown as IServiceAccessor;
  const platform = {} as never;

  function PreClaimModelLibrary() {
    useOptionalEngineNotice("model-library", true);
    return null;
  }

  // When model-library already owns the optional-engine notice in this Models group visit,
  // OrvletEngineCard must NOT fall through into the yellow "Choose a model provider" warning box.
  await mount(
    <PlatformProvider platform={platform}>
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <OptionalEngineNoticeProvider active>
            <PreClaimModelLibrary />
            <OrvletEngineCard
              providers={[]}
              creating={false}
              showFrontier={false}
              onAddAsProvider={() => {}}
              onError={() => {}}
            />
          </OptionalEngineNoticeProvider>
        </ServiceProvider>
      </OrvletIntlProvider>
    </PlatformProvider>,
    async (container) => {
      await act(async () => { await Promise.resolve(); });
      assert.equal(container.querySelector('[data-testid="engine-optional-notice"]'), null);
      const headline = container.querySelector<HTMLElement>('[data-testid="orvlet-engine-headline"]');
      assert.ok(headline, "quiet inline headline is rendered");
      assert.equal(headline.tagName, "P");
      assert.match(headline.textContent ?? "", /Not included in this build\./u);
      assert.doesNotMatch(container.textContent ?? "", /Choose a model provider/u);
    },
  );

  // Navigating directly to ModelLibrarySection renders OptionalEngineNotice cleanly (never vanishes due to prior page claims).
  await mount(
    <StoreProvider broadcastService={noopBroadcastService}>
      <PlatformProvider platform={platform}>
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <OptionalEngineNoticeProvider active>
              <ModelLibrarySection group="library" />
            </OptionalEngineNoticeProvider>
          </ServiceProvider>
        </OrvletIntlProvider>
      </PlatformProvider>
    </StoreProvider>,
    async (container) => {
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });
      assert.ok(
        container.querySelector('[data-testid="model-library-unavailable"] [data-testid="engine-optional-notice"]'),
        "direct ModelLibrarySection shows OptionalEngineNotice cleanly",
      );
    },
  );
});

test("CARBON-12: GitGraphPane rows and AutomationEditView stepper buttons keep visible focus-visible rings; onboarding uses semantic text-ui-xl", async () => {
  await mount(
    <OrvletIntlProvider>
      <GitGraphPane
        commits={[
          {
            hash: "abc1234567890",
            shortHash: "abc1234",
            subject: "Fix focus ring",
            authorName: "Alice",
            authoredAtMs: Date.now(),
            parents: [],
            refs: [],
          } as never,
        ]}
        selectedCommitHash={null}
        onSelectCommit={() => {}}
      />
    </OrvletIntlProvider>,
    (container) => {
      const rowButton = container.querySelector<HTMLButtonElement>("section button");
      assert.ok(rowButton);
      assert.ok(rowButton.className.includes("focus-visible:ring-2"), rowButton.className);
      assert.ok(rowButton.className.includes("focus-visible:ring-ring"), rowButton.className);
      assert.equal(rowButton.className.includes("focus-visible:outline-none"), false);
    },
  );

  const automationSource = readFileSync(new URL("../src/settings/AutomationEditView.tsx", import.meta.url), "utf8");
  const incrementMatch = automationSource.match(/data-testid=\{TID_AUTOMATION_CUSTOM_INTERVAL_INCREMENT\}[\s\S]*?className="([^"]+)"/u);
  const decrementMatch = automationSource.match(/data-testid=\{TID_AUTOMATION_CUSTOM_INTERVAL_DECREMENT\}[\s\S]*?className="([^"]+)"/u);
  assert.ok(incrementMatch?.[1]?.includes("focus-visible:ring-2"), "increment button has focus-visible ring");
  assert.equal(incrementMatch?.[1]?.includes("focus-visible:outline-none"), false);
  assert.ok(decrementMatch?.[1]?.includes("focus-visible:ring-2"), "decrement button has focus-visible ring");
  assert.equal(decrementMatch?.[1]?.includes("focus-visible:outline-none"), false);

  await mount(
    <StoreProvider broadcastService={noopBroadcastService}>
      <OrvletIntlProvider>
        <div>
          <OnboardingFinishStep
            overallProgress={100}
            finishExecution={{
              running: false,
              completed: true,
              currentTaskLabel: null,
              error: null,
              sessionImportedCount: 0,
              sessionSkippedCount: 0,
              sessionFailedCount: 0,
              agentsFileImportedCount: 0,
              agentsFileSkippedCount: 0,
              agentsFileFailedCount: 0,
            } as never}
            settingsImportedCount={0}
            settingsSkippedCount={0}
            settingsFailedCount={0}
          />
          <OnboardingWelcomeAsciiVisual />
        </div>
      </OrvletIntlProvider>
    </StoreProvider>,
    (container) => {
      const html = container.innerHTML;
      assert.equal(/\btext-(?:2xl|3xl)\b/u.test(html), false, "no banned Tailwind text-2xl/text-3xl classes");
      assert.match(html, /\btext-ui-xl\b/u, "uses semantic text-ui-xl");
    },
  );
});

test("CARBON-12: LocalRetrainPlanField renders custom Select (no native <select>) and clears selection cleanly", async () => {
  const changes: string[] = [];
  const plan = {
    id: "plan-1",
    incumbentArtifactId: "base-v1",
    evaluationSetVersion: "eval-2",
    maxComputeSeconds: 300,
  } as never;

  await mount(
    <LocalRetrainPlanField matching={[plan]} value="" disabled={false} onChange={(value) => changes.push(value)} />,
    async (container) => {
      assert.equal(container.querySelector("select"), null);
      const trigger = container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Local retraining plan"]');
      assert.ok(trigger);
      await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const option = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("base-v1"));
      assert.ok(option);
      await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
      assert.deepEqual(changes, ["plan-1"]);
    },
  );
});

test("CARBON-12: RemoteFilesView and TasteProfileSettings use custom Select instead of raw <select>", async () => {
  const remoteFilesServices = {
    remoteFilesService: {
      listEndpoints: async () => [],
      listSessions: async () => [],
      onDidChangeSessions: () => ({ dispose() {} }),
      listDirectory: async () => ({ path: "/", entries: [] }),
      homePath: async () => "/",
      saveEndpoint: async () => ({}),
    },
    credentialService: { load: async () => null, save: async () => {}, delete: async () => {} },
  } as unknown as IServiceAccessor;

  await mount(
    <PlatformProvider platform={{} as never}>
      <ServiceProvider services={remoteFilesServices}>
        <RemoteFilesView workspacePath="/" />
      </ServiceProvider>
    </PlatformProvider>,
    async (container) => {
      await act(async () => { await Promise.resolve(); });
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remote-files-add-endpoint"]')!.click());
      const forwardCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      assert.ok(forwardCheckbox);
      await act(async () => forwardCheckbox.click());
      assert.equal(container.querySelector("select"), null, "RemoteFilesView uses custom Select");
      const agentTrigger = container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Agent to forward"]');
      assert.ok(agentTrigger, "Agent to forward combobox renders");
      await act(async () => agentTrigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const enclaveOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes("Orvlet Secure Enclave keys"),
      );
      assert.ok(enclaveOption);
      await act(async () => enclaveOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
      assert.match(agentTrigger.textContent ?? "", /Orvlet Secure Enclave keys/u);
    },
  );

  const tasteSettings = { experimentalWorkspaceTools: true, tasteProfile: {} };
  const tasteServices = {
    settingService: {
      get: async () => tasteSettings,
      update: async () => tasteSettings,
      onDidChange: () => ({ dispose() {} }),
    },
  } as unknown as IServiceAccessor;
  const incomingExport = JSON.stringify(
    exportTasteProfile({ userPreferences: [{ id: "user-1", text: "Prefer explicit return types" }] }, new Date()),
  );

  await mount(
    <PlatformProvider platform={{} as never}>
      <ServiceProvider services={tasteServices}>
        <TasteProfileSettings />
      </ServiceProvider>
    </PlatformProvider>,
    async (container) => {
      await act(async () => { await Promise.resolve(); });
      const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="taste-import-text"]')!;
      assert.ok(textarea, "TasteProfileSettings rendered");
      await act(async () => {
        Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, incomingExport);
        textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="taste-import-review"]')!.click());
      assert.equal(container.querySelector("select"), null, "TasteProfileSettings uses custom Select");
      const choiceTrigger = container.querySelector<HTMLButtonElement>('[data-testid="taste-import-choice"]');
      assert.ok(choiceTrigger);
      assert.equal(choiceTrigger.getAttribute("role"), "combobox");
      await act(async () => choiceTrigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const theirsOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.trim() === "Take from file",
      );
      assert.ok(theirsOption);
      await act(async () => theirsOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
      assert.match(choiceTrigger.textContent ?? "", /Take from file/u);
    },
  );
});

/* ---------------------------------------------------------------- CARBON-13 */

test("CARBON-13: BrowseModelInspectorPane derives verified-publisher badge consistently for curated entries", async () => {
  const curated = buildCuratedExploreEntries();
  const wispPro = curated.find((entry) => entry.id === "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX")!;
  const qwenMoe = curated.find((entry) => entry.id === "mlx-community/Qwen3-30B-A3B-4bit")!;
  assert.ok(wispPro && qwenMoe);
  const services = {
    providerSettingsService: {
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
    },
  } as unknown as IServiceAccessor;

  const sharedProps = {
    result: null,
    details: null,
    loadingDetails: false,
    detailsError: null,
    models: [],
    memoryTotalBytes: 32 * GIB,
    estimateContext: 8_192 as const,
    onDetailsUpdated: () => {},
    onRequestLiveDetails: () => {},
    onInspectCuratedOnHub: () => {},
    onDownloadStarted: () => {},
  };

  await mount(
    <ServiceProvider services={services}>
      <BrowseModelInspectorPane {...sharedProps} curated={wispPro} />
    </ServiceProvider>,
    (container) => {
      assert.equal(
        container.querySelector('[aria-label="Verified publisher"]'),
        null,
        "unverified curated publisher must not falsely display a Verified publisher badge",
      );
    },
  );

  await mount(
    <ServiceProvider services={services}>
      <BrowseModelInspectorPane {...sharedProps} curated={qwenMoe} />
    </ServiceProvider>,
    (container) => {
      assert.ok(
        container.querySelector('[aria-label="Verified publisher"]'),
        "verified curated publisher keeps its Verified publisher badge",
      );
    },
  );
});

test("CARBON-13: BrowseTab deduplicates in-flight fetchLiveDetails calls and respects defaultPrevented on Escape", async () => {
  const result: OrvletEngineSearchResult = {
    source: "huggingface",
    id: "mlx-community/Qwen3-8B-4bit",
    author: "mlx-community",
    format: "mlx",
    downloads: 1_000,
    likes: 42,
    gated: "false",
    license: { category: "permissive", requiresAcceptance: false, summary: "Apache-2.0" },
    tags: [],
    quantization: "4-bit",
    weightBytes: 4 * GIB,
    parameterCount: 8_000_000_000,
    contextTokens: 32_768,
  };
  let detailCalls = 0;
  let resolveDetails: ((value: OrvletEngineModelDetails) => void) | null = null;
  const services = {
    providerSettingsService: {
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      searchOrvletEngineModels: async () => [result],
      getOrvletEngineModelDetails: () => {
        detailCalls += 1;
        return new Promise<OrvletEngineModelDetails>((resolve) => {
          resolveDetails = resolve;
        });
      },
    },
  } as unknown as IServiceAccessor;

  await mount(
    <ServiceProvider services={services}>
      <BrowseTab
        models={[]}
        downloads={[]}
        memoryTotalBytes={32 * GIB}
        estimateContext={8_192}
        onEstimateContextChange={() => {}}
        onDownloadStarted={() => {}}
      />
    </ServiceProvider>,
    async (container) => {
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="model-library-search"]')!.click());
      const rowButton = container.querySelector<HTMLButtonElement>('[data-testid="model-library-details"]')!;
      assert.ok(rowButton);

      // Rapid double-click while the first live details request is still in flight must NOT fire a duplicate request.
      await act(async () => {
        rowButton.click();
        rowButton.click();
      });
      assert.equal(detailCalls, 1, "in-flight fetchLiveDetails is deduplicated");

      // A defaultPrevented Escape event (e.g. closing an inner popover/select) must NOT clear selectedResult.
      const preventedEscape = new testDom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      preventedEscape.preventDefault();
      await act(async () => {
        testDom.window.dispatchEvent(preventedEscape);
      });
      assert.equal(
        container.querySelector('[data-testid="model-library-result"]')?.getAttribute("data-selected"),
        "true",
        "defaultPrevented Escape keeps the selected model active",
      );

      // Resolve the in-flight request and confirm subsequent clicks hit detailsCacheRef without refetching.
      await act(async () => {
        resolveDetails?.({
          source: "huggingface",
          id: result.id,
          format: "mlx",
          revision: "abcdef1234567890",
          license: result.license,
          gated: "false",
          files: [],
          variants: [],
        } as unknown as OrvletEngineModelDetails);
        await Promise.resolve();
      });
      await act(async () => rowButton.click());
      assert.equal(detailCalls, 1, "cached details are not refetched");

      // An unprevented Escape clears selectedResult back to default preview behavior.
      await act(async () => {
        testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      // Still 1 call, no spurious fetch on Escape.
      assert.equal(detailCalls, 1);
    },
  );
});
