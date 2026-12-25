// Auto-tune Lab workbench tests: unloaded model picker + load, loaded tabs, charts, task sweep, and OrvletEngineCard action.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test --experimental-test-module-mocks packages/ui/test/autoTuneLab.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({ settings: {}, update: async () => {} }),
    useOptionalSettingsSnapshot: () => ({ settings: {} }),
  },
});
const { AutoTuneLabSection } = await import("../src/settings/local-models/AutoTuneLabSection.js");
const { OrvletEngineCard } = await import("../src/settings/local-models/OrvletEngineCard.js");
const { DEFAULT_ENGINE_LOAD_CHOICES, speculationSelectionChanged } = await import("../src/settings/local-models/engineRuntimeShared.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const GIB = 1024 ** 3;

const PROFILE = {
  key: { modelIdentity: "mlx/qwen3-8b", chip: "Apple M4 Max", engineVersion: "2026.11" },
  goal: "fastest" as const,
  chosen: { prefillChunk: 1024, kvPrecision: "int8" as const },
  baseline: { shortPrefillTokensPerSecond: 500, shortDecodeTokensPerSecond: 60, longPrefillTokensPerSecond: 300, longDecodeTokensPerSecond: 40, peakMemoryBytes: 8 * GIB, tokens: [[1]] },
  result: { shortPrefillTokensPerSecond: 650, shortDecodeTokensPerSecond: 75, longPrefillTokensPerSecond: 420, longDecodeTokensPerSecond: 52, peakMemoryBytes: 6 * GIB, tokens: [[1]] },
  candidates: [
    { knobs: {}, status: "baseline" as const, stage: "coarse", peakMemoryBytes: 8 * GIB, measurement: { shortDecodeTokensPerSecond: 60, longDecodeTokensPerSecond: 40, longPrefillTokensPerSecond: 300, tokens: [[1]] } },
    { knobs: { kvPrecision: "int8" as const }, status: "passed" as const, stage: "coarse", peakMemoryBytes: 6 * GIB, measurement: { shortDecodeTokensPerSecond: 72, longDecodeTokensPerSecond: 49, longPrefillTokensPerSecond: 360, tokens: [[1]] } },
    { knobs: { prefillChunk: 1024, kvPrecision: "int8" as const }, status: "passed" as const, stage: "confirm", peakMemoryBytes: 6 * GIB, measurement: { shortDecodeTokensPerSecond: 75, longDecodeTokensPerSecond: 52, longPrefillTokensPerSecond: 420, tokens: [[1]] } },
    { knobs: { kvPrecision: "int4" as const }, status: "rejected" as const, stage: "coarse", reason: "token mismatch" },
  ],
  changes: [{ knob: "KV cache precision", from: "fp16", to: "int8", gainPercent: 22.5, reason: "Lower memory traffic" }],
  noiseBand: 0.02,
  significant: true,
  createdAt: "2026-11-22T12:00:00.000Z",
};

function makeState(loadedId?: string) {
  return {
    process: "running" as const,
    port: 43210,
    version: "2026.11",
    generation: 1,
    status: {
      state: "ready" as const,
      requestsWaiting: 0,
      uptimeSeconds: 120,
      idleUnloadSeconds: 900,
      memory: {
        budgetBytes: 32 * GIB,
        processFootprintBytes: 8 * GIB,
        modelTensorBytes: 6 * GIB,
        kvCacheBytes: 1 * GIB,
        reservedBytes: 1 * GIB,
        availableBytes: 24 * GIB,
        mlxPeakBytes: 7 * GIB,
      },
      conditions: { memoryPressure: 0 },
      ...(loadedId
        ? {
            model: {
              id: loadedId,
              name: loadedId,
              format: "mlx" as const,
              weightsBytes: 5 * GIB,
              contextTokens: 32_768,
              loadSeconds: 1.4,
              supportsTools: true,
            },
          }
        : {}),
    },
  };
}

test("AutoTuneLabSection handles unloaded model selection, loads a model, runs auto-tune, and shows all charts", async () => {
  let loadedId: string | undefined;
  let savedProfile: typeof PROFILE | null = null;
  const calls: string[] = [];

  const service = {
    async getOrvletEngineState() {
      return makeState(loadedId);
    },
    async getLocalMachineMemory() {
      return { totalBytes: 64 * GIB, chipName: "Apple M4 Max" };
    },
    async listOrvletEngineModels() {
      return [
        { id: "mlx-community/Qwen3-8B-4bit", name: "Qwen3 8B", kind: "chat", format: "mlx", sizeBytes: 5 * GIB, contextTokens: 32_768, source: "huggingface", path: "/models/qwen3" },
        { id: "gguf/Llama-3-8B-Q4", name: "Llama 3 8B", kind: "chat", format: "gguf", sizeBytes: 4.8 * GIB, contextTokens: 8192, source: "lmstudio", path: "/models/llama" },
      ];
    },
    async loadOrvletEngineModel(id: string) {
      calls.push(`load:${id}`);
      loadedId = id;
      return makeState(loadedId);
    },
    async orvletEngineTuning(request: Record<string, unknown>) {
      calls.push(`tune:${String(request.action)}`);
      if (request.action === "sampling") return { sampling: [{ name: "temperature", value: 0.6, source: "model card" }] };
      if (request.action === "history") return { history: [] };
      if (request.action === "taskPresets") return { taskPresets: [] };
      if (request.action === "start") {
        savedProfile = PROFILE;
        return { progress: { phase: "done", index: 4, total: 4, candidates: [], profile: savedProfile } };
      }
      return { progress: { phase: savedProfile ? "done" : "idle", index: 0, total: 0, candidates: [], profile: savedProfile } };
    },
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <OrvletIntlProvider>
            <AutoTuneLabSection />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });

    const headerText = container.querySelector('[data-testid="auto-tune-header"]')?.textContent ?? "";
    assert.match(headerText, /Apple M4 Max/u);
    assert.match(headerText, /64\.0 GiB unified RAM/u);
    assert.match(container.textContent ?? "", /Load a model to start auto-tuning/u);

    // Load & prepare for tuning
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="auto-tune-load-model"]')!.click();
    });
    assert.ok(calls.includes("load:mlx-community/Qwen3-8B-4bit"));
    assert.ok(container.querySelector('[data-testid="auto-tune-ready-badge"]'));
    assert.ok(container.querySelector('[data-testid="orvlet-engine-tune"]'));

    // Start auto-tune and verify full explainability suite renders
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-tune"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="tuning-explainability-suite"]'));
    assert.ok(container.querySelector('[data-testid="tuning-waterfall-chart"]'));
    assert.ok(container.querySelector('[data-testid="orvlet-engine-tuning-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-before-after-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-context-scaling-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-memory-speed-chart"]'));
    assert.ok(container.querySelector('[data-testid="tuning-decision-audit-panel"]'));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("OrvletEngineCard exposes Auto-tune action button and preserves tuning disclosure", async () => {
  const service = {
    async getOrvletEngineState() {
      return makeState("mlx-community/Qwen3-8B-4bit");
    },
    async orvletEngineTuning(request: Record<string, unknown>) {
      if (request.action === "sampling") return { sampling: [] };
      if (request.action === "history") return { history: [] };
      if (request.action === "taskPresets") return { taskPresets: [] };
      return { progress: { phase: "idle", index: 0, total: 0, candidates: [], profile: null } };
    },
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as never}>
          <ServiceProvider services={{ providerSettingsService: service } as never}>
            <OrvletIntlProvider>
              <OrvletEngineCard
                providers={[]}
                onAddAsProvider={() => {}}
                creating={false}
                onError={(m) => assert.fail(m)}
              />
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });

    assert.ok(container.querySelector('[data-testid="orvlet-engine-open-autotune"]'), "loaded action bar has Auto-tune button");
    assert.ok(container.querySelector('[data-testid="orvlet-engine-tuning-disclosure"]'), "tuning disclosure testid is preserved");
    assert.ok(container.querySelector('[data-testid="orvlet-engine-autotune-hint"]'), "disclosure summary hint links to Auto-tune Lab");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("speculationSelectionChanged triggers Reload when EAGLE-3 assistant mtpDepth changes", () => {
  const targetId = "mlx-community/Qwen3-8B-4bit";
  const assistantId = "library/eagle3-assistant/_root";
  const installed = [
    {
      id: targetId,
      name: "Qwen3 8B",
      kind: "chat" as const,
      format: "mlx" as const,
      sizeBytes: 5 * GIB,
      contextTokens: 32_768,
      source: "huggingface" as const,
      path: "/models/qwen3",
    },
    {
      id: assistantId,
      name: "EAGLE-3 Assistant",
      kind: "other" as const,
      format: "mlx" as const,
      sizeBytes: 512 * 1024 * 1024,
      source: "huggingface" as const,
      path: "/models/eagle3",
      accelerationComponents: [
        {
          id: "eagle3-qwen3",
          kind: "eagle3-assistant" as const,
          storage: "standalone" as const,
          selectionField: "mtpAssistant" as const,
        },
      ],
    },
  ];
  const loaded = {
    id: targetId,
    name: targetId,
    format: "mlx" as const,
    weightsBytes: 5 * GIB,
    contextTokens: 32_768,
    loadSeconds: 1.4,
    supportsTools: true,
    mtpAssistant: assistantId,
    mtpDepth: 2,
  };

  assert.equal(
    speculationSelectionChanged(
      loaded,
      targetId,
      { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: assistantId, mtpDepth: 2, mtpExplicit: true },
      installed,
    ),
    false,
    "unchanged EAGLE-3 assistant and depth should not demand reload",
  );
  assert.equal(
    speculationSelectionChanged(
      loaded,
      targetId,
      { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: assistantId, mtpDepth: 3, mtpExplicit: true },
      installed,
    ),
    true,
    "changing mtpDepth while EAGLE-3 assistant stays selected in draftModel must enable Reload",
  );
  assert.equal(
    speculationSelectionChanged(
      loaded,
      targetId,
      { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: assistantId, mtpDepth: 4, mtpExplicit: false },
      installed,
    ),
    true,
    "changing mtpDepth for EAGLE-3 assistant enables Reload even when mtpExplicit is false",
  );
  assert.equal(
    speculationSelectionChanged(
      { ...loaded, mtpDepth: 1 },
      targetId,
      { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: assistantId },
      installed,
    ),
    false,
    "default EAGLE-3 depth (1) matches undefined mtpDepth choice",
  );
});
