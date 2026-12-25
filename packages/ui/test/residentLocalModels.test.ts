// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/residentLocalModels.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineSupervisorState } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { buildRegistryModelSelectGroups } from "../src/lib/modelSelectionGroups.js";
import {
  residentAnnotationForModel,
  resolveResidentLocalModelIndex,
} from "../src/lib/residentLocalModels.js";

function makeView(): ModelSelectionView {
  return {
    revision: 1,
    providers: [
      {
        providerId: "orvlet-engine",
        providerName: "Orvlet Engine",
        templateId: "orvlet-engine",
        config: {
          api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" },
          access: { type: "api-key" },
        },
        models: [
          {
            modelId: "mlx-community/Qwen3-4B-4bit",
            config: { properties: { contextWindow: 32_768, supportsToolCall: true } },
          },
          {
            modelId: "fast-qwen",
            config: { properties: { contextWindow: 32_768, supportsToolCall: true } },
          },
          {
            modelId: "orvlet/gemma-3-4b",
            config: { properties: { contextWindow: 8_192, supportsToolCall: false } },
          },
        ],
      },
      {
        providerId: "cloud-openai",
        providerName: "Cloud Provider",
        templateId: "openai",
        config: {
          api: { type: "openai-chat-completions", baseUrl: "https://api.example.com/v1" },
          access: { type: "api-key" },
        },
        models: [
          {
            // Identical modelId string on a cloud provider must never receive a local resident pill.
            modelId: "mlx-community/Qwen3-4B-4bit",
            config: { properties: { contextWindow: 32_768, supportsToolCall: true } },
          },
        ],
      },
    ],
  } as unknown as ModelSelectionView;
}

test("resolveResidentLocalModelIndex returns null when the engine is stopped, unavailable, or idle without a model", () => {
  assert.equal(resolveResidentLocalModelIndex(undefined), null);
  assert.equal(resolveResidentLocalModelIndex({ process: "stopped", generation: 0 }), null);
  assert.equal(resolveResidentLocalModelIndex({ process: "unavailable", generation: 0 }), null);
  assert.equal(
    resolveResidentLocalModelIndex({
      process: "running",
      generation: 1,
      status: { state: "idle" },
    } as unknown as OrvletEngineSupervisorState),
    null,
  );
});

test("buildRegistryModelSelectGroups marks resident Orvlet Engine models (id + preset alias) and group, never cloud models", () => {
  const engineState = {
    process: "running",
    generation: 2,
    status: {
      state: "ready",
      model: {
        id: "mlx-community/Qwen3-4B-4bit",
        name: "Qwen3-4B-4bit",
        alias: "fast-qwen",
        adapter: "law-v1",
        format: "mlx",
        contextTokens: 32_768,
        weightsBytes: 2_600_000_000,
        loadedAt: 1,
        loadSeconds: 0.8,
        supportsTools: true,
      },
    },
  } as unknown as OrvletEngineSupervisorState;

  const index = resolveResidentLocalModelIndex(engineState);
  assert.ok(index);
  assert.equal(index.displayName, "Qwen3-4B-4bit");
  assert.equal(index.adapterId, "law-v1");
  assert.equal(index.engineModelIds.has("mlx-community/Qwen3-4B-4bit"), true);
  assert.equal(index.engineModelIds.has("fast-qwen"), true);

  const view = makeView();
  const groups = buildRegistryModelSelectGroups("orvlet" as never, view, index);
  const engineGroup = groups.find((group) => group.key === "registry-provider:orvlet-engine");
  const cloudGroup = groups.find((group) => group.key === "registry-provider:cloud-openai");

  assert.ok(engineGroup);
  assert.equal(engineGroup.residentLabel, "Loaded");
  assert.match(engineGroup.residentTitle ?? "", /Qwen3-4B-4bit.*law-v1/);

  const residentBase = engineGroup.items.find((item) => item.key.endsWith(":mlx-community/Qwen3-4B-4bit"));
  const residentAlias = engineGroup.items.find((item) => item.key.endsWith(":fast-qwen"));
  const unloadedLocal = engineGroup.items.find((item) => item.key.endsWith(":orvlet/gemma-3-4b"));

  assert.equal(residentBase?.residentLabel, "Loaded");
  assert.match(residentBase?.residentTitle ?? "", /adapter law-v1/);
  assert.match(residentBase?.residentTitle ?? "", /2\.4 GB/);
  assert.equal(residentAlias?.residentLabel, "Loaded");
  assert.equal(unloadedLocal?.residentLabel, undefined);

  assert.ok(cloudGroup);
  assert.equal(cloudGroup.residentLabel, undefined);
  assert.equal(cloudGroup.items[0]?.residentLabel, undefined);

  // Recent lookup follows the exact same template + id rule.
  assert.equal(
    residentAnnotationForModel(view, "orvlet-engine", "mlx-community/Qwen3-4B-4bit", index)?.residentLabel,
    "Loaded",
  );
  assert.equal(
    residentAnnotationForModel(view, "cloud-openai", "mlx-community/Qwen3-4B-4bit", index),
    null,
  );
});
