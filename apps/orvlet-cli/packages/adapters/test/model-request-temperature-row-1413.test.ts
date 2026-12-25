// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-request-temperature-row-1413.test.ts
// A per-request temperature (ModelRequest.temperature, used by Computer Use screenshot grounding,
// specs/computer-use-local-grounding-v153-row-1413.md) reaches the provider request through the
// real model adapter; without it the request keeps the model's default sampling.
import assert from "node:assert/strict";
import test from "node:test";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

function engineModel(bodies: Array<Record<string, unknown>>) {
  const transport = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({
      id: "chatcmpl-row1413", object: "chat.completion", created: 0, model: "local-vl",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const created = createRegistryProviderConfig(new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig({ apiKey: "synthetic-row1413-key" }),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9/v1" }),
  }));
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return new AiSdkModelAdapter({ env: {}, transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } }).createModel({
    providerId: "orvlet-engine",
    modelId: "local-vl",
    providerConfig: created.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 32_768,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true, supportsImage: true, supportsAudio: false, supportsVideo: false, supportsPdf: false },
        outputFormat: { supportsText: true },
        supportsToolCall: false,
        supportsJsonSchemaOutput: true,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: { maxOutputTokens: { max: 64, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "off" },
  });
}

test("a request temperature is sent to the provider; an absent one is not invented", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const model = engineModel(bodies);
  const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
  await model.generateText({ messages, temperature: 0 });
  await model.generateText({ messages });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]!.temperature, 0);
  assert.ok(bodies[1]!.temperature === undefined || bodies[1]!.temperature === null, "no temperature is invented");
});
