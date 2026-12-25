import assert from "node:assert/strict";
import test from "node:test";
import type { ModelConfigObject } from "@orvlet/provider";
import {
  listModelCapabilityChips,
  modelConfigCapabilityFacts,
} from "../src/lib/modelCapabilityChips.js";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import type { ProviderSettingsFormModel } from "../src/lib/providerSettingsFormTypes.js";

// specs/provider-neutral-models.md, Model presentation and Model discovery: the Tools chip follows
// the model's tool-calling flag, and a flag stored by discovery survives editing the model.

const hasTools = (config: unknown) =>
  listModelCapabilityChips(modelConfigCapabilityFacts(config as ModelConfigObject)).some(
    (chip) => chip.kind === "tools",
  );

test("the Tools chip shows only when tool calling is true, for discovered and saved models alike", () => {
  for (const [supportsToolCall, expected] of [
    [true, true],
    [false, false],
    [undefined, false],
  ] as const) {
    const discovered = listModelCapabilityChips(
      supportsToolCall === undefined ? {} : { supportsToolCall },
    ).some((chip) => chip.kind === "tools");
    assert.equal(discovered, expected, `discovered ${String(supportsToolCall)}`);
    const saved = hasTools(
      supportsToolCall === undefined ? { properties: {} } : { properties: { supportsToolCall } },
    );
    assert.equal(saved, expected, `saved ${String(supportsToolCall)}`);
  }
});

function manualModel(personalToolCall?: boolean): ProviderSettingsFormModel {
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 32_768,
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 8192, map: "{}" },
    },
  };
  const personalProperties = {
    contextWindow: 32_768,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: false,
    inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
    ...(personalToolCall === undefined ? {} : { supportsToolCall: personalToolCall }),
  };
  return {
    kind: "candidate",
    modelId: "discovered-model",
    builtin: false,
    inheritedConfig: inherited as never,
    personalConfig: {
      properties: personalProperties,
      optionSpecs: {
        reasoningLevel: { values: ["default"], map: "{}" },
        maxOutputTokens: { max: 8192 },
      },
    } as never,
    useRecommendedConfig: false,
    config: {
      ...inherited,
      properties: {
        ...inherited.properties,
        ...(personalToolCall === undefined ? {} : { supportsToolCall: personalToolCall }),
      },
    } as never,
    hasPersonalConfig: true,
    executable: true,
    selectable: true,
  };
}

function commitContextWindow(model: ProviderSettingsFormModel, contextWindowValue: string) {
  const draft = {
    ...createProviderModelDraftValues(model),
    useRecommendedConfigValue: false,
    contextWindowValue,
    maxOutputTokensValue: "8192",
    reasoningLevelMapValue: "{}",
  };
  const result = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(result.status, "commit");
  return result.status === "commit" ? result.model : undefined!;
}

test("editing a model keeps the tool-calling flag discovery stored", () => {
  const edited = commitContextWindow(manualModel(false), "16384");
  assert.equal(edited.personalConfig.properties?.contextWindow, 16_384);
  assert.equal(edited.personalConfig.properties?.supportsToolCall, false);
  assert.equal(hasTools(edited.config), false);
});

test("editing a model never freezes the recommended tool-calling value", () => {
  const edited = commitContextWindow(manualModel(), "16384");
  assert.equal("supportsToolCall" in (edited.personalConfig.properties ?? {}), false);
  assert.equal(hasTools(edited.config), true);
});
