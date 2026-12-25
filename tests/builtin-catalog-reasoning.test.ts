// A model without declared reasoning levels has the single level `default`, which adds nothing to
// the request; declared levels map to one field per protocol (specs/provider-neutral-models.md).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { compileModelOptionMaps } from "../packages/model-option-map/src/index.js";
import {
  parseOrvletBuiltinModelConfigRules,
  parseOrvletBuiltinProviderConfigRules,
} from "../packages/provider/src/config/schema.js";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);
const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(
  catalog.config.providerConfigRules,
);

type Resolved = {
  optionSpecs: {
    reasoningLevel: { values: string[]; map: string };
    maxOutputTokens: { map: string };
  };
};

function requestFields(
  input: { templateId?: string; modelId: string; apiType: string; baseUrl: string },
  level?: string,
) {
  const config = rules
    .resolve({ providerId: "provider-under-test", ...input })
    .toJSON() as unknown as Resolved;
  const { reasoningLevel, maxOutputTokens } = config.optionSpecs;
  const maps = compileModelOptionMaps({
    reasoningLevel: { map: reasoningLevel.map },
    maxOutputTokens: { map: "{}" },
  });
  assert.ok(maxOutputTokens.map, `${input.modelId} has a max output map`);
  return {
    values: reasoningLevel.values,
    // The merge patch builds null-prototype objects; compare plain JSON.
    body: JSON.parse(
      JSON.stringify(
        maps.apply({}, { reasoningLevel: level ?? reasoningLevel.values[0]!, maxOutputTokens: 1 }),
      ),
    ) as unknown,
  };
}

test("every built-in template model resolves reasoning levels whose default adds nothing", () => {
  for (const [templateId, template] of providerTemplates.entries()) {
    const config = template.config.toJSON();
    for (const modelId of config.builtinModelIds ?? []) {
      const input = {
        templateId,
        modelId,
        apiType: String(config.api?.type),
        baseUrl: String(config.api?.baseUrl),
      };
      const { values } = requestFields(input);
      assert.ok(values.length > 0, `${templateId}/${modelId} has reasoning levels`);
      for (const level of values) {
        const { body } = requestFields(input, level);
        if (level === "default") assert.deepEqual(body, {}, `${templateId}/${modelId}`);
      }
    }
  }
});

test("an unknown model gets the single level default, which adds nothing on any protocol", () => {
  for (const apiType of ["openai-chat-completions", "openai-responses", "anthropic-messages"]) {
    for (const baseUrl of ["http://127.0.0.1:8080/v1", "https://gateway.example/v1"]) {
      const { values, body } = requestFields({ modelId: "some-local-model-7b", apiType, baseUrl });
      assert.deepEqual(values, ["default"]);
      assert.deepEqual(body, {}, `${apiType} ${baseUrl}`);
    }
  }
});

test("a fetched OpenRouter model without declared levels sends no reasoning field", () => {
  // The OpenRouter site rule for these families used to map `default` to
  // `output_config.effort: "default"`, which the endpoint rejects.
  // (`qwen/qwen3-vl-flash` is no longer fetched-undeclared: its template-model
  // rule declares levels; see tests/builtin-catalog-lazy-pins.test.ts.)
  for (const modelId of ["qwen/qwen-2.5-coder-32b-instruct", "deepseek/deepseek-r1"]) {
    const { values, body } = requestFields({
      templateId: "openrouter",
      modelId,
      apiType: "anthropic-messages",
      baseUrl: "https://openrouter.ai/api",
    });
    assert.deepEqual(values, ["default"], modelId);
    assert.deepEqual(body, {}, modelId);
  }
});

test("bedrock-converse pins every model to the single honest default level", () => {
  // The Converse translator drops standard reasoning fields, so offering the model's levels there
  // would be a fake control (thinking-audit F1): the bedrock catch-all pins ["default"] + "{}".
  const modelId = "us.anthropic.claude-opus-5-20260101-v1:0";
  const baseUrl = "https://bedrock-runtime.us-east-1.amazonaws.com";
  const bedrock = rules
    .resolve({ providerId: "provider-under-test", modelId, apiType: "bedrock-converse", baseUrl })
    .toJSON() as unknown as Resolved;
  assert.deepEqual(bedrock.optionSpecs.reasoningLevel.values, ["default"]);
  assert.equal(bedrock.optionSpecs.reasoningLevel.map, "{}");
  for (const otherId of ["amazon.nova-pro-v1:0", "some-local-model-7b"]) {
    const resolved = rules
      .resolve({ providerId: "provider-under-test", modelId: otherId, apiType: "bedrock-converse", baseUrl })
      .toJSON() as unknown as Resolved;
    assert.deepEqual(resolved.optionSpecs.reasoningLevel.values, ["default"], otherId);
  }

  // The same model id keeps its declared levels and wire fields on the other protocols.
  const anthropic = requestFields({ modelId, apiType: "anthropic-messages", baseUrl }, "high");
  assert.deepEqual(anthropic.values, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(anthropic.body, { thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  const chat = requestFields({ modelId, apiType: "openai-chat-completions", baseUrl }, "high");
  assert.deepEqual(chat.values, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(chat.body, { reasoning_effort: "high" });
});

test("declared levels map to the protocol's own field", () => {
  const cases = [
    { templateId: "openai", modelId: "gpt-5.4", apiType: "openai-responses", baseUrl: "https://api.openai.com/v1", level: "high", expected: { reasoning: { effort: "high" } } },
    { templateId: "anthropic", modelId: "claude-opus-5", apiType: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", level: "high", expected: { thinking: { type: "adaptive" }, output_config: { effort: "high" } } },
    { modelId: "gpt-5.4", apiType: "openai-chat-completions", baseUrl: "https://gateway.example/v1", level: "high", expected: { reasoning_effort: "high" } },
  ] as const;
  for (const { level, expected, ...input } of cases) {
    const { values, body } = requestFields(input, level);
    assert.ok(values.includes(level), `${input.modelId} declares ${level}`);
    assert.deepEqual(body, expected, `${input.apiType} ${input.modelId}`);
  }
});
