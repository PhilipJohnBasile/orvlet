// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/commandCenterExecutionActions.test.ts
// specs/command-palette-actions.md: keyboard-first Command Center execution actions for switching
// models (with Loaded resident indicators), switching reasoning depth, and managing Orvlet Engine
// models without passively starting a stopped engine.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ORVLET_ENGINE_TEMPLATE_ID,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import {
  buildCommandCenterExecutionActions,
  executeCommandCenterEngineAction,
  executeCommandCenterModelAction,
  executeCommandCenterThoughtAction,
  filterCommandCenterExecutionActions,
  resolveCommandCenterActiveSelection,
  type CommandCenterEngineService,
} from "../src/command-center/commandCenterExecutionActions.js";
import {
  clearPendingComposerModelHandoff,
  clearPendingComposerThoughtHandoff,
  takePendingComposerModelHandoff,
  takePendingComposerThoughtHandoff,
} from "../src/lib/composerModelHandoff.js";

const GB = 1024 ** 3;

function makeModelSelectionView(): ModelSelectionView {
  return {
    revision: 3,
    effectiveSelection: {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      options: { reasoningLevel: "medium" },
    },
    providers: [
      {
        providerId: "anthropic",
        providerName: "Anthropic",
        templateId: "anthropic",
        config: {
          api: { type: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
          access: { type: "api-key" },
        },
        models: [
          {
            modelId: "claude-sonnet-4-5",
            config: {
              properties: { contextWindow: 200_000, supportsToolCall: true },
              optionSpecs: {
                reasoningLevel: { values: ["disabled", "low", "medium", "high", "xhigh"], map: "{}" },
              },
            },
          },
          {
            modelId: "claude-haiku-hidden",
            config: {
              properties: { contextWindow: 200_000, supportsToolCall: true },
              optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" } },
            },
          },
        ],
      },
      {
        providerId: "orvlet-engine",
        providerName: "Orvlet Engine",
        templateId: ORVLET_ENGINE_TEMPLATE_ID,
        config: {
          api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:48120/v1" },
          access: { type: "api-key" },
        },
        models: [
          {
            modelId: "mlx/qwen3-8b",
            config: {
              properties: { contextWindow: 32_768, supportsToolCall: true },
              optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"], map: "{}" } },
            },
          },
          {
            modelId: "mlx/gemma-4b",
            config: {
              properties: { contextWindow: 32_768, supportsToolCall: true },
              optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" } },
            },
          },
        ],
      },
    ],
  } as unknown as ModelSelectionView;
}

function runningEngineState(loadedId = "mlx/qwen3-8b"): OrvletEngineSupervisorState {
  return {
    process: "running",
    generation: 4,
    port: 48120,
    status: {
      state: "ready",
      model: {
        id: loadedId,
        name: "Qwen3-8B-4bit",
        format: "mlx",
        contextTokens: 32_768,
        weightsBytes: Math.round(4.4 * GB),
        loadedAt: 1,
        loadSeconds: 1.5,
        supportsTools: true,
      },
      memory: {
        budgetBytes: 96 * GB,
        availableBytes: 70 * GB,
        reservedBytes: 5 * GB,
        mlxActiveBytes: 0,
        mlxCacheBytes: 0,
        mlxPeakBytes: 0,
        physicalBytes: 128 * GB,
      },
      conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
      requestsServed: 1,
      requestsWaiting: 0,
      promptReuse: true,
      retainedPromptTokens: 0,
      lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900,
    },
  };
}

function engineModel(id: string, kind: OrvletEngineModel["kind"] = "chat", sizeBytes = 3 * GB): OrvletEngineModel {
  return {
    id,
    name: id.split("/").pop() ?? id,
    source: "orvlet",
    format: "mlx",
    path: `/models/${id}`,
    sizeBytes,
    kind,
    readiness: "ready",
  };
}

test("buildCommandCenterExecutionActions surfaces enabled models with Loaded badge, reasoning depths, and engine controls", () => {
  const view = makeModelSelectionView();
  const activeSelection = resolveCommandCenterActiveSelection(view, null);
  assert.deepEqual(activeSelection, {
    providerId: "anthropic",
    modelId: "claude-sonnet-4-5",
    reasoningLevel: "medium",
  });

  const actions = buildCommandCenterExecutionActions({
    modelSelectionView: view,
    modelPickerVisibility: {
      hidden: [{ providerId: "anthropic", modelId: "claude-haiku-hidden" }],
      pinned: [],
    },
    activeSelection,
    engineState: runningEngineState("mlx/qwen3-8b"),
    installedEngineModels: [
      engineModel("mlx/qwen3-8b", "chat", 4.4 * GB),
      engineModel("mlx/llama-3b", "chat", 2.1 * GB),
      engineModel("mlx/embed-small", "embedding", 0.4 * GB),
    ],
  });

  // Hidden models are excluded; resident local model sorts first with Loaded badge.
  assert.deepEqual(
    actions.models.map((item) => [item.modelId, Boolean(item.resident), item.isCurrent]),
    [
      ["mlx/qwen3-8b", true, false],
      ["claude-sonnet-4-5", false, true],
      ["mlx/gemma-4b", false, false],
    ],
  );
  assert.equal(actions.models[0]?.resident?.residentLabel, "Loaded");

  // Active model's declared reasoning depths appear with friendly labels and current state.
  assert.deepEqual(
    actions.thoughts.map((item) => [item.level, item.label, item.isCurrent]),
    [
      ["disabled", "Off", false],
      ["low", "Low", false],
      ["medium", "Medium", true],
      ["high", "High", false],
      ["xhigh", "Extra high", false],
    ],
  );

  // Engine section offers Unload for the resident model and Load for non-loaded chat models only (no embeddings).
  assert.deepEqual(
    actions.engine.map((item) => [item.kind, item.modelId]),
    [
      ["engine-unload", "mlx/qwen3-8b"],
      ["engine-load", "mlx/llama-3b"],
      ["engine-load", "mlx/gemma-4b"],
    ],
  );
});

test("buildCommandCenterExecutionActions supports model+level typing and stopped-engine load commands without auto-start", () => {
  const view = makeModelSelectionView();
  const activeSelection = resolveCommandCenterActiveSelection(view, null);

  // Typing "sonnet high" yields a one-step model + reasoning selection first.
  const typedActions = buildCommandCenterExecutionActions({
    modelSelectionView: view,
    activeSelection,
    engineState: { process: "stopped", generation: 0 },
    installedEngineModels: [],
    query: "sonnet high",
  });
  assert.equal(typedActions.models[0]?.modelId, "claude-sonnet-4-5");
  assert.equal(typedActions.models[0]?.reasoningLevel, "high");
  assert.equal(typedActions.models[0]?.reasoningLabel, "High");

  // While the engine is stopped, no Unload action is shown, and configured Orvlet Engine models
  // remain loadable from ModelSelectionView without calling listOrvletEngineModels.
  assert.deepEqual(
    typedActions.engine.map((item) => [item.kind, item.modelId]),
    [
      ["engine-load", "mlx/qwen3-8b"],
      ["engine-load", "mlx/gemma-4b"],
    ],
  );

  // Remote workspaces omit local engine actions while keeping model & reasoning switching.
  const remoteActions = buildCommandCenterExecutionActions({
    modelSelectionView: view,
    activeSelection,
    engineState: runningEngineState(),
    canManageLocalEngine: false,
  });
  assert.equal(remoteActions.engine.length, 0);
  assert.ok(remoteActions.models.length > 0);
  assert.ok(remoteActions.thoughts.length > 0);
});

test("filterCommandCenterExecutionActions filters by query tokens and execution dispatches workspace-scoped handoffs", async () => {
  clearPendingComposerModelHandoff();
  clearPendingComposerThoughtHandoff();

  const view = makeModelSelectionView();
  const activeSelection = resolveCommandCenterActiveSelection(view, null);
  const actions = buildCommandCenterExecutionActions({
    modelSelectionView: view,
    activeSelection,
    engineState: runningEngineState("mlx/qwen3-8b"),
    installedEngineModels: [engineModel("mlx/llama-3b")],
    query: "sonnet high",
  });

  const filteredModel = filterCommandCenterExecutionActions(actions, "sonnet high");
  assert.equal(filteredModel.models.length, 1);
  assert.equal(filteredModel.models[0]?.reasoningLevel, "high");

  const workspaceKey = "remote:ssh-box:/srv/repo";
  executeCommandCenterModelAction({ workspaceKey, action: filteredModel.models[0]! });
  // Handoff is scoped to workspaceIdentity, never matching a different workspace with the same path.
  assert.equal(takePendingComposerModelHandoff("/srv/repo"), null);
  const modelHandoff = takePendingComposerModelHandoff(workspaceKey);
  assert.equal(modelHandoff?.providerId, "anthropic");
  assert.equal(modelHandoff?.modelId, "claude-sonnet-4-5");
  assert.equal(modelHandoff?.reasoningLevel, "high");

  const filteredThought = filterCommandCenterExecutionActions(actions, "reasoning extra");
  assert.equal(filteredThought.thoughts.length, 1);
  executeCommandCenterThoughtAction({ workspaceKey, action: filteredThought.thoughts[0]! });
  assert.equal(takePendingComposerThoughtHandoff("/srv/repo"), null);
  const thoughtHandoff = takePendingComposerThoughtHandoff(workspaceKey);
  assert.equal(thoughtHandoff?.reasoningLevel, "xhigh");
  assert.equal(thoughtHandoff?.label, "Extra high");

  // Engine unload & load executors call providerSettingsService and report clear notices.
  const calls: string[] = [];
  const notices: Array<{ message: string; variant?: string }> = [];
  const service: CommandCenterEngineService = {
    async unloadOrvletEngineModel() {
      calls.push("unload");
      return { process: "running", generation: 4 };
    },
    async loadOrvletEngineModel(modelId) {
      calls.push(`load:${modelId}`);
      return runningEngineState(modelId);
    },
  };
  const unloadAction = actions.engine.find((item) => item.kind === "engine-unload")!;
  const loadAction = actions.engine.find((item) => item.kind === "engine-load")!;
  await executeCommandCenterEngineAction({
    service,
    action: unloadAction,
    notify: (message, options) => notices.push({ message, variant: options?.variant }),
  });
  await executeCommandCenterEngineAction({
    service,
    action: loadAction,
    notify: (message, options) => notices.push({ message, variant: options?.variant }),
  });
  assert.deepEqual(calls, ["unload", "load:mlx/llama-3b"]);
  assert.match(notices[0]!.message, /Unloaded Qwen3-8B-4bit/);
  assert.match(notices[1]!.message, /Loading llama-3b/);
  assert.match(notices[2]!.message, /Loaded llama-3b/);
});

test("CommandCenterExecutionResults never calls listOrvletEngineModels unless the engine is already running", async () => {
  const source = await readFile(
    new URL("../src/command-center/CommandCenterExecutionResults.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /if \(state\.process === "running"\)[\s\S]{0,180}listOrvletEngineModels\(false\)/u);
});
