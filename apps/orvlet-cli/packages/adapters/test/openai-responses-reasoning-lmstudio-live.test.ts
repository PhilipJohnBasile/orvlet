// Opt-in live check: an `openai-responses` provider pointed at a running LM Studio server streams
// the model's reasoning through Orvlet's bound model (specs/provider-neutral-models.md, "Reasoning
// in OpenAI Responses streams"). Skipped unless both variables are set; it only sends one small
// `POST /responses` request and never loads, unloads or downloads a model.
//
//   ORVLET_LIVE_LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1 ORVLET_LIVE_LMSTUDIO_MODEL=qwen3-0.6b \
//     pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-responses-reasoning-lmstudio-live.test.ts
//
// The model must be a reasoning model (qwen3, gpt-oss, ...) already loaded in LM Studio.
import assert from "node:assert/strict";
import test from "node:test";
import { generateText, streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";

const baseUrl = process.env.ORVLET_LIVE_LMSTUDIO_BASE_URL?.trim();
const modelId = process.env.ORVLET_LIVE_LMSTUDIO_MODEL?.trim();
const skip =
  !baseUrl || !modelId
    ? "set ORVLET_LIVE_LMSTUDIO_BASE_URL and ORVLET_LIVE_LMSTUDIO_MODEL to run against LM Studio"
    : false;

function boundModel() {
  assert.ok(baseUrl && modelId);
  // This check targets LM Studio only; Ollama's default port is never contacted from here.
  assert.notEqual(new URL(baseUrl).port, "11434", "ORVLET_LIVE_LMSTUDIO_BASE_URL must not point at Ollama");
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({ type: "openai-responses", baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  return new AiSdkModelExecution({ env: {} })
    .bindModel({
      providerId: "lmstudio-live",
      modelId,
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 600 } }).model;
}

const PROMPT = "What is 17 + 25? Answer with the number only.";

test("live LM Studio: streamed Responses reasoning reaches the transcript", { skip, timeout: 180_000 }, async () => {
  const result = streamText({ model: boundModel(), prompt: PROMPT, maxRetries: 0 });
  let reasoning = "";
  let starts = 0;
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "reasoning-start") starts += 1;
    if (part.type === "reasoning-delta") reasoning += part.text;
  }
  assert.ok(starts >= 1, "the stream opened a reasoning part");
  assert.ok(reasoning.trim().length > 0, "reasoning text was streamed");
  assert.match(await result.text, /42/);
});

test("live LM Studio: non-streaming Responses reasoning is returned", { skip, timeout: 180_000 }, async () => {
  const result = await generateText({ model: boundModel(), prompt: PROMPT, maxRetries: 0 });
  assert.ok((result.reasoningText ?? "").trim().length > 0, "reasoning text was returned");
  assert.match(result.text, /42/);
});
