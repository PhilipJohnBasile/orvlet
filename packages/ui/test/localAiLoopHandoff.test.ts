// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/localAiLoopHandoff.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel, OrvletEngineSupervisorState, TrainingJob, TrainingStateView } from "@orvlet/shared";
import type { LocalRuntimeModel, LocalRuntimeStatus, ProviderSettingsView } from "@orvlet/services";
import {
  clearPendingComposerModelHandoff,
  composerHandoffWorkspaceKey,
  hasModelInSelectionView,
  peekPendingComposerModelHandoff,
  requestComposerModelHandoff,
  takePendingComposerModelHandoff,
} from "../src/lib/composerModelHandoff.js";
import {
  activateLocalRuntimeModelForChat,
  activateOrvletEngineModelForChat,
  activateStudioJobForChat,
  resolveStudioJobActivationTarget,
  type LocalModelHandoffService,
} from "../src/lib/localModelHandoff.js";

function makeEngineModel(overrides: Partial<OrvletEngineModel> = {}): OrvletEngineModel {
  return {
    id: "orvlet/legal-qwen-fused",
    name: "legal-qwen-fused",
    source: "orvlet",
    format: "mlx",
    path: "/Users/test/.orvlet/models/legal-qwen-fused",
    sizeBytes: 4_000_000_000,
    kind: "chat",
    readiness: "ready",
    contextTokens: 32_768,
    capabilities: ["text", "tools", "reasoning"],
    ...overrides,
  } as OrvletEngineModel;
}

function makeRunningState(model?: { id: string; adapter?: string | null }): OrvletEngineSupervisorState {
  return {
    process: "running",
    generation: 1,
    port: 48120,
    status: {
      state: model ? "ready" : "idle",
      ...(model
        ? {
            model: {
              id: model.id,
              name: model.id,
              format: "mlx",
              contextTokens: 32_768,
              weightsBytes: 4_000_000_000,
              loadedAt: 1,
              loadSeconds: 1.2,
              supportsTools: true,
              ...(model.adapter !== undefined ? { adapter: model.adapter } : {}),
            },
          }
        : {}),
      memory: {
        budgetBytes: 32_000_000_000,
        freeBytes: 24_000_000_000,
        reservedBytes: 4_000_000_000,
      },
      conditions: { memoryPressure: "normal", thermalState: "nominal", lowPowerMode: false },
      requestsServed: 0,
      requestsWaiting: 0,
      promptReuse: true,
      retainedPromptTokens: 0,
      lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900,
    },
  } as unknown as OrvletEngineSupervisorState;
}

function createFakeHandoffService(options: {
  initialView?: ProviderSettingsView;
  engineState?: OrvletEngineSupervisorState;
  engineModels?: readonly OrvletEngineModel[];
} = {}) {
  let view: ProviderSettingsView =
    options.initialView ??
    ({
      revision: 1,
      providerOrder: [],
      providerTemplates: [
        {
          templateId: "orvlet-engine",
          templateNameMap: { "en-US": "Orvlet Engine" },
          config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
        },
        {
          templateId: "ollama",
          templateNameMap: { "en-US": "Ollama" },
          config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" } },
        },
      ],
      providers: [],
    } as unknown as ProviderSettingsView);

  let engineState = options.engineState ?? makeRunningState();
  const engineModels = options.engineModels ?? [];
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const service: LocalModelHandoffService = {
    async getView() {
      calls.push({ method: "getView", args: [] });
      return view;
    },
    async createPersonalProvider(input) {
      calls.push({ method: "createPersonalProvider", args: [input] });
      const providerId = `${input?.templateId ?? "custom"}-1` as never;
      const template = view.providerTemplates.find((entry) => entry.templateId === input?.templateId);
      view = {
        ...view,
        revision: view.revision + 1,
        providers: [
          ...view.providers,
          {
            providerId,
            templateId: input?.templateId,
            providerName: input?.templateId ?? "Custom",
            enabled: true,
            executable: true,
            personalConfig: template?.config ?? {},
            effectiveConfig: template?.config ?? {},
            issues: [],
            models: [],
          } as never,
        ],
      };
      return { providerId, view };
    },
    async savePersonalProviderOverlay(providerId, config, metadata) {
      calls.push({ method: "savePersonalProviderOverlay", args: [providerId, config, metadata] });
      view = {
        ...view,
        revision: view.revision + 1,
        providers: view.providers.map((provider) =>
          provider.providerId === providerId
            ? {
                ...provider,
                enabled: metadata?.enabled ?? provider.enabled,
                personalConfig: config,
                effectiveConfig: { ...provider.effectiveConfig, ...config },
              }
            : provider,
        ),
      };
      return view;
    },
    async addDiscoveredModels(providerId, runtime, models) {
      calls.push({ method: "addDiscoveredModels", args: [providerId, runtime, models] });
      view = {
        ...view,
        revision: view.revision + 1,
        providers: view.providers.map((provider) =>
          provider.providerId === providerId
            ? {
                ...provider,
                models: [
                  ...provider.models,
                  ...models.map((model) => ({
                    kind: "candidate" as const,
                    modelId: model.modelId as never,
                    builtin: false,
                    effectiveBuiltinConfig: {},
                    effectiveConfig: {},
                    enabled: true,
                    executable: true,
                    selectable: true,
                    issues: [],
                  })),
                ],
              }
            : provider,
        ),
      };
      return view;
    },
    async addPersonalModel(providerId, modelId, config, useRecommendedConfig) {
      calls.push({ method: "addPersonalModel", args: [providerId, modelId, config, useRecommendedConfig] });
      view = {
        ...view,
        revision: view.revision + 1,
        providers: view.providers.map((provider) =>
          provider.providerId === providerId
            ? {
                ...provider,
                models: [
                  ...provider.models,
                  {
                    kind: "candidate" as const,
                    modelId,
                    builtin: false,
                    effectiveBuiltinConfig: {},
                    effectiveConfig: config,
                    enabled: true,
                    executable: true,
                    selectable: true,
                    issues: [],
                  },
                ],
              }
            : provider,
        ),
      };
      return view;
    },
    async setPersonalModelEnabled(providerId, modelId, enabled) {
      calls.push({ method: "setPersonalModelEnabled", args: [providerId, modelId, enabled] });
      view = {
        ...view,
        revision: view.revision + 1,
        providers: view.providers.map((provider) =>
          provider.providerId === providerId
            ? {
                ...provider,
                models: provider.models.map((model) =>
                  model.modelId === modelId ? { ...model, enabled } : model,
                ),
              }
            : provider,
        ),
      };
      return view;
    },
    async getOrvletEngineState() {
      calls.push({ method: "getOrvletEngineState", args: [] });
      return engineState;
    },
    async listOrvletEngineModels(refresh) {
      calls.push({ method: "listOrvletEngineModels", args: [refresh] });
      return engineModels;
    },
    async loadOrvletEngineModel(model, contextTokens, loadOptions) {
      calls.push({ method: "loadOrvletEngineModel", args: [model, contextTokens, loadOptions] });
      engineState = makeRunningState({ id: model, adapter: loadOptions?.adapter ?? null });
      return engineState;
    },
    async loadLocalModel(target) {
      calls.push({ method: "loadLocalModel", args: [target] });
    },
  };

  return { service, calls, getViewSnapshot: () => view };
}

test("composerModelHandoff scopes requests by workspaceIdentity || workspacePath and consumes once", () => {
  clearPendingComposerModelHandoff();
  assert.equal(composerHandoffWorkspaceKey("/repo", "remote:ssh-1:/repo"), "remote:ssh-1:/repo");
  assert.equal(composerHandoffWorkspaceKey("/repo", "   "), "/repo");
  assert.equal(composerHandoffWorkspaceKey("", undefined), null);

  requestComposerModelHandoff(
    {
      workspaceKey: "remote:ssh-1:/repo",
      providerId: "orvlet-engine",
      modelId: "orvlet/qwen",
      label: "Qwen",
    },
    1_000,
  );
  // Same filesystem path without the remote identity must never steal the handoff.
  assert.equal(peekPendingComposerModelHandoff("/repo", 2_000), null);
  assert.equal(peekPendingComposerModelHandoff("remote:ssh-1:/repo", 2_000)?.modelId, "orvlet/qwen");
  assert.equal(takePendingComposerModelHandoff("remote:ssh-1:/repo", 2_000)?.providerId, "orvlet-engine");
  assert.equal(takePendingComposerModelHandoff("remote:ssh-1:/repo", 2_000), null);

  // Expired requests drop automatically.
  requestComposerModelHandoff(
    { workspaceKey: "/local", providerId: "orvlet-engine", modelId: "orvlet/qwen" },
    1_000,
  );
  assert.equal(peekPendingComposerModelHandoff("/local", 40_000), null);

  assert.equal(
    hasModelInSelectionView(
      { providers: [{ providerId: "orvlet-engine", models: [{ modelId: "orvlet/qwen" }] }] },
      "orvlet-engine",
      "orvlet/qwen",
    ),
    true,
  );
  assert.equal(
    hasModelInSelectionView(
      { providers: [{ providerId: "orvlet-engine", models: [{ modelId: "orvlet/other" }] }] },
      "orvlet-engine",
      "orvlet/qwen",
    ),
    false,
  );
});

test("resolveStudioJobActivationTarget distinguishes LoRA adapters, full fine-tunes, fused models, and non-chat outputs", () => {
  const baseJob = { id: "job-1", name: "law-v1", state: "completed", createdAt: 1, updatedAt: 2, attempt: 1 } as const;
  const loraState: Pick<TrainingStateView, "adapters"> = {
    adapters: [
      {
        path: "/adapters/law-v1",
        sizeBytes: 50_000_000,
        record: {
          id: "law-v1",
          name: "law-v1",
          baseModel: "mlx-community/Qwen3-4B-4bit",
          datasetName: "law.jsonl",
          datasetSHA256: "a".repeat(64),
          trainExamples: 100,
          iterations: 100,
          finalTrainLoss: 1.2,
          finalValidLoss: 1.1,
          createdAt: 1,
          hyperparameters: { fineTuneType: "lora" },
        },
      } as never,
    ],
  };

  assert.deepEqual(
    resolveStudioJobActivationTarget(
      { ...baseJob, kind: "train", adapterId: "law-v1", baseModel: "mlx-community/Qwen3-4B-4bit" } as TrainingJob,
      loraState,
      [],
    ),
    {
      kind: "adapter",
      baseModelId: "mlx-community/Qwen3-4B-4bit",
      adapterId: "law-v1",
      adapterName: "law-v1",
      displayLabel: "law-v1 on Qwen3-4B-4bit",
    },
  );

  const fullFineTuneState: Pick<TrainingStateView, "adapters"> = {
    adapters: [
      {
        path: "/adapters/full-v1",
        sizeBytes: 500_000_000,
        record: {
          id: "full-v1",
          name: "full-v1",
          baseModel: "mlx-community/Qwen3-4B",
          hyperparameters: { fineTuneType: "full" },
        },
      } as never,
    ],
  };
  const fullTarget = resolveStudioJobActivationTarget(
    { ...baseJob, kind: "train", name: "full-v1", adapterId: "full-v1", baseModel: "mlx-community/Qwen3-4B" } as TrainingJob,
    fullFineTuneState,
    [],
  );
  assert.equal(fullTarget.kind, "unsupported");
  if (fullTarget.kind === "unsupported") {
    assert.match(fullTarget.reason, /Fuse/i);
  }

  const fusedModel = makeEngineModel({
    id: "orvlet/law-v1-fused",
    name: "law-v1-fused",
    path: "/Users/test/.orvlet/models/law-v1-fused",
  });
  const fusedTarget = resolveStudioJobActivationTarget(
    {
      ...baseJob,
      kind: "fuse",
      name: "law-v1-fused",
      outputPath: "/Users/test/.orvlet/models/law-v1-fused/",
    } as TrainingJob,
    { adapters: [] },
    [fusedModel],
  );
  assert.equal(fusedTarget.kind, "model");
  if (fusedTarget.kind === "model") {
    assert.equal(fusedTarget.model.id, "orvlet/law-v1-fused");
  }

  const embeddingModel = makeEngineModel({
    id: "orvlet/embed-q4",
    kind: "embedding",
    path: "/Users/test/.orvlet/models/embed-q4",
  });
  const embeddingTarget = resolveStudioJobActivationTarget(
    { ...baseJob, kind: "quantize", name: "embed-q4", outputPath: "/Users/test/.orvlet/models/embed-q4" } as TrainingJob,
    { adapters: [] },
    [embeddingModel],
  );
  assert.equal(embeddingTarget.kind, "unsupported");
});

test("activateStudioJobForChat loads adapter with base model, creates engine provider, and registers model", async () => {
  const baseEngineModel = makeEngineModel({
    id: "mlx-community/Qwen3-4B-4bit",
    name: "Qwen3-4B-4bit",
    source: "huggingface",
  });
  const fake = createFakeHandoffService({ engineModels: [baseEngineModel] });
  const result = await activateStudioJobForChat({
    service: fake.service,
    job: {
      id: "j-train",
      kind: "train",
      name: "support-lora",
      state: "completed",
      createdAt: 1,
      updatedAt: 2,
      attempt: 1,
      adapterId: "support-lora",
      baseModel: "mlx-community/Qwen3-4B-4bit",
    } as TrainingJob,
    state: {
      adapters: [
        {
          path: "/adapters/support-lora",
          sizeBytes: 24_000_000,
          record: {
            id: "support-lora",
            name: "support-lora",
            baseModel: "mlx-community/Qwen3-4B-4bit",
            hyperparameters: { fineTuneType: "lora" },
          },
        } as never,
      ],
    },
    locale: "en-US",
  });

  assert.equal(result.providerId, "orvlet-engine-1");
  assert.equal(result.modelId, "mlx-community/Qwen3-4B-4bit");
  assert.equal(result.adapterId, "support-lora");
  assert.deepEqual(
    fake.calls.map((entry) => entry.method),
    [
      "listOrvletEngineModels",
      "getOrvletEngineState",
      "loadOrvletEngineModel",
      "getView",
      "createPersonalProvider",
      "addDiscoveredModels",
    ],
  );
  const loadCall = fake.calls.find((entry) => entry.method === "loadOrvletEngineModel");
  assert.deepEqual(loadCall?.args, ["mlx-community/Qwen3-4B-4bit", undefined, { adapter: "support-lora" }]);
});

test("activateOrvletEngineModelForChat skips reload when already resident and re-enables disabled provider & model", async () => {
  const model = makeEngineModel({ id: "orvlet/qwen-4bit" });
  const fake = createFakeHandoffService({
    engineState: makeRunningState({ id: "orvlet/qwen-4bit" }),
    initialView: {
      revision: 3,
      providerOrder: ["orvlet-engine" as never],
      providerTemplates: [],
      providers: [
        {
          providerId: "orvlet-engine" as never,
          templateId: "orvlet-engine",
          providerName: "Orvlet Engine",
          enabled: false,
          executable: false,
          personalConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
          effectiveConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
          issues: [],
          models: [
            {
              kind: "candidate",
              modelId: "orvlet/qwen-4bit" as never,
              builtin: false,
              effectiveBuiltinConfig: {},
              effectiveConfig: {},
              enabled: false,
              executable: true,
              selectable: false,
              issues: [],
            },
          ],
        },
      ],
    } as unknown as ProviderSettingsView,
  });

  const result = await activateOrvletEngineModelForChat({
    service: fake.service,
    modelId: "orvlet/qwen-4bit",
    engineModel: model,
    currentEngineState: makeRunningState({ id: "orvlet/qwen-4bit" }),
  });

  assert.equal(result.providerId, "orvlet-engine");
  assert.equal(result.modelId, "orvlet/qwen-4bit");
  assert.equal(
    fake.calls.some((entry) => entry.method === "loadOrvletEngineModel"),
    false,
    "already-resident model should not be reloaded unnecessarily",
  );
  assert.equal(
    fake.calls.some((entry) => entry.method === "savePersonalProviderOverlay"),
    true,
    "disabled engine provider must be re-enabled",
  );
  assert.equal(
    fake.calls.some((entry) => entry.method === "setPersonalModelEnabled"),
    true,
    "disabled model entry must be re-enabled",
  );
});

test("activateLocalRuntimeModelForChat loads Ollama model, creates provider with custom port, and refuses key-gated runtimes without a provider", async () => {
  const ollamaRuntime: LocalRuntimeStatus = {
    runtime: "ollama",
    templateId: "ollama",
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11435",
    requiresApiKey: false,
    models: [],
    notes: [],
    manageable: true,
    management: {
      pull: true,
      cancelPull: true,
      load: true,
      loadKeepAlive: true,
      unload: true,
      delete: true,
      contextCopy: true,
    },
  };
  const ollamaModel: LocalRuntimeModel = {
    modelId: "qwen3:8b",
    kind: "chat",
    loaded: false,
    supportsToolCall: true,
  };
  const fake = createFakeHandoffService();
  const activated = await activateLocalRuntimeModelForChat({
    service: fake.service,
    runtime: ollamaRuntime,
    model: ollamaModel,
    locale: "en-US",
  });

  assert.equal(activated.providerId, "ollama-1");
  assert.equal(activated.modelId, "qwen3:8b");
  assert.deepEqual(
    fake.calls.map((entry) => entry.method),
    [
      "loadLocalModel",
      "getView",
      "createPersonalProvider",
      "savePersonalProviderOverlay",
      "addDiscoveredModels",
    ],
  );

  // A runtime requiring an API key without an existing provider refuses cleanly.
  await assert.rejects(
    () =>
      activateLocalRuntimeModelForChat({
        service: fake.service,
        runtime: { ...ollamaRuntime, templateId: "rec", name: "rec", baseUrl: "http://127.0.0.1:11500", requiresApiKey: true, manageable: false, management: { pull: false, cancelPull: false, load: false, loadKeepAlive: false, unload: false, delete: false, contextCopy: false } },
        model: { modelId: "flint", kind: "chat", loaded: true },
      }),
    /requires an API key/i,
  );
});

test("activateOrvletEngineModelForChat looks up engine metadata when omitted and refreshes bare reasoning entries", async () => {
  const inkling = makeEngineModel({
    id: "library/my-models/mlx-community--Inkling-2-Mini-oQ4e-mtp",
    name: "Inkling-2-Mini-oQ4e-mtp",
    capabilities: ["text", "tools", "reasoning", "vision"],
  });

  // 1. When engineModel is omitted (e.g. Use in chat on loaded row before model list loads),
  //    handoff fetches engine models and registers full discovered capabilities rather than a bare entry.
  const freshFake = createFakeHandoffService({
    engineState: makeRunningState({ id: inkling.id }),
    engineModels: [inkling],
  });
  await activateOrvletEngineModelForChat({
    service: freshFake.service,
    modelId: inkling.id,
    currentEngineState: makeRunningState({ id: inkling.id }),
  });
  assert.equal(
    freshFake.calls.some((entry) => entry.method === "listOrvletEngineModels"),
    true,
  );
  assert.equal(
    freshFake.calls.some((entry) => entry.method === "addDiscoveredModels"),
    true,
    "should register via addDiscoveredModels instead of bare addPersonalModel",
  );
  assert.equal(
    freshFake.calls.some((entry) => entry.method === "addPersonalModel"),
    false,
  );

  // 2. When a bare existing model entry has only reasoningLevel ["default"], Use in chat refreshes it.
  const bareExistingFake = createFakeHandoffService({
    engineState: makeRunningState({ id: inkling.id }),
    engineModels: [inkling],
    initialView: {
      revision: 2,
      providerOrder: ["orvlet-engine" as never],
      providerTemplates: [],
      providers: [
        {
          providerId: "orvlet-engine" as never,
          templateId: "orvlet-engine",
          providerName: "Orvlet Engine",
          enabled: true,
          executable: true,
          personalConfig: {},
          effectiveConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
          issues: [],
          models: [
            {
              kind: "candidate",
              modelId: inkling.id as never,
              builtin: false,
              effectiveBuiltinConfig: {},
              effectiveConfig: {
                optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" } },
              },
              enabled: true,
              executable: true,
              selectable: true,
              issues: [],
            },
          ],
        },
      ],
    } as unknown as ProviderSettingsView,
  });

  await activateOrvletEngineModelForChat({
    service: bareExistingFake.service,
    modelId: inkling.id,
    currentEngineState: makeRunningState({ id: inkling.id }),
  });
  const refreshCall = bareExistingFake.calls.find((entry) => entry.method === "addDiscoveredModels");
  assert.ok(refreshCall, "existing bare reasoning entry must be refreshed via addDiscoveredModels");
  const discoveredList = refreshCall.args[2] as Array<{ modelId: string; supportsReasoning?: boolean }>;
  assert.equal(discoveredList[0]?.modelId, inkling.id);
  assert.equal(discoveredList[0]?.supportsReasoning, true);
});
