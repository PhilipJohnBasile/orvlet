// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/server-timings.test.ts
// specs/provider-neutral-models.md "Turn performance": llama.cpp-style `timings` reach provider
// metadata through the OpenAI-compatible provider, streamed and not, against a scripted local server.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText } from "ai";
import { readServerTimings, serverTimingsMetadataExtractor } from "../src/model/server-timings.ts";

const timings = { cache_n: 4, prompt_n: 16, prompt_ms: 55.4, prompt_per_second: 288.8, predicted_n: 4, predicted_ms: 26.4 };

async function scriptedServer(): Promise<{ baseURL: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      const body = JSON.parse(raw) as { stream?: boolean };
      const base = { id: "chatcmpl-1", created: 1, model: "fixture-model" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }, timings }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (payload: object) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...payload })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], timings });
      chunk({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test("timings are read from the answer and from the last stream chunk", async () => {
  const server = await scriptedServer();
  try {
    const provider = createOpenAICompatible({ name: "local", baseURL: server.baseURL, metadataExtractor: serverTimingsMetadataExtractor });
    const expected = { orvletServerTimings: { promptTokens: 16, promptMs: 55.4, predictedTokens: 4, predictedMs: 26.4 } };
    const answered = await generateText({ model: provider("fixture-model"), prompt: "hi" });
    assert.equal(answered.text, "Hello");
    assert.deepEqual(answered.providerMetadata?.orvletServerTimings, expected.orvletServerTimings);
    const streamed = streamText({ model: provider("fixture-model"), prompt: "hi" });
    let text = "";
    for await (const delta of streamed.textStream) text += delta;
    assert.equal(text, "Hello");
    assert.deepEqual((await streamed.providerMetadata)?.orvletServerTimings, expected.orvletServerTimings);
  } finally {
    await server.close();
  }
});

test("malformed timings are ignored", () => {
  assert.equal(readServerTimings(undefined), undefined);
  assert.equal(readServerTimings([1, 2]), undefined);
  assert.equal(readServerTimings({ prompt_n: -1, prompt_ms: "5", predicted_n: Number.NaN }), undefined);
  assert.deepEqual(readServerTimings({ prompt_n: 3.7, predicted_ms: 10 }), { promptTokens: 3, predictedMs: 10 });
});

test("the Orvlet Engine's context-shift figures are read, zeros left out", () => {
  assert.deepEqual(readServerTimings({ prompt_n: 3, context_shifts: 2, n_discarded: 300, truncated: true, n_truncated: 510 }), {
    promptTokens: 3, contextShifts: 2, discardedTokens: 300, truncatedTokens: 510,
  });
  assert.deepEqual(readServerTimings({ prompt_n: 3, context_shifts: 0, n_truncated: 0 }), { promptTokens: 3 });
});
