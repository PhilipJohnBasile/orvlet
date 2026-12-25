import assert from "node:assert/strict";
import test from "node:test";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import type { ProviderSettingsFormModel } from "../src/lib/providerSettingsFormTypes.js";

function localModel(personalProperties: Record<string, unknown> = {}): ProviderSettingsFormModel {
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 32_768,
      supportsToolCall: true,
      inputFormat: {
        supportsText: true,
        supportsImage: false,
        supportsVideo: false,
        supportsPdf: false,
      },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 8192, map: "{}" },
    },
  };
  return {
    kind: "candidate",
    modelId: "qwen3.8:27b",
    builtin: false,
    inheritedConfig: inherited as never,
    personalConfig: (Object.keys(personalProperties).length > 0
      ? { properties: personalProperties }
      : {}) as never,
    useRecommendedConfig: true,
    config: {
      ...inherited,
      properties: { ...inherited.properties, ...personalProperties },
    } as never,
    hasPersonalConfig: Object.keys(personalProperties).length > 0,
    executable: true,
    selectable: true,
  };
}

function commit(model: ProviderSettingsFormModel, toolCallingValue: "native" | "text" | "off") {
  const draft = { ...createProviderModelDraftValues(model), toolCallingValue };
  const result = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(result.status, "commit");
  return result.status === "commit" ? result.model : undefined!;
}

test("tool calling starts at the model's default: Native with tool calling, Off without", () => {
  assert.equal(createProviderModelDraftValues(localModel()).toolCallingValue, "native");
  assert.equal(
    createProviderModelDraftValues(localModel({ supportsToolCall: false })).toolCallingValue,
    "text",
  );
  assert.equal(
    createProviderModelDraftValues(localModel({ supportsToolCall: false, toolCalling: "text" }))
      .toolCallingValue,
    "text",
  );
});

test("choosing Off stores it; choosing the default (Text) removes it and keeps other settings", () => {
  const off = commit(localModel({ supportsToolCall: false, memoryBytes: 4_000_000_000 }), "off");
  assert.equal(off.personalConfig.properties?.toolCalling, "off");
  assert.equal(off.personalConfig.properties?.memoryBytes, 4_000_000_000);
  const back = commit(localModel({ supportsToolCall: false, toolCalling: "off" }), "text");
  assert.equal(back.personalConfig.properties?.toolCalling, undefined);
  const nativeOff = commit(localModel(), "off");
  assert.equal(nativeOff.personalConfig.properties?.toolCalling, "off");
});

test("a model in fixed (manual) configuration keeps its tool calling and reported memory", () => {
  const model = {
    ...localModel({ supportsToolCall: false, memoryBytes: 4_000_000_000 }),
    useRecommendedConfig: false,
  };
  const draft = {
    ...createProviderModelDraftValues(model),
    useRecommendedConfigValue: false,
    contextWindowValue: "16384",
    maxOutputTokensValue: "8192",
    reasoningLevelMapValue: "{}",
    toolCallingValue: "off" as const,
  };
  const result = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(result.status, "commit");
  if (result.status === "commit") {
    assert.equal(result.model.personalConfig.properties?.toolCalling, "off");
    assert.equal(result.model.personalConfig.properties?.memoryBytes, 4_000_000_000);
  }
});
