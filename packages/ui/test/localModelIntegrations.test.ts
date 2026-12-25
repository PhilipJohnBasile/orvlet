// Parallel requests field, Ollama Keep loaded and the fit badge input
// (specs/provider-neutral-models.md "Parallel requests", "Local models page";
// specs/local-model-agent-aids.md "Ollama keep-alive for agent sessions").
import assert from "node:assert/strict";
import test from "node:test";
import { parseMaxParallelRequests } from "../src/settings/model-provider-section/ProviderParallelRequestsField.js";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import { modelFitInput } from "../src/settings/local-models/ModelFitBadge.js";
import { estimateModelFit } from "@orvlet/shared";
import { runtimeManagement } from "../src/settings/local-models/localModelsShared.js";
import type { ProviderSettingsFormModel } from "../src/lib/providerSettingsFormTypes.js";

test("Parallel requests accepts 1 to 64, clears when empty and rejects anything else", () => {
  assert.deepEqual(parseMaxParallelRequests(""), { ok: true, limit: null });
  assert.deepEqual(parseMaxParallelRequests(" 4 "), { ok: true, limit: 4 });
  assert.equal(parseMaxParallelRequests("0").ok, false);
  assert.equal(parseMaxParallelRequests("65").ok, false);
  assert.equal(parseMaxParallelRequests("1.5").ok, false);
  assert.equal(parseMaxParallelRequests("many").ok, false);
});

function ollamaModel(personalProperties: Record<string, unknown> = {}): ProviderSettingsFormModel {
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 32_768,
      supportsToolCall: true,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" }, maxOutputTokens: { max: 8192, map: "{}" } },
  };
  return {
    kind: "candidate",
    modelId: "qwen3.8:27b-nvfp4",
    builtin: false,
    inheritedConfig: inherited as never,
    personalConfig: (Object.keys(personalProperties).length > 0 ? { properties: personalProperties } : {}) as never,
    useRecommendedConfig: true,
    config: { ...inherited, properties: { ...inherited.properties, ...personalProperties } } as never,
    hasPersonalConfig: Object.keys(personalProperties).length > 0,
    executable: true,
    selectable: true,
  };
}

test("Keep loaded is stored as properties.ollamaKeepAlive and none removes it", () => {
  const model = ollamaModel();
  assert.equal(createProviderModelDraftValues(model).ollamaKeepAliveValue, "none");
  const set = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: { ...createProviderModelDraftValues(model), ollamaKeepAliveValue: "2h" },
  });
  assert.equal(set.status, "commit");
  const saved = set.status === "commit" ? set.model : undefined!;
  assert.equal((saved.personalConfig.properties as { ollamaKeepAlive?: string }).ollamaKeepAlive, "2h");

  const withValue = ollamaModel({ ollamaKeepAlive: "-1" });
  assert.equal(createProviderModelDraftValues(withValue).ollamaKeepAliveValue, "-1");
  const cleared = resolveProviderModelDraftCommit({
    currentModel: withValue,
    draft: { ...createProviderModelDraftValues(withValue), ollamaKeepAliveValue: "none" },
  });
  const clearedModel = cleared.status === "commit" ? cleared.model : undefined!;
  assert.equal((clearedModel.personalConfig.properties as { ollamaKeepAlive?: string } | undefined)?.ollamaKeepAlive, undefined);
});

test("fit input uses a loaded model's measured memory and otherwise its reported size", () => {
  assert.deepEqual(modelFitInput({ loaded: true, memoryBytes: 10, sizeBytes: 8, contextWindow: 4096 }, 100), {
    loadedBytes: 10,
    weightsBytes: 8,
    contextTokens: 4096,
    totalMemoryBytes: 100,
  });
  assert.deepEqual(modelFitInput({ loaded: false, modelMemoryBytes: 7, kvCacheBytesPerToken: 2 }, 100), {
    weightsBytes: 7,
    kvCacheBytesPerToken: 2,
    totalMemoryBytes: 100,
  });
  assert.deepEqual(modelFitInput({}, undefined), {});
});

test("fit input for an unloaded Ollama model without num_ctx assumes Ollama's default context", () => {
  const GIB = 1024 ** 3;
  const model = {
    loaded: false,
    sizeBytes: 20 * GIB,
    kvCacheBytesPerToken: 98_304,
    contextWindow: 262_144,
    defaultServingContext: { runtimeVersion: "0.34.1" },
  };
  // 16 GB Mac: Ollama's 4K tier, not the 262K trained maximum.
  const small = modelFitInput(model, 16 * GIB);
  assert.equal(small.contextTokens, 4096);
  assert.match(small.contextNote ?? "", /Ollama's documented default context/);
  assert.equal(modelFitInput(model, 48 * GIB).contextTokens, 32_768);
  assert.equal(modelFitInput(model, 128 * GIB).contextTokens, 262_144);
  // Versions before the GPU-memory tiers default to 4K.
  assert.equal(modelFitInput({ ...model, defaultServingContext: { runtimeVersion: "0.9.0" } }, 128 * GIB).contextTokens, 4096);
  // A default the server showed on a loaded model wins, capped at the model's own maximum.
  const measured = modelFitInput({ ...model, defaultServingContext: { tokens: 65_536 } }, 16 * GIB);
  assert.equal(measured.contextTokens, 65_536);
  assert.match(measured.contextNote ?? "", /as a loaded model shows/);
  assert.equal(modelFitInput({ ...model, contextWindow: 8192, defaultServingContext: { tokens: 65_536 } }, 16 * GIB).contextTokens, 8192);
  const explanation = estimateModelFit(small).explanation;
  assert.match(explanation, /for a 4K context \(Ollama's documented default context/);
});

test("a Host of an earlier build that only says manageable keeps the Ollama actions", () => {
  const base = { templateId: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiType: "openai-chat-completions", runtime: "ollama", modelIds: [], models: [], notes: [] } as const;
  assert.equal(runtimeManagement({ ...base, manageable: true }).delete, true);
  assert.equal(runtimeManagement({ ...base, manageable: true }).contextCopy, false);
  assert.equal(runtimeManagement({ ...base, manageable: false }).pull, false);
});
