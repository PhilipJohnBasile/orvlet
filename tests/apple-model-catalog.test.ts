import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseOrvletBuiltinModelConfigRules } from "../packages/provider/src/index.ts";

const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);

for (const modelId of ["apple-foundation-model", "apple-foundation-model-content-tagging"]) {
  test(`${modelId} does not inherit unsupported generic reasoning or a 32K response budget`, () => {
    const model = rules.resolve({
      providerId: "qa-apple", modelId, templateId: "apple-foundation-models",
      apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:18191/v1",
    });
    assert.equal(model.enabled, true);
    assert.equal(model.properties?.contextWindow, 8192);
    assert.deepEqual(model.optionSpecs?.reasoningLevel?.values, ["disabled"]);
    assert.equal(model.optionSpecs?.reasoningLevel?.map, "{}");
    assert.equal(model.optionSpecs?.maxOutputTokens?.max, 2048);
    assert.ok(model.optionSpecs?.maxOutputTokens?.map, "The API-specific token mapping remains inherited");
  });
}

test("Apple on-device overrides do not enable or invent limits for Private Cloud Compute", () => {
  const cloud = rules.resolve({
    providerId: "qa-apple", modelId: "apple-private-cloud-compute", templateId: "apple-foundation-models",
    apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:18191/v1",
  });
  assert.equal(cloud.enabled, false);
  assert.deepEqual(cloud.optionSpecs?.reasoningLevel?.values, ["disabled", "enabled"]);
});
