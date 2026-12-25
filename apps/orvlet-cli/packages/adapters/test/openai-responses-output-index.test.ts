// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-responses-output-index.test.ts
//
// Fixtures (test/fixtures/openai-responses-output-index), recorded from llama.cpp's llama-server
// b11429 (`llama-server -m Qwen3-0.6B-Q4_K_M.gguf -ngl 0 --reasoning off`), `POST /v1/responses`
// with `stream: true`, unmodified except that the local model path in `response.completed` of the
// first two is shortened to the file name:
// - llamacpp-b11429-qwen3-text.stream.sse: "Reply with the single word: ready".
// - llamacpp-b11429-qwen3-tool.stream.sse: a `get_weather` function tool, "What is the weather in
//   Paris? Call the get_weather tool."
// - llamacpp-b11429-qwen3-reasoning.stream.sse: reasoning on (server started without `--reasoning
//   off`, `--alias qwen3-0.6b`), "Reply with the single word: ready". Raw `reasoning_text` deltas,
//   and the message item is announced before the reasoning item is done.
// The OpenAI stream is the recorded reasoning-summary fixture of openai-responses-reasoning-text.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, tool } from "ai";
import { z } from "zod";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import {
  createOpenAIResponsesOutputIndexFetch,
  createResponsesOutputIndexTransform,
} from "../src/model/openai-responses-output-index.ts";

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");
const LLAMACPP_TEXT = fixture("openai-responses-output-index/llamacpp-b11429-qwen3-text.stream.sse");
const LLAMACPP_TOOL = fixture("openai-responses-output-index/llamacpp-b11429-qwen3-tool.stream.sse");
const LLAMACPP_REASONING = fixture("openai-responses-output-index/llamacpp-b11429-qwen3-reasoning.stream.sse");
const OPENAI_STREAM = fixture("openai-responses-reasoning/openai-reasoning-summary.stream.sse");
const LMSTUDIO_STREAM = fixture("openai-responses-reasoning/lmstudio-qwen3-reasoning-text.stream.sse");

type ProviderFetch = typeof globalThis.fetch;

function sseData(stream: string): Record<string, unknown>[] {
  return stream
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** The answer text, read from the fixture's own deltas. */
function deltaText(stream: string): string {
  return sseData(stream)
    .filter((event) => event.type === "response.output_text.delta")
    .map((event) => String(event.delta))
    .join("");
}

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) {
        controller.enqueue(bytes.slice(offset, offset + size));
      }
      controller.close();
    },
  });
}

function sseFetch(body: string, chunkSize = 4096): ProviderFetch {
  return async () =>
    new Response(chunked(body, chunkSize), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function transform(input: string, chunkSize: number): Promise<string> {
  return new Response(chunked(input, chunkSize).pipeThrough(createResponsesOutputIndexTransform())).text();
}

const weatherTools = {
  get_weather: tool({
    description: "Get the current weather for a city",
    inputSchema: z.object({ city: z.string() }),
  }),
};

async function streamResponses(baseFetch: ProviderFetch, withRepair = true) {
  const fetch = withRepair ? createOpenAIResponsesOutputIndexFetch(baseFetch) : baseFetch;
  const model = createOpenAI({ apiKey: "test-key", baseURL: "http://127.0.0.1:18160/v1", fetch }).responses(
    "qwen3-0.6b",
  );
  const result = streamText({ model, prompt: "hi", tools: weatherTools, maxRetries: 0 });
  const kinds: string[] = [];
  const errors: string[] = [];
  const toolCalls: { toolName: string; input: unknown }[] = [];
  let toolInput = "";
  for await (const part of result.fullStream) {
    kinds.push(part.type);
    if (part.type === "error") errors.push(part.error instanceof Error ? part.error.message : String(part.error));
    if (part.type === "tool-call") toolCalls.push({ toolName: part.toolName, input: part.input });
    if (part.type === "tool-input-delta") toolInput += part.delta;
  }
  return { kinds, errors, toolCalls, toolInput, text: await result.text, finishReason: await result.finishReason };
}

test("root cause: llama.cpp omits output_index and the unpatched AI SDK fails the stream", async () => {
  const added = sseData(LLAMACPP_TEXT).find((event) => event.type === "response.output_item.added");
  assert.ok(added, "fixture announces its message item");
  assert.equal(added.output_index, undefined);

  const { errors, text } = await streamResponses(sseFetch(LLAMACPP_TEXT), false);
  assert.equal(text, "");
  assert.match(errors[0] ?? "", /^text part msg_\S+ not found$/);
});

test("recorded llama.cpp text stream reaches the AI SDK as text", async () => {
  const expected = deltaText(LLAMACPP_TEXT);
  assert.ok(expected.length > 0, "fixture carries text");
  for (const chunkSize of [4096, 97, 7, 1]) {
    const { kinds, errors, text, finishReason } = await streamResponses(sseFetch(LLAMACPP_TEXT, chunkSize));
    assert.deepEqual(errors, [], `chunk size ${chunkSize}`);
    assert.equal(text, expected, `chunk size ${chunkSize}`);
    assert.equal(finishReason, "stop");
    assert.equal(kinds.filter((kind) => kind === "text-start").length, 1);
    assert.equal(kinds.filter((kind) => kind === "text-end").length, 1);
  }
});

test("recorded llama.cpp tool-call stream reaches the AI SDK as a tool call", async () => {
  const { errors, toolCalls, toolInput } = await streamResponses(sseFetch(LLAMACPP_TOOL, 53));
  assert.deepEqual(errors, []);
  // The argument deltas reach the SDK as streamed input, not only the arguments in output_item.done.
  const expectedInput = sseData(LLAMACPP_TOOL)
    .filter((event) => event.type === "response.function_call_arguments.delta")
    .map((event) => String(event.delta))
    .join("");
  assert.ok(expectedInput.length > 0, "fixture streams the arguments");
  assert.equal(toolInput, expectedInput);
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]?.toolName, "get_weather");
  assert.deepEqual(toolCalls[0]?.input, { city: "Paris" });
});

function boundModel(stream: string) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({ type: "openai-responses", baseUrl: "http://127.0.0.1:18160/v1" }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const execution = new AiSdkModelExecution({ env: {} }, { transport: sseFetch(stream, 251) });
  return execution
    .bindModel({
      providerId: "llamacpp",
      modelId: "qwen3-0.6b",
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 400 } }).model;
}

test("the bound openai-responses provider applies the repair (production fetch chain)", async () => {
  const result = streamText({ model: boundModel(LLAMACPP_TEXT), prompt: "hi", maxRetries: 0 });
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
  }
  assert.equal(await result.text, deltaText(LLAMACPP_TEXT));
});

test("recorded llama.cpp reasoning stream reaches the transcript as reasoning and text", async () => {
  const expected = sseData(LLAMACPP_REASONING)
    .filter((event) => event.type === "response.reasoning_text.delta")
    .map((event) => String(event.delta))
    .join("");
  assert.ok(expected.length > 100, "fixture carries reasoning");
  // Both repairs run in the production chain: indices first, then raw reasoning text.
  const result = streamText({ model: boundModel(LLAMACPP_REASONING), prompt: "hi", maxRetries: 0 });
  let reasoning = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "reasoning-delta") reasoning += part.text;
  }
  assert.equal(reasoning, expected);
  assert.equal(await result.text, deltaText(LLAMACPP_REASONING));

  const indexed = sseData(await transform(LLAMACPP_REASONING, 4096));
  const itemIndex = (type: string) =>
    indexed.find((event) => event.type === type && (event.item as { type?: string }).type === "message")?.output_index;
  assert.equal(itemIndex("response.output_item.added"), 1, "the message follows the reasoning item");
  assert.equal(itemIndex("response.output_item.done"), 1);
});

test("item events get their item's index in output order", async () => {
  const events = [
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.added", item: { id: "rs_1", type: "reasoning", summary: [] } },
    { type: "response.output_item.done", item: { id: "rs_1", type: "reasoning", summary: [] } },
    { type: "response.output_item.added", item: { id: "msg_1", type: "message", content: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", content_index: 0, delta: "a" },
    { type: "response.output_text.delta", item_id: "msg_unannounced", delta: "b" },
    { type: "response.output_item.done", item: { id: "msg_1", type: "message", content: [] } },
    { type: "response.completed", response: { id: "resp_1" } },
  ];
  const input = events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join("");
  for (const chunkSize of [1000, 5, 1]) {
    const output = sseData(await transform(input, chunkSize));
    assert.deepEqual(
      output.map((event) => event.output_index),
      [undefined, 0, 0, 1, 1, 2, 1, undefined],
      `chunk size ${chunkSize}`,
    );
    // Nothing but the index changes.
    assert.deepEqual(
      output.map(({ output_index: _index, ...event }) => event),
      events,
    );
  }
});

test("indices the server sent are kept and never reused", async () => {
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { id: "msg_a", type: "message" } },
    { type: "response.output_item.added", item: { id: "msg_b", type: "message" } },
    { type: "response.output_text.delta", item_id: "msg_b", delta: "x" },
    { type: "response.output_text.delta", item_id: "msg_a", output_index: 0, delta: "y" },
  ];
  const input = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const output = sseData(await transform(input, 9));
  assert.deepEqual(
    output.map((event) => event.output_index),
    [0, 1, 1, 0],
  );
});

test("conformant streams pass through byte for byte", async () => {
  for (const stream of [OPENAI_STREAM, LMSTUDIO_STREAM]) {
    assert.ok(stream.includes('"output_index"'));
    for (const chunkSize of [4096, 11, 1]) {
      assert.equal(await transform(stream, chunkSize), stream);
    }
  }
});

test("non-stream and failed responses are not touched", async () => {
  const json = new Response('{"output":[]}', { status: 200, headers: { "content-type": "application/json" } });
  assert.equal(await createOpenAIResponsesOutputIndexFetch(async () => json)("http://x"), json);
  const failed = new Response("data: {}\n\n", { status: 500, headers: { "content-type": "text/event-stream" } });
  assert.equal(await createOpenAIResponsesOutputIndexFetch(async () => failed)("http://x"), failed);
});
