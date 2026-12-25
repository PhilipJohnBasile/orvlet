// Lazy-pin fixes from the thinking audit (docs/parity-workstreams/receipts/
// thinking-audit-20261020/catalog-report.md): class-(b) models on the Zen /
// OpenRouter templates and the Moonshot kimi-k2.7-code pair declare reasoning
// values (values only; the translating map stays inherited from the model /
// API / site layers). Class-(a) truthful pins and class-(c) unknowns stay
// single-value. See specs/provider-neutral-models.md, "Request defaults".
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseOrvletBuiltinModelConfigRules } from "../packages/provider/src/index.ts";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);
const templates = new Map(
  catalog.config.providerConfigRules.templateRules.map((rule: { templateId: string }) => [
    rule.templateId,
    rule,
  ]),
);

function reasoning(templateId: string, modelId: string) {
  const template = templates.get(templateId) as
    | { config: { api: { type: string; baseUrl: string } } }
    | undefined;
  assert.ok(template, `template ${templateId} exists`);
  const model = rules.resolve({
    providerId: "qa-catalog",
    modelId,
    templateId,
    apiType: template.config.api.type,
    baseUrl: template.config.api.baseUrl,
  });
  return model.optionSpecs?.reasoningLevel;
}

// Claude 4.x set: the Anthropic-Messages set that keeps `disabled` (specs/
// anthropic-5x-compatibility.md: disabled still turns thinking off on 4.x;
// proven end to end for Opus 4.8 in tests/anthropic-5x-compatibility.test.ts).
const claude4x = ["disabled", "low", "medium", "high", "xhigh", "max"];
// GPT sets copied from the fully pinned gpt-5.4 model rules (openai template,
// openai-responses); the -pro sibling keeps the no-`none` pattern.
const gptBase = ["none", "low", "medium", "high", "xhigh"];
const gptPro = ["medium", "high", "xhigh"];
const toggle = ["disabled", "enabled"];

const fixed: ReadonlyArray<readonly [string, string, string[]]> = [
  // opencode-zen-responses (openai-responses)
  ["opencode-zen-responses", "gpt-5.5", gptBase],
  ["opencode-zen-responses", "gpt-5.5-pro", gptPro],
  ["opencode-zen-responses", "gpt-5.2", gptBase],
  ["opencode-zen-responses", "gpt-5.1", gptBase],
  // opencode-zen-messages (anthropic-messages)
  ["opencode-zen-messages", "claude-haiku-4-5", claude4x],
  ["opencode-zen-messages", "claude-opus-4-8", claude4x],
  ["opencode-zen-messages", "claude-opus-4-7", claude4x],
  ["opencode-zen-messages", "claude-opus-4-6", claude4x],
  ["opencode-zen-messages", "claude-opus-4-5", claude4x],
  ["opencode-zen-messages", "claude-sonnet-4-6", claude4x],
  ["opencode-zen-messages", "claude-sonnet-4-5", claude4x],
  // opencode-zen-chat (openai-chat-completions)
  ["opencode-zen-chat", "minimax-m3", toggle],
  ["opencode-zen-chat", "hy3-free", ["none", "low", "high"]],
  // openrouter (anthropic-messages)
  ["openrouter", "minimax/minimax-m3", toggle],
  ["openrouter", "anthropic/claude-haiku-4.5", claude4x],
  ["openrouter", "anthropic/claude-opus-4.8", claude4x],
  ["openrouter", "anthropic/claude-opus-4.7", claude4x],
  ["openrouter", "anthropic/claude-opus-4.6", claude4x],
  ["openrouter", "anthropic/claude-opus-4.5", claude4x],
  ["openrouter", "anthropic/claude-sonnet-4.6", claude4x],
  ["openrouter", "anthropic/claude-sonnet-4.5", claude4x],
  ["openrouter", "qwen/qwen3-vl-flash", toggle],
  ["openrouter", "x-ai/grok-4.3", ["low", "medium", "high", "xhigh"]],
  // moonshot-kimi pair + the OpenRouter copy share the model rule.
  ["moonshot-kimi", "kimi-k2.7-code", toggle],
  ["moonshot-kimi", "kimi-k2.7-code-highspeed", toggle],
  ["openrouter", "moonshotai/kimi-k2.7-code", toggle],
];

for (const [templateId, modelId, values] of fixed) {
  test(`${templateId}/${modelId} declares reasoning values over its inherited map`, () => {
    const level = reasoning(templateId, modelId);
    assert.deepEqual(level?.values, values);
    assert.ok(level?.map && level.map !== "{}", "the inherited map still translates levels");
  });
}

test("template-model rules declare values only, never a copied map", () => {
  for (const rule of catalog.config.modelConfigRules.templateModelRules) {
    assert.equal(
      rule.config.optionSpecs?.reasoningLevel?.map,
      undefined,
      `${rule.templateId}/${rule.modelId} must inherit its reasoning map`,
    );
  }
});

test("class (a) Apple on-device pins remain single-value", () => {
  for (const modelId of ["apple-foundation-model", "apple-foundation-model-content-tagging"]) {
    assert.deepEqual(reasoning("apple-foundation-models", modelId)?.values, ["disabled"]);
  }
});

test("class (c) unknown models and Zen Go site pins remain single-value", () => {
  assert.deepEqual(reasoning("opencode-zen-chat", "big-pickle")?.values, ["default"]);
  assert.deepEqual(reasoning("openrouter", "minimax/minimax-m2.7")?.values, ["default"]);
  assert.deepEqual(reasoning("opencode-go-chat", "kimi-k3")?.values, ["max"]);
  assert.deepEqual(reasoning("opencode-go-chat", "mimo-v2.5")?.values, ["enabled"]);
  assert.deepEqual(reasoning("opencode-go-messages", "minimax-m2.7")?.values, ["enabled"]);
});
