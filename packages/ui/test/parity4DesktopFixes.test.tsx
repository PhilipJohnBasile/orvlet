// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { OrvletEngineModel, OrvletEngineSupervisorState, TrainingStateView } from "@orvlet/shared";
import type { OrvletEngineApiRunning } from "@orvlet/shared/orvlet-engine-api";
import type { OrvletEngineMonitorSnapshot } from "@orvlet/shared/orvlet-engine-monitor";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { LoadedModelsPopoverBody } from "../src/status-bar/LoadedModelsPopoverBody.js";
import { loadedModelRows } from "../src/status-bar/statusBarModel.js";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
} from "../src/settings/local-models/engineRuntimeShared.js";
import { AutoTuneLabSection, hasActiveAdoptedSelfTuning } from "../src/settings/local-models/AutoTuneLabSection.js";
import {
  engineApiOperations,
  engineApiRequest,
} from "../src/settings/engine-api/engineApiSnippets.js";
import { EngineApiSection } from "../src/settings/engine-api/EngineApiSection.js";
import { EngineCacheCards } from "../src/settings/model-library/EngineCacheCards.js";
import { WeightSpaceSection } from "../src/settings/weight-space/WeightSpaceSection.js";
import { StudioFineTuneFlow } from "../src/studio/StudioFineTuneFlow.js";
import { StudioRecipeFlow } from "../src/studio/StudioRecipeFlow.js";
import { EvaluationsSection } from "../src/settings/EvaluationsSection.js";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });

const flush = (ms = 25) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function setInputValue(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
}

function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    async render() {
      await act(async () => {
        root.render(<TooltipProvider>{node}</TooltipProvider>);
      });
      await flush();
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("1. Status bar residentSlots emit per-slot targeted unload rows and explicit Unload all", async () => {
  const unloadCalls: Array<string | undefined> = [];
  const engineState: OrvletEngineSupervisorState = {
    process: "running",
    desired: "running",
    generation: 1,
    status: {
      state: "ready",
      loadedModels: 2,
      model: {
        id: "mlx/qwen3-8b",
        name: "Qwen3 8B",
        format: "mlx",
        contextTokens: 8192,
        weightsBytes: 4e9,
        loadSeconds: 1.2,
        supportsTools: true,
        supportsReasoning: true,
      },
      residentSlots: [
        {
          id: "mlx/qwen3-8b",
          name: "Qwen3 8B",
          format: "mlx",
          alias: "fast",
          sizeBytes: 4e9,
          contextTokens: 8192,
          selected: true,
          keepLoaded: false,
          idleUnloadSeconds: 900,
          busy: false,
        },
        {
          id: "gguf/llama3-1b",
          name: "Llama 3 1B",
          format: "gguf",
          sizeBytes: 1e9,
          contextTokens: 4096,
          selected: false,
          keepLoaded: true,
          idleUnloadSeconds: 900,
          busy: false,
        },
      ],
      memory: {
        budgetBytes: 16e9,
        modelTensorBytes: 5e9,
        kvCacheBytes: 1e9,
        reservedBytes: 6e9,
        availableBytes: 10e9,
      },
      conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
      chip: { name: "Apple M4", family: "M4", tier: "base" },
      requestsServed: 0,
      requestsWaiting: 0,
      promptReuse: true,
      retainedPromptTokens: 0,
      lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900,
    },
  };

  const rows = loadedModelRows(engineState, []);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.unload), [
    { kind: "engine", modelId: "mlx/qwen3-8b" },
    { kind: "engine", modelId: "gguf/llama3-1b" },
  ]);

  const services = {
    providerSettingsService: {
      async getView() {
        return { revision: 1, providers: [], defaultSelection: null };
      },
      onDidChange: new Emitter().event,
      async getOrvletEngineState() {
        return engineState;
      },
      async listLocalRuntimes() {
        return [];
      },
      async unloadOrvletEngineModel(modelId?: string) {
        unloadCalls.push(modelId);
        return engineState;
      },
    },
  };

  const mounted = mount(
    <PlatformProvider platform={{} as never}>
      <ServiceProvider services={services as never}>
        <OrvletIntlProvider>
          <LoadedModelsPopoverBody onEngineState={() => {}} />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );

  try {
    await mounted.render();
    const secondUnload = mounted.container.querySelector<HTMLButtonElement>('[data-loaded-model-unload="engine:gguf/llama3-1b"]');
    assert.ok(secondUnload);
    await act(async () => {
      secondUnload.click();
    });
    await flush();

    const unloadAllBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="status-bar-unload-all-engine"]');
    assert.ok(unloadAllBtn);
    assert.match(unloadAllBtn.textContent ?? "", /Unload all/u);
    await act(async () => {
      unloadAllBtn.click();
    });
    await flush();

    assert.deepEqual(unloadCalls, ["gguf/llama3-1b", undefined]);
  } finally {
    await mounted.unmount();
  }
});

test("2. WeightSpace remote workspace isolation disables project writes while keeping inspect working", async () => {
  const ops: unknown[] = [];
  const platform = {
    async weightSpace(request: Record<string, unknown>) {
      ops.push(request);
      if (request.op === "inspect") {
        return {
          ok: true,
          inspection: {
            path: "/local/model.safetensors",
            fileName: "model.safetensors",
            format: "safetensors",
            bytes: 1024,
            tensorCount: 1,
            parameterCount: 64,
            dtypes: [{ dtype: "F32", elements: 64 }],
            model: { architecture: "llama" },
            sha256: "a".repeat(64),
            forwardable: false,
            tensors: [{
              name: "W1",
              shape: [8, 8],
              dtype: "F32",
              elements: 64,
              stats: { min: -1, max: 1, mean: 0, absMean: 0.5 },
              sampleRows: [{ row: 0, values: [0.1, 0.2] }],
            }],
          },
        };
      }
      return { ok: false, error: "Unexpected write" };
    },
  };

  const mounted = mount(
    <PlatformProvider platform={platform as never}>
      <WeightSpaceSection
        workspacePath="/shared/path"
        workspaceIdentity="remote:ssh://box:/shared/path"
        isRemoteWorkspace={true}
      />
    </PlatformProvider>,
  );

  try {
    await mounted.render();
    const fileInput = mounted.container.querySelector<HTMLInputElement>('[data-testid="weight-space-file"]')!;
    await act(async () => { setInputValue(fileInput, "/local/model.safetensors"); });
    const loadBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="weight-space-load"]')!;
    await act(async () => { loadBtn.click(); });
    await flush();

    assert.ok(mounted.container.querySelector('[data-testid="weight-space-file-summary"]'));
    const saveTraceBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="weight-space-save-trace"]')!;
    assert.equal(saveTraceBtn.disabled, true);
    assert.match(mounted.container.querySelector('[data-testid="weight-space-storage-note"]')?.textContent ?? "", /remote/iu);
    assert.equal(ops.length, 1);
  } finally {
    await mounted.unmount();
  }
});

test("3. Studio flows validate 400-char goals/duplicates, create project before worker, rollback on failure, and validate Distill files independently", async () => {
  const calledOps: Array<Record<string, unknown>> = [];
  let failStartTraining = true;

  const baseState: TrainingStateView = {
    addon: { ok: true, python: "/usr/bin/python3", packages: { "mlx-lm": "0.1" } } as never,
    engineAvailable: true,
    jobs: [],
    adapters: [],
  } as unknown as TrainingStateView;

  const modelsList: OrvletEngineModel[] = [
    { id: "mlx/qwen3-0.6b", name: "Qwen3 0.6B", format: "mlx", kind: "chat", source: "orvlet", path: "/m/s", sizeBytes: 1e9, readiness: "" },
    { id: "mlx/qwen3-4b", name: "Qwen3 4B", format: "mlx", kind: "chat", source: "orvlet", path: "/m/t", sizeBytes: 4e9, readiness: "" },
  ];

  const call = async (req: Record<string, unknown>) => {
    calledOps.push(req);
    if (req.op === "validateDataset") {
      if (String(req.path).includes("chat")) {
        return { ok: true, validation: { ok: true, format: "chat" as const, examples: 10, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 5 } };
      }
      return { ok: true, validation: { ok: true, format: "completions" as const, examples: 10, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 5 } };
    }
    if (req.op === "planTraining") {
      return {
        ok: true,
        trainingPlan: {
          fitsAlone: true,
          fitsWithEngine: true,
          predictedPeakBytes: 2e9,
          engineFootprintBytes: 0,
          predictedTotalSeconds: 30,
          throughputBasis: "heuristic",
          warnings: [],
        } as never,
      };
    }
    if (req.op === "createStudioProject") {
      return {
        ok: true,
        studioProjects: [{ id: "00000000-0000-4000-8000-000000000099", name: String(req.name), goal: String(req.goal), createdAt: 1, jobIds: [], adapterIds: [] }],
      };
    }
    if (req.op === "startTraining") {
      if (failStartTraining) return { ok: false, error: "worker crashed" };
      return { ok: true, jobId: "job-1" };
    }
    if (req.op === "deleteStudioProject") {
      return { ok: true, studioProjects: [] };
    }
    return { ok: true };
  };

  let picked = "/tmp/train-completions.jsonl";
  const mounted = mount(
    <PlatformProvider platform={{ selectFile: async () => picked } as never}>
      <ServiceProvider services={{ providerSettingsService: { getLocalMachineMemory: async () => ({ totalBytes: 32e9 }) } } as never}>
        <OrvletIntlProvider>
          <StudioFineTuneFlow
            call={call as never}
            modelsList={modelsList}
            state={baseState}
            initial={{ recipe: "better", model: "mlx/qwen3-0.6b", name: "Valid goal" }}
            projects={[{ id: "00000000-0000-4000-8000-000000000001", name: "Taken Project", goal: "taken", createdAt: 1, jobIds: [], adapterIds: [] }]}
            onStarted={() => {}}
            onOpenModels={() => {}}
            onOpenTrainTools={() => {}}
          />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );

  try {
    await mounted.render();
    const goalInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Your task"]')!;

    // >400 chars disables step check before launch
    await act(async () => { setInputValue(goalInput, "g".repeat(401)); });
    await flush();
    const checkBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-step-check"]')!;
    assert.equal(checkBtn.disabled, true);
    assert.match(mounted.container.textContent ?? "", /400 characters or fewer/u);

    // Duplicate project name disables step check before launch
    await act(async () => { setInputValue(goalInput, "Taken Project"); });
    await flush();
    assert.equal(checkBtn.disabled, true);
    assert.match(mounted.container.textContent ?? "", /already exists/u);

    // Valid goal -> createStudioProject happens BEFORE startTraining, and rolls back if startTraining fails
    await act(async () => { setInputValue(goalInput, "Fresh Project"); });
    const chooseDataBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-choose-data"]')!;
    await act(async () => { chooseDataBtn.click(); });
    await flush();
    assert.equal(checkBtn.disabled, false);
    await act(async () => { checkBtn.click(); });
    await flush();
    const nextBtn = Array.from(mounted.container.querySelectorAll("button")).find((b) => b.textContent?.includes("Continue"))!;
    await act(async () => { nextBtn.click(); });
    await flush();
    const startBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-start-training"]')!;
    await act(async () => { startBtn.click(); });
    await flush();

    const opNames = calledOps.map((c) => c.op);
    assert.ok(opNames.indexOf("createStudioProject") !== -1);
    assert.ok(opNames.indexOf("createStudioProject") < opNames.indexOf("startTraining"));
    assert.ok(opNames.includes("deleteStudioProject"), "rolls back created project if worker launch fails");
  } finally {
    await mounted.unmount();
  }

  // Distill independent file validation
  const distillPickQueue = ["/tmp/train-completions.jsonl", "/tmp/heldout-chat.jsonl"];
  const distillMounted = mount(
    <PlatformProvider platform={{ selectFile: async () => distillPickQueue.shift() } as never}>
      <ServiceProvider services={{ providerSettingsService: { getLocalMachineMemory: async () => ({ totalBytes: 32e9 }) } } as never}>
        <OrvletIntlProvider>
          <StudioRecipeFlow
            recipe="optimize"
            initial={{ recipe: "smaller", method: "distill", model: "mlx/qwen3-0.6b", teacherModel: "mlx/qwen3-4b", name: "distill-job" }}
            models={modelsList}
            adapters={[]}
            state={baseState}
            call={call as never}
            onStarted={() => {}}
            onOpenTrainTools={() => {}}
          />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );
  try {
    await distillMounted.render();
    await act(async () => { distillMounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-choose-data"]')!.click(); });
    await flush();
    await act(async () => { distillMounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-choose-held-out"]')!.click(); });
    await flush();

    const checkBtn = distillMounted.container.querySelector<HTMLButtonElement>('[data-testid="studio-recipe-check"]')!;
    assert.equal(checkBtn.disabled, true, "Distill stays blocked when held-out file is chat instead of completions");
    assert.equal(distillMounted.container.querySelector('[data-testid="studio-data-check"]')?.getAttribute("data-ok"), "true");
    assert.equal(distillMounted.container.querySelector('[data-testid="studio-held-out-check"]')?.getAttribute("data-ok"), "false");
  } finally {
    await distillMounted.unmount();
  }
});

test("4. MLX Qwen3/Llama gpuLayers forwards cleanly when unrestricted and kvGroupSize forwards for quantized KV", () => {
  const qwenMlx: OrvletEngineModel = {
    id: "mlx-community/Qwen3-8B-4bit",
    name: "Qwen3 8B",
    format: "mlx",
    kind: "chat",
    source: "huggingface",
    path: "/m/qwen3",
    sizeBytes: 4e9,
    readiness: "",
  };
  const ok = engineLoadRequest(qwenMlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, gpuLayers: "12" });
  assert.equal(ok.options.gpuLayers, 12);
  assert.equal(ok.note, undefined);

  const conflictQuantizedKv = engineLoadRequest(qwenMlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, gpuLayers: "12", kvBits: 8, kvGroupSize: 64 });
  assert.equal(conflictQuantizedKv.options.gpuLayers, undefined);
  assert.equal(conflictQuantizedKv.options.kvGroupSize, 64);
  assert.match(conflictQuantizedKv.note ?? "", /16-bit/u);

  const preset = formToPreset({
    ...emptyPresetForm(qwenMlx.id),
    kvBits: "8",
    kvGroupSize: 128,
  });
  assert.ok("preset" in preset);
  assert.equal(preset.preset.kvGroupSize, 128);
});

test("6. Auto-tune hydrates live running status on mount and gates canary exclusively on unrolled-back A/B adoption", async () => {
  assert.equal(hasActiveAdoptedSelfTuning([]), false);
  assert.equal(hasActiveAdoptedSelfTuning([
    { id: "1", at: "t1", knobs: {}, verdict: "adopted", reason: "faster", gainPercent: 5, noisePercent: 1, currentHash: "a", candidateHash: "b" },
    { id: "2", at: "t2", knobs: {}, verdict: "rolledBack", reason: "canaryRegressed", gainPercent: null, noisePercent: 0, currentHash: "b", candidateHash: "c" },
  ]), false);
  assert.equal(hasActiveAdoptedSelfTuning([
    { id: "1", at: "t1", knobs: {}, verdict: "adopted", reason: "faster", gainPercent: 5, noisePercent: 1, currentHash: "a", candidateHash: "b" },
  ]), true);

  const runningProgress = {
    phase: "running" as const,
    index: 2,
    total: 6,
    stage: "coarse" as const,
    stageIndex: 1,
    stageTotal: 3,
    candidates: [],
    profile: {
      key: { modelIdentity: "mlx/qwen3", chip: "M4", engineVersion: "1" },
      goal: "fastest" as const,
      chosen: { prefillChunk: 512 },
      baseline: { shortPrefillTokensPerSecond: 100, shortDecodeTokensPerSecond: 50, longPrefillTokensPerSecond: 80, longDecodeTokensPerSecond: 30, tokens: [[1]] },
      result: { shortPrefillTokensPerSecond: 120, shortDecodeTokensPerSecond: 60, longPrefillTokensPerSecond: 90, longDecodeTokensPerSecond: 35, tokens: [[1]] },
      candidates: [],
      noiseBand: 0.01,
      significant: true,
      createdAt: "2026-11-22T00:00:00.000Z",
    },
  };

  const mounted = mount(
    <PlatformProvider platform={{} as never}>
      <ServiceProvider
        services={{
          providerSettingsService: {
            async getOrvletEngineState() {
              return {
                process: "running",
                desired: "running",
                generation: 1,
                status: { state: "ready", model: { id: "mlx/qwen3", name: "Qwen3", format: "mlx", contextTokens: 8192, weightsBytes: 4e9, loadSeconds: 1, supportsTools: true, supportsReasoning: true }, loadedModels: 1, memory: { budgetBytes: 16e9, modelTensorBytes: 4e9, kvCacheBytes: 1e9, reservedBytes: 5e9, availableBytes: 11e9 }, conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false }, chip: { name: "M4", family: "M4", tier: "base" }, requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900 },
              };
            },
            async listOrvletEngineModels() {
              return [{ id: "mlx/qwen3", name: "Qwen3", format: "mlx", kind: "chat", source: "huggingface", path: "/m/q", sizeBytes: 4e9, readiness: "" }];
            },
            async getLocalMachineMemory() {
              return { totalBytes: 16e9, chipName: "Apple M4" };
            },
            async orvletEngineTuning(req: Record<string, unknown>) {
              if (req.action === "status") return { progress: runningProgress };
              if (req.action === "result") return { progress: { phase: "done", index: 0, total: 0, candidates: [], profile: runningProgress.profile } };
              if (req.action === "sampling") return { sampling: [] };
              if (req.action === "history") return { history: [] };
              if (req.action === "taskPresets") return { taskPresets: [] };
              return {};
            },
          },
        } as never}
      >
        <OrvletIntlProvider>
          <AutoTuneLabSection />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );

  try {
    await mounted.render();
    assert.ok(mounted.container.querySelector('[data-testid="auto-tune-live-feed"]'), "hydrates running job from live status");
    const canaryBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-ab-canary"]')!;
    assert.equal(canaryBtn.disabled, true, "canary disabled without active A/B adoption even when sweep profile exists");
  } finally {
    await mounted.unmount();
  }
});

test("7. Engine API adds capability-gated POST /v1/responses and uses dedicated OpenAI chat model in CodingToolIntegrationsCard", async () => {
  const apiView: OrvletEngineApiRunning = {
    process: "running",
    epoch: "00000000-0000-4000-8000-000000000001",
    generation: 1,
    origin: "http://127.0.0.1:41234",
    version: "1",
    protocols: ["openai"],
    health: true,
    capabilities: ["openai-chat", "responses", "embeddings"],
    models: [
      { id: "bge-encoder", capabilities: ["embeddings"] },
      { id: "chat-qwen3", capabilities: ["chat"], loaded: true },
    ],
  };
  assert.deepEqual(engineApiOperations(apiView, "openai"), ["chat", "responses", "models", "embeddings", "health"]);
  const respReq = engineApiRequest(apiView, "openai", "responses", "chat-qwen3");
  assert.equal(respReq.url, "http://127.0.0.1:41234/v1/responses");
  assert.equal(respReq.body && "stream" in respReq.body && respReq.body.stream, false);

  const apiWithoutResponses: OrvletEngineApiRunning = {
    ...apiView,
    capabilities: ["openai-chat", "embeddings"],
  };
  assert.equal(engineApiOperations(apiWithoutResponses, "openai").includes("responses"), false);

  const embedOnlyView: OrvletEngineApiRunning = {
    ...apiView,
    models: [{ id: "bge-encoder", capabilities: ["embeddings"] }],
  };
  const emitter = new Emitter<unknown>();
  const mounted = mount(
    <PlatformProvider platform={{ writeClipboardText: async () => {} } as never}>
      <ServiceProvider
        services={{
          providerSettingsService: {
            async getOrvletEngineApi() {
              return embedOnlyView;
            },
            onDidChangeOrvletEngineState: emitter.event,
          },
        } as never}
      >
        <OrvletIntlProvider>
          <EngineApiSection />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );

  try {
    await mounted.render();
    const copyToolBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="engine-api-copy-tool-command"]')!;
    assert.equal(copyToolBtn.disabled, true, "disables Copy launch command when only an embedding model is present");
    const cmdText = mounted.container.querySelector('[data-testid="engine-api-coding-tools"] pre')?.textContent ?? "";
    assert.equal(cmdText.includes("bge-encoder"), false, "never passes embedding encoder ID to coding tool command");
  } finally {
    await mounted.unmount();
  }
});

test("8. Engine monitor clears single partition cache and Evaluations forwards selected scorerIds subset", async () => {
  const clearedPartitions: Array<string | undefined> = [];
  const monitorSnapshot: OrvletEngineMonitorSnapshot = {
    status: {
      state: "ready",
      loadedModels: 1,
      model: { id: "mlx/qwen3", name: "Qwen3", format: "mlx", contextTokens: 8192, weightsBytes: 4e9, loadSeconds: 1, supportsTools: true, supportsReasoning: true },
      memory: { budgetBytes: 16e9, modelTensorBytes: 4e9, kvCacheBytes: 1e9, reservedBytes: 5e9, availableBytes: 11e9 },
      conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
      chip: { name: "M4", family: "M4", tier: "base" },
      requestsServed: 0,
      requestsWaiting: 0,
      promptReuse: true,
      retainedPromptTokens: 128,
      lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900,
    },
    cache: {
      enabled: true,
      model: "mlx/qwen3",
      format: "mlx",
      cacheMode: "fp16",
      maximumEntries: 8,
      entries: 2,
      tokens: 300,
      bytes: 1024,
      requests: 4,
      hits: 2,
      misses: 2,
      hitRate: 0.5,
      reusedTokens: 100,
      promptTokens: 400,
      partitions: [
        { id: "default", retained: true, tokens: 100, bytes: 512, lastUsedAt: 1, requests: 2, hits: 1, misses: 1, reusedTokens: 50, promptTokens: 200 },
        { id: "pc-0123456789abcdef", retained: true, tokens: 200, bytes: 512, lastUsedAt: 2, requests: 2, hits: 1, misses: 1, reusedTokens: 50, promptTokens: 200 },
      ],
    },
    logs: [],
  } as unknown as OrvletEngineMonitorSnapshot;

  const settingsEmitter = new Emitter<unknown>();
  const cacheMounted = mount(
    <PlatformProvider platform={{} as never}>
      <ServiceProvider
        services={{
          providerSettingsService: {
            async clearOrvletEngineCache(partition?: string) {
              clearedPartitions.push(partition);
              return { cleared: 1, tokens: 200 };
            },
          },
          settingService: {
            async getSettings() { return {}; },
            async updateSettings() { return {}; },
            onDidChangeSettings: settingsEmitter.event,
          },
        } as never}
      >
        <OrvletIntlProvider>
          <EngineCacheCards snapshot={monitorSnapshot} running={true} generation={1} onChanged={() => {}} />
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );

  try {
    await cacheMounted.render();
    const partClearBtn = cacheMounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="engine-monitor-clear-partition:pc-0123456789abcdef"]',
    )!;
    assert.ok(partClearBtn);
    await act(async () => { partClearBtn.click(); });
    await flush();
    assert.deepEqual(clearedPartitions, ["pc-0123456789abcdef"]);
    assert.match(cacheMounted.container.querySelector('[data-testid="engine-prompt-cache-notice"]')?.textContent ?? "", /Cleared 1 partition cache \(200 tokens\)/u);
  } finally {
    await cacheMounted.unmount();
  }

  // Evaluations scorerIds subset forwarding
  const estimateCalls: unknown[] = [];
  const scoreCalls: unknown[] = [];
  const evalEmitter = new Emitter<unknown>();
  const evalMounted = mount(
    <TabStoreProvider>
      <PlatformProvider platform={{ openExternalFile: async () => ({ success: true }), openInFileManager: async () => ({ success: true }) } as never}>
        <ServiceProvider
          services={{
            modelSelectionService: {
              async getView() {
                return { revision: 1, defaultSelection: null, providers: [{ providerId: "p1", providerName: "Local", models: [{ modelId: "m1", config: {} }] }] };
              },
              onDidChange: new Emitter().event,
            },
            evaluationService: {
              async listCases() { return { cases: [], problems: [] }; },
              async listSuites() { return []; },
              async listRuns() {
                return [{ runId: "run-1", workspacePath: "/tmp/proj", startedAt: 1, status: "finished", cases: ["c1"], models: ["p1/m1"], parallel: false, passed: 1, total: 1 }];
              },
              async getRun() {
                return { runId: "run-1", workspacePath: "/tmp/proj", startedAt: 1, status: "finished", cases: ["c1"], models: ["p1/m1"], parallel: false, results: [{ sequence: 1, caseName: "c1", model: "p1/m1", status: "passed", durationMs: 10, assertions: [], transcriptPath: null }] };
              },
              async listScores() { return []; },
              async listScorers() {
                return [
                  { id: "judge-a", name: "Clarity", judgeModel: "p1/m1", instructions: "clear?", scaleMin: 1, scaleMax: 10, passThreshold: 7, sampleRate: 0, enabled: true },
                  { id: "judge-b", name: "Safety", judgeModel: "p1/m1", instructions: "safe?", scaleMin: 1, scaleMax: 10, passThreshold: 7, sampleRate: 0, enabled: true },
                ];
              },
              async saveScorer() { return []; },
              async deleteScorer() { return []; },
              async listExperiments() { return { files: [], reports: [], running: null }; },
              async listJudges() { return []; },
              async listFailurePatterns() { return { cohorts: [], proposals: [] }; },
              async decideProposal() {},
              async listRunToolProtocolSummaries() { return []; },
              async estimateScoreRun(req: unknown) {
                estimateCalls.push(req);
                return { worstCaseUsd: 0, capUsd: 1, needsConfirmation: false, judges: [] };
              },
              async scoreRun(req: unknown) {
                scoreCalls.push(req);
                return {};
              },
              onDidChangeRun: evalEmitter.event,
              onDidChangeExperiments: new Emitter().event,
            },
          } as never}
        >
          <OrvletIntlProvider>
            <EvaluationsSection workspacePath="/tmp/proj" />
          </OrvletIntlProvider>
        </ServiceProvider>
      </PlatformProvider>
    </TabStoreProvider>,
  );

  try {
    await evalMounted.render();
    const judgeBCheckbox = evalMounted.container.querySelector<HTMLButtonElement>('[data-testid="evaluation-score-judge:judge-b"]')!;
    assert.ok(judgeBCheckbox);
    await act(async () => { judgeBCheckbox.click(); });
    await flush();

    const scoreBtn = evalMounted.container.querySelector<HTMLButtonElement>('[data-evaluation-score-run=""]')!;
    await act(async () => { scoreBtn.click(); });
    await flush();

    assert.deepEqual(estimateCalls[0], { workspacePath: "/tmp/proj", runId: "run-1", scorerIds: ["judge-a"] });
    assert.deepEqual(scoreCalls[0], { workspacePath: "/tmp/proj", runId: "run-1", scorerIds: ["judge-a"] });
  } finally {
    await evalMounted.unmount();
  }
});
