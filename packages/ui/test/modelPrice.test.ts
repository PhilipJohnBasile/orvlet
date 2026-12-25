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

function commitPrice(
  model: ProviderSettingsFormModel,
  priceValue: { inputPerMillion: string; outputPerMillion: string; cachedInputPerMillion: string; cacheWritePerMillion: string },
) {
  const draft = { ...createProviderModelDraftValues(model), priceValue };
  return resolveProviderModelDraftCommit({ currentModel: model, draft });
}

const EMPTY_PRICE = { inputPerMillion: "", outputPerMillion: "", cachedInputPerMillion: "", cacheWritePerMillion: "" };

// specs/model-cost-and-budgets.md "Price".
test("a model without a stored price starts with empty price inputs, never a guess", () => {
  assert.deepEqual(createProviderModelDraftValues(localModel()).priceValue, EMPTY_PRICE);
  assert.deepEqual(
    createProviderModelDraftValues(localModel({ price: { inputPerMillion: 0.2, outputPerMillion: 0.6 } }))
      .priceValue,
    { inputPerMillion: "0.2", outputPerMillion: "0.6", cachedInputPerMillion: "", cacheWritePerMillion: "" },
  );
});

test("entering a price stores only the fields the user filled in", () => {
  const result = commitPrice(localModel(), { ...EMPTY_PRICE, inputPerMillion: "3", cachedInputPerMillion: ".3" });
  assert.equal(result.status, "commit");
  if (result.status !== "commit") return;
  assert.deepEqual(result.model.personalConfig.properties?.price, {
    inputPerMillion: 3,
    cachedInputPerMillion: 0.3,
  });
  assert.deepEqual(result.model.config.properties?.price, { inputPerMillion: 3, cachedInputPerMillion: 0.3 });
});

test("clearing every price input removes the price and keeps other personal settings", () => {
  const result = commitPrice(
    localModel({ price: { inputPerMillion: 1 }, promptProfile: "compact" }),
    EMPTY_PRICE,
  );
  assert.equal(result.status, "commit");
  if (result.status !== "commit") return;
  assert.equal(result.model.personalConfig.properties?.price, undefined);
  assert.equal(result.model.personalConfig.properties?.promptProfile, "compact");
});

test("a price that is not a non-negative number is rejected", () => {
  for (const value of ["-1", "abc", "1e3", "$2", "2,000000"]) {
    const result = commitPrice(localModel(), { ...EMPTY_PRICE, outputPerMillion: value });
    assert.deepEqual(result, { status: "invalid", field: "price" }, value);
  }
});
