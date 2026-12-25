import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { generateText, streamText, tool } from "ai";
import { z } from "zod";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../packages/provider/src/index.js";
import { AiSdkModelExecution } from "../apps/orvlet-cli/packages/adapters/src/model/model-execution.js";

test("real offline model streams and invokes a tool through the Orvlet adapter", { timeout: 240000, skip: !process.env.ORVLET_REAL_MODEL_ENDPOINT }, async () => {
  const baseUrl = process.env.ORVLET_REAL_MODEL_ENDPOINT!;
  const endpoint = new URL(baseUrl);
  assert.equal(endpoint.hostname, "127.0.0.1", "The qualification model must run on loopback");
  const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig(), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }) }));
  assert.equal(registry.ok, true);
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const execution = new AiSdkModelExecution({ env: {} });
  const binding = execution.bindModel({ providerId: "local", modelId: "orvlet-real-model", providerConfig: registry.config, supportsJsonSchemaOutput: false, optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } } });
  const { model } = binding.resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 128 } });
  const stream = streamText({ model, system: "Give brief English answers. /no_think", prompt: "Say hello in one sentence. /no_think", temperature: 0, maxRetries: 0, abortSignal: AbortSignal.timeout(120000) });
  let chunks = 0;
  let text = "";
  for await (const chunk of stream.textStream) { text += chunk; chunks++; }
  assert.ok(text.trim().length > 0, "The real model must generate nonempty streamed text");
  assert.ok(chunks > 0);
  let executed = 0;
  const result = await generateText({ model, system: "Call the add tool with a=2 and b=3. Do not answer without the tool. /no_think", prompt: "Use add to calculate 2 plus 3. /no_think", temperature: 0, maxRetries: 0, abortSignal: AbortSignal.timeout(120000), toolChoice: { type: "tool", toolName: "add" }, tools: { add: tool({ description: "Add exactly two numeric inputs", inputSchema: z.object({ a: z.number(), b: z.number() }), execute: async ({ a, b }) => { executed++; return a + b; } }) } });
  assert.equal(executed, 1);
  assert.equal(result.toolResults[0]?.output, 5);
  const report = { model: "Qwen3-0.6B-Q8_0", baseUrl, streamChunks: chunks, streamedText: text, toolCalls: result.toolCalls, toolResults: result.toolResults, credentials: "No API key configured", qualification: "Real inference and SDK tool execution. Not a desktop permission-dialog or filesystem-approval test." };
  if (process.env.ORVLET_REAL_MODEL_REPORT) await writeFile(process.env.ORVLET_REAL_MODEL_REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
});
