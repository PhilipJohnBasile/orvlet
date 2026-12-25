#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Client interoperability check for the Orvlet Engine (specs/orvlet-engine-runtime-parity.md,
// "Client interoperability"): the AI SDK's Anthropic, OpenAI (Responses) and OpenAI-compatible (Chat
// Completions) providers, the clients Orvlet's agent runtime uses, against a running engine on
// loopback. Run by the engine's `swift test` (RuntimeParityModelTests) with ORVLET_E2E_BASE_URL (the
// `/v1` endpoint), ORVLET_E2E_TOKEN and ORVLET_E2E_MODEL; prints one JSON object with what each client
// received. It sends nothing anywhere else and prints no token.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, streamText, tool } from "ai";

const baseURL = process.env.ORVLET_E2E_BASE_URL;
const apiKey = process.env.ORVLET_E2E_TOKEN;
const modelId = process.env.ORVLET_E2E_MODEL;
if (!baseURL?.startsWith("http://127.0.0.1:") || !apiKey || !modelId) {
  console.error("Set ORVLET_E2E_BASE_URL (loopback), ORVLET_E2E_TOKEN and ORVLET_E2E_MODEL.");
  process.exit(2);
}

const weather = tool({
  description: "Current weather for a city.",
  inputSchema: jsonSchema({ type: "object", properties: { city: { type: "string" } }, required: ["city"] }),
  execute: async ({ city }) => `Sunny, 21 °C in ${city}`,
});

async function exercise(model) {
  const result = {};
  const text = await generateText({ model, system: "Answer briefly.", prompt: "What is the capital of France? One word.",
    maxOutputTokens: 40, temperature: 0 });
  result.text = { text: text.text, finishReason: text.finishReason, inputTokens: text.usage.inputTokens, outputTokens: text.usage.outputTokens };

  const stream = streamText({ model, prompt: "Count from 1 to 5, separated by spaces.", maxOutputTokens: 40, temperature: 0 });
  let streamed = "";
  let parts = 0;
  for await (const delta of stream.textStream) {
    streamed += delta;
    parts += 1;
  }
  result.stream = { text: streamed, parts, finishReason: await stream.finishReason };

  const question = { role: "user", content: "What is the weather in Paris? Use the get_weather tool." };
  const call = await generateText({ model, messages: [question], tools: { get_weather: weather }, toolChoice: "required",
    maxOutputTokens: 200, temperature: 0 });
  result.toolCall = { finishReason: call.finishReason, calls: call.toolCalls.map((entry) => ({ name: entry.toolName, input: entry.input })),
    results: call.toolResults.map((entry) => entry.output) };
  const answer = await generateText({ model, messages: [question, ...call.response.messages], tools: { get_weather: weather },
    toolChoice: "none", maxOutputTokens: 80, temperature: 0 });
  result.toolAnswer = { text: answer.text, finishReason: answer.finishReason };
  return result;
}

const report = {};
for (const [name, model] of [
  ["anthropic", createAnthropic({ baseURL, apiKey })(modelId)],
  ["openaiResponses", createOpenAI({ baseURL, apiKey }).responses(modelId)],
  ["openaiCompatible", createOpenAICompatible({ name: "orvlet-engine", baseURL, apiKey })(modelId)],
]) {
  try {
    report[name] = await exercise(model);
  } catch (error) {
    report[name] = { error: String(error?.message ?? error).slice(0, 2000) };
  }
}
console.log(JSON.stringify(report));
