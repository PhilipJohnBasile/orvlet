// Opt-in live check: an `openai-responses` provider pointed at a running llama.cpp `llama-server`
// streams text and tool calls through Orvlet's bound model although llama.cpp omits `output_index`
// (specs/provider-neutral-models.md, "Output item indices in OpenAI Responses streams"). Skipped
// unless both variables are set; it only sends small `POST /responses` requests and never loads,
// unloads or downloads a model.
//
//   ORVLET_LIVE_LLAMACPP_BASE_URL=http://127.0.0.1:18160/v1 ORVLET_LIVE_LLAMACPP_MODEL=qwen3-0.6b \
//     pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-responses-output-index-llamacpp-live.test.ts
//
// Start the server first, e.g. `llama-server -m Qwen3-0.6B-Q4_K_M.gguf --port 18160 -ngl 0 --reasoning off`.
import assert from "node:assert/strict";
import test from "node:test";
import { streamText, tool } from "ai";
import { z } from "zod";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";

const baseUrl = process.env.ORVLET_LIVE_LLAMACPP_BASE_URL?.trim();
const modelId = process.env.ORVLET_LIVE_LLAMACPP_MODEL?.trim();
const skip =
  !baseUrl || !modelId
    ? "set ORVLET_LIVE_LLAMACPP_BASE_URL and ORVLET_LIVE_LLAMACPP_MODEL to run against llama.cpp"
    : false;

function boundModel() {
  assert.ok(baseUrl && modelId);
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
      providerId: "llamacpp-live",
      modelId,
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 128 } }).model;
}

test("live llama.cpp: streamed Responses text reaches the transcript", { skip, timeout: 180_000 }, async () => {
  const result = streamText({
    model: boundModel(),
    prompt: "Reply with the single word: ready",
    maxRetries: 0,
  });
  let starts = 0;
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "text-start") starts += 1;
  }
  assert.equal(starts, 1, "the stream opened one text part");
  assert.match(await result.text, /ready/i);
});

test("live llama.cpp: streamed Responses tool call reaches the transcript", { skip, timeout: 180_000 }, async () => {
  const result = streamText({
    model: boundModel(),
    prompt: "What is the weather in Paris? Call the get_weather tool.",
    tools: {
      get_weather: tool({
        description: "Get the current weather for a city",
        inputSchema: z.object({ city: z.string() }),
      }),
    },
    maxRetries: 0,
  });
  const calls: { toolName: string; input: unknown }[] = [];
  let streamedInput = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "tool-call") calls.push({ toolName: part.toolName, input: part.input });
    if (part.type === "tool-input-delta") streamedInput += part.delta;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.toolName, "get_weather");
  assert.match(JSON.stringify(calls[0]?.input), /paris/i);
  // The arguments were streamed as input deltas, not only taken from output_item.done.
  assert.deepEqual(JSON.parse(streamedInput), calls[0]?.input);
});
