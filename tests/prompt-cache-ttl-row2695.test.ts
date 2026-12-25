// Run with: pnpm exec tsx --test tests/prompt-cache-ttl-row2695.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProviderRequestOptionFieldsWithOutcomes,
  describeModelRequestControls,
  mapProviderRequestOptions,
} from "../packages/provider/src/index.ts";
import { modelRequestControlsSchema } from "../packages/shared/src/model-config.ts";

const anthropic = (modelControls: unknown, options: unknown = null) =>
  mapProviderRequestOptions({
    apiType: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    options: options as never,
    modelControls: modelControls as never,
  });

test("the model setting persists in the schema", () => {
  assert.equal(modelRequestControlsSchema.parse({ promptCacheRetention: "extended" }).promptCacheRetention, "extended");
  assert.throws(() => modelRequestControlsSchema.parse({ promptCacheRetention: "2h" }));
});

test("a model TTL reaches the built Anthropic request and overrides the provider", () => {
  const mapping = anthropic({ promptCacheRetention: "extended" }, { promptCacheRetention: "standard" });
  assert.equal(mapping.fields[0]?.value, "1h");
  const body = { system: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }], messages: [] };
  const out = applyProviderRequestOptionFieldsWithOutcomes(body, mapping.fields);
  assert.equal((out.body as any).system[0].cache_control.ttl, "1h");
  assert.equal(anthropic({ promptCacheRetention: "standard" }).fields[0]?.value, "5m");
});

test("an unsupported provider ignores the setting", () => {
  const mapping = mapProviderRequestOptions({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:1234/v1",
    options: null,
    modelControls: { promptCacheRetention: "extended" },
  });
  assert.equal(mapping.fields.length, 0);
  assert.match(mapping.ignored[0]?.message ?? "", /Not sent/);
});

test("the model dialog line shows the model's choice", () => {
  const lines = describeModelRequestControls({
    apiType: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    options: null,
    modelControls: { promptCacheRetention: "extended" },
  });
  const line = lines.find((l) => l.control === "promptCacheRetention");
  assert.equal(line?.status, "sent");
  assert.match(line?.text ?? "", /1h/);
});
