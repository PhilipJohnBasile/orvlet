// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-responses-reasoning-text.test.ts
//
// Fixtures (test/fixtures/openai-responses-reasoning):
// - lmstudio-qwen3-reasoning-text.*: recorded from LM Studio 127.0.0.1:1234 with qwen3-0.6b,
//   `POST /v1/responses` for "Reply with the single word: ready" (stream and non-stream).
// - openai-reasoning-summary.stream.sse: a recorded OpenAI reasoning-summary stream taken from the
//   AI SDK's own fixtures (Apache-2.0; provenance in the file header).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { reasoningFormatFromProviderMetadata } from "../../../../../packages/shared/src/reasoning-format.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import { createOpenAIResponsesJsonCompatFetch } from "../src/model/openai-responses-json-compat.ts";
import {
  createOpenAIResponsesReasoningTextFetch,
  createResponsesReasoningTextTransform,
} from "../src/model/openai-responses-reasoning-text.ts";

const fixtureUrl = (name: string) => new URL(`./fixtures/openai-responses-reasoning/${name}`, import.meta.url);
const LMSTUDIO_STREAM = readFileSync(fixtureUrl("lmstudio-qwen3-reasoning-text.stream.sse"), "utf8");
const LMSTUDIO_JSON = readFileSync(fixtureUrl("lmstudio-qwen3-reasoning-text.response.json"), "utf8");
const OPENAI_STREAM = readFileSync(fixtureUrl("openai-reasoning-summary.stream.sse"), "utf8");

type ProviderFetch = typeof globalThis.fetch;
type StreamPart = { type: string; id?: string; providerMetadata?: unknown };

function sseData(stream: string): Record<string, unknown>[] {
  return stream
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** Expected reasoning, read from the fixture's own done events. */
function doneText(stream: string, type: string): string {
  return sseData(stream)
    .filter((event) => event.type === type)
    .map((event) => String(event.text))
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

function fixtureFetch(body: string, contentType: string, chunkSize = 4096): ProviderFetch {
  return async () =>
    new Response(contentType.includes("event-stream") ? chunked(body, chunkSize) : body, {
      status: 200,
      headers: { "content-type": contentType },
    });
}

function responsesModel(baseFetch: ProviderFetch, withRepair = true) {
  const fetch = withRepair
    ? createOpenAIResponsesJsonCompatFetch(createOpenAIResponsesReasoningTextFetch(baseFetch))
    : baseFetch;
  return createOpenAI({ apiKey: "test-key", baseURL: "http://127.0.0.1:1234/v1", fetch }).responses(
    "qwen3-0.6b",
  );
}

async function streamReasoning(baseFetch: ProviderFetch, withRepair = true) {
  const result = streamText({ model: responsesModel(baseFetch, withRepair), prompt: "hi" });
  const parts: StreamPart[] = [];
  let reasoning = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    parts.push(part as StreamPart);
    if (part.type === "reasoning-delta") reasoning += part.text;
  }
  return { reasoning, text: await result.text, parts };
}

test("root cause: the unpatched AI SDK drops LM Studio reasoning_text deltas", async () => {
  const { reasoning, text } = await streamReasoning(fixtureFetch(LMSTUDIO_STREAM, "text/event-stream"), false);
  assert.equal(reasoning, "");
  assert.equal(text, doneText(LMSTUDIO_STREAM, "response.output_text.done"));
});

test("LM Studio streamed reasoning_text reaches the AI SDK as reasoning", async () => {
  const expected = doneText(LMSTUDIO_STREAM, "response.reasoning_text.done");
  assert.ok(expected.length > 50, "fixture carries reasoning");
  for (const chunkSize of [4096, 97, 7, 1]) {
    const { reasoning, text, parts } = await streamReasoning(
      fixtureFetch(LMSTUDIO_STREAM, "text/event-stream", chunkSize),
    );
    assert.equal(reasoning, expected, `chunk size ${chunkSize}`);
    assert.equal(text, doneText(LMSTUDIO_STREAM, "response.output_text.done"));
    const kinds = parts.map((part) => part.type);
    assert.equal(kinds.filter((kind) => kind === "reasoning-start").length, 1);
    assert.equal(kinds.filter((kind) => kind === "reasoning-end").length, 1);
    assert.ok(kinds.indexOf("reasoning-end") < kinds.indexOf("text-start"), "reasoning precedes the answer");
  }
});

test("the bound openai-responses provider applies the repair (production fetch chain)", async () => {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({ type: "openai-responses", baseUrl: "http://127.0.0.1:1234/v1" }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const execution = new AiSdkModelExecution(
    { env: {} },
    { transport: fixtureFetch(LMSTUDIO_STREAM, "text/event-stream", 251) },
  );
  const { model } = execution
    .bindModel({
      providerId: "bionic",
      modelId: "qwen3-0.6b",
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 300 } });
  const result = streamText({ model, prompt: "hi", maxRetries: 0 });
  let reasoning = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "reasoning-delta") reasoning += part.text;
  }
  assert.equal(reasoning, doneText(LMSTUDIO_STREAM, "response.reasoning_text.done"));
});

test("CRLF-delimited reasoning_text streams are translated too", async () => {
  const crlf = LMSTUDIO_STREAM.replace(/\n/g, "\r\n");
  const { reasoning } = await streamReasoning(fixtureFetch(crlf, "text/event-stream", 13));
  assert.equal(reasoning, doneText(LMSTUDIO_STREAM, "response.reasoning_text.done"));
});

test("LM Studio non-streaming reasoning content reaches the AI SDK as reasoning", async () => {
  const body = JSON.parse(LMSTUDIO_JSON) as { output: { type: string; content: { text: string }[] }[] };
  const expected = body.output.find((item) => item.type === "reasoning")!.content[0]!.text;
  const result = await generateText({
    model: responsesModel(fixtureFetch(LMSTUDIO_JSON, "application/json")),
    prompt: "hi",
  });
  assert.equal(result.reasoningText, expected);
  assert.equal(result.text, "ready");
});

test("OpenAI reasoning-summary streams pass through byte for byte", async () => {
  const transformed = await new Response(
    chunked(OPENAI_STREAM, 11).pipeThrough(createResponsesReasoningTextTransform()),
  ).text();
  assert.equal(transformed, OPENAI_STREAM);
});

test("OpenAI reasoning summaries still map to reasoning with the repair in place", async () => {
  const expected = doneText(OPENAI_STREAM, "response.reasoning_summary_text.done");
  assert.ok(expected.startsWith("**Calculating"), "fixture carries a summary");
  const { reasoning, parts } = await streamReasoning(fixtureFetch(OPENAI_STREAM, "text/event-stream", 61));
  assert.equal(reasoning, expected);
  assert.ok(parts.some((part) => part.type === "tool-call"), "the recorded function call survives");
});

test("an item with native summary events never has its raw reasoning text translated", async () => {
  const item = "rs_mixed";
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    { type: "response.reasoning_summary_part.added", item_id: item, output_index: 0, summary_index: 0 },
    { type: "response.reasoning_summary_text.delta", item_id: item, output_index: 0, summary_index: 0, delta: "S" },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "raw" },
  ];
  const input = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const output = await new Response(chunked(input, 5).pipeThrough(createResponsesReasoningTextTransform())).text();
  assert.equal(output, input);
});

test("raw reasoning text in a second content part opens a second reasoning part", async () => {
  const item = "rs_two";
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "a" },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 1, delta: "b" },
    { type: "response.reasoning_text.delta", item_id: "rs_unannounced", output_index: 1, content_index: 0, delta: "c" },
  ];
  const input = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const output = await new Response(chunked(input, 3).pipeThrough(createResponsesReasoningTextTransform())).text();
  const types = sseData(output).map((event) => `${event.type}:${event.summary_index ?? event.content_index}`);
  assert.deepEqual(types, [
    "response.output_item.added:undefined",
    "response.reasoning_summary_text.delta:0",
    "response.reasoning_summary_part.added:1",
    "response.reasoning_summary_text.delta:1",
    // An item the stream never announced as reasoning is left alone.
    "response.reasoning_text.delta:0",
  ]);
});

function sseEvents(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const COMPLETED = {
  type: "response.completed",
  response: { id: "resp_x", created_at: 1, model: "m", output: [], usage: null, incomplete_details: null },
};

test("raw reasoning is classed as full reasoning; OpenAI summaries stay summaries", async () => {
  const lm = await streamReasoning(fixtureFetch(LMSTUDIO_STREAM, "text/event-stream", 53));
  const lmStart = lm.parts.find((part) => part.type === "reasoning-start");
  assert.ok(lmStart);
  assert.match(String(lmStart.id), /^orvlet_raw_rs_/);
  assert.equal(reasoningFormatFromProviderMetadata(lmStart.providerMetadata), undefined);

  const openai = await streamReasoning(fixtureFetch(OPENAI_STREAM, "text/event-stream", 61));
  const openaiStart = openai.parts.find((part) => part.type === "reasoning-start");
  assert.equal(reasoningFormatFromProviderMetadata(openaiStart?.providerMetadata), "summary");

  const json = await generateText({
    model: responsesModel(fixtureFetch(LMSTUDIO_JSON, "application/json")),
    prompt: "hi",
  });
  const reasoningPart = json.content.find((part) => part.type === "reasoning");
  assert.ok(reasoningPart);
  assert.equal(reasoningFormatFromProviderMetadata(reasoningPart.providerMetadata), undefined);
});

test("summary events after raw text for the same item are neither merged nor duplicated", async () => {
  const item = "rs_both";
  const body = sseEvents([
    { type: "response.output_item.added", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "raw " },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "text" },
    { type: "response.reasoning_summary_part.added", item_id: item, output_index: 0, summary_index: 0 },
    { type: "response.reasoning_summary_text.delta", item_id: item, output_index: 0, summary_index: 0, delta: "SUMMARY" },
    { type: "response.reasoning_summary_part.done", item_id: item, output_index: 0, summary_index: 0 },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: " later" },
    { type: "response.output_item.done", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    COMPLETED,
  ]);
  const { reasoning, parts } = await streamReasoning(fixtureFetch(body, "text/event-stream", 9));
  assert.equal(reasoning, "raw text");
  assert.equal(parts.filter((part) => part.type === "reasoning-start").length, 1);
  assert.equal(parts.filter((part) => part.type === "reasoning-end").length, 1);
});

test("a late raw delta after output_item.done is dropped instead of crashing the SDK", async () => {
  const item = "rs_late";
  const body = sseEvents([
    { type: "response.output_item.added", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "a" },
    { type: "response.output_item.done", output_index: 0, item: { id: item, type: "reasoning", summary: [] } },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 1, delta: "late" },
    { type: "response.reasoning_text.delta", item_id: item, output_index: 0, content_index: 0, delta: "late0" },
    COMPLETED,
  ]);
  const { reasoning } = await streamReasoning(fixtureFetch(body, "text/event-stream"));
  assert.equal(reasoning, "a");
});
