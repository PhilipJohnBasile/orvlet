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

function commit(model: ProviderSettingsFormModel, promptProfileValue: "auto" | "full" | "compact") {
  const draft = { ...createProviderModelDraftValues(model), promptProfileValue };
  const result = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(result.status, "commit");
  return result.status === "commit" ? result.model : undefined!;
}

test("edit format (specs/hashline-edits.md): starts at Replace, Line anchors is stored, Replace removes it", () => {
  assert.equal(createProviderModelDraftValues(localModel()).editFormatValue, "replace");
  const model = localModel({ contextWindow: 16_384 });
  const hashline = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: { ...createProviderModelDraftValues(model), editFormatValue: "hashline" },
  });
  assert.equal(hashline.status, "commit");
  const stored = hashline.status === "commit" ? hashline.model : undefined!;
  assert.equal(stored.personalConfig.properties?.editFormat, "hashline");
  assert.equal(createProviderModelDraftValues(stored).editFormatValue, "hashline");
  const back = resolveProviderModelDraftCommit({
    currentModel: stored,
    draft: { ...createProviderModelDraftValues(stored), editFormatValue: "replace" },
  });
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.editFormat, undefined);
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.contextWindow, 16_384);
});

test("tool set (specs/flint-model-library.md, row 2134): starts at All tools, Coding agent is stored, All tools removes it", () => {
  assert.equal(createProviderModelDraftValues(localModel()).toolProfileValue, "all");
  const model = localModel({ contextWindow: 16_384 });
  const coding = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: { ...createProviderModelDraftValues(model), toolProfileValue: "coding-agent" },
  });
  assert.equal(coding.status, "commit");
  const stored = coding.status === "commit" ? coding.model : undefined!;
  assert.equal(stored.personalConfig.properties?.toolProfile, "coding-agent");
  assert.equal(createProviderModelDraftValues(stored).toolProfileValue, "coding-agent");
  const back = resolveProviderModelDraftCommit({
    currentModel: stored,
    draft: { ...createProviderModelDraftValues(stored), toolProfileValue: "all" },
  });
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.toolProfile, undefined);
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.contextWindow, 16_384);
});

test("Anthropic request rules (specs/anthropic-5x-compatibility.md): starts at Auto, an override is stored, Auto removes it", () => {
  assert.equal(createProviderModelDraftValues(localModel()).anthropicRequestRulesValue, "auto");
  const model = localModel({ contextWindow: 16_384 });
  const forced = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: { ...createProviderModelDraftValues(model), anthropicRequestRulesValue: "5x" },
  });
  assert.equal(forced.status, "commit");
  const stored = forced.status === "commit" ? forced.model : undefined!;
  assert.equal(stored.personalConfig.properties?.anthropicRequestRules, "5x");
  assert.equal(createProviderModelDraftValues(stored).anthropicRequestRulesValue, "5x");
  const back = resolveProviderModelDraftCommit({
    currentModel: stored,
    draft: { ...createProviderModelDraftValues(stored), anthropicRequestRulesValue: "auto" },
  });
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.anthropicRequestRules, undefined);
  assert.equal(back.status === "commit" && back.model.personalConfig.properties?.contextWindow, 16_384);
});

test("prompt size starts at Auto when the model has no stored preference", () => {
  assert.equal(createProviderModelDraftValues(localModel()).promptProfileValue, "auto");
  assert.equal(
    createProviderModelDraftValues(localModel({ promptProfile: "full" })).promptProfileValue,
    "full",
  );
});

test("choosing Full or Compact stores it in the model's personal configuration", () => {
  const full = commit(localModel(), "full");
  assert.equal(full.personalConfig.properties?.promptProfile, "full");
  assert.equal(full.config.properties?.promptProfile, "full");
  const compact = commit(localModel({ promptProfile: "full" }), "compact");
  assert.equal(compact.personalConfig.properties?.promptProfile, "compact");
});

test("choosing Auto removes the stored preference and keeps other personal settings", () => {
  const auto = commit(localModel({ promptProfile: "compact", contextWindow: 16_384 }), "auto");
  assert.equal(auto.personalConfig.properties?.promptProfile, undefined);
  assert.equal(auto.config.properties?.promptProfile, undefined);
});

test("a model in fixed (manual) configuration keeps its prompt size", () => {
  const model = { ...localModel(), useRecommendedConfig: false };
  const draft = {
    ...createProviderModelDraftValues(model),
    useRecommendedConfigValue: false,
    contextWindowValue: "32768",
    maxOutputTokensValue: "8192",
    reasoningLevelMapValue: "{}",
    promptProfileValue: "compact" as const,
  };
  const result = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(result.status, "commit");
  if (result.status === "commit") {
    assert.equal(result.model.personalConfig.properties?.promptProfile, "compact");
  }
});
