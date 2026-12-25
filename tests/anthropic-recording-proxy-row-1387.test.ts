// Row 1387 instrumentation check (runs offline, no key): the recording proxy used by
// tests/anthropic-5x-live-built-cli-row-1387.test.ts works with the agent's own proxy and custom-CA
// fetch (`createNetworkProxyFetch`, the transport the built agent uses when ORVLET_HTTP_PROXY and
// ORVLET_AGENT_CA_CERT are set), forwards requests unchanged, records no credential, reads
// `input_transformations` from streamed and JSON answers, and refuses every host other than
// api.anthropic.com. Run with: pnpm exec tsx --test tests/anthropic-recording-proxy-row-1387.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createNetworkProxyFetch } from "../apps/orvlet-cli/packages/adapters/src/network/proxy-fetch.ts";
import { startFakeAnthropic5xServer } from "./support/anthropic5xFakeServer.ts";
import { startRecordingProxy, summarizeAnthropicResponse } from "./support/anthropicRecordingProxy.ts";

const SECRET = "sk-ant-row1387-proxy-test-not-a-real-key";

test("summarizeAnthropicResponse reads input_transformations from SSE and JSON answers", () => {
  const dropped = { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" };
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 7 }, input_transformations: [dropped] } })}`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text" } })}`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } })}`,
  ].join("\n\n");
  assert.deepEqual(summarizeAnthropicResponse(sse, "text/event-stream; charset=utf-8"), {
    inputTransformations: [dropped],
    replyBlocks: ["thinking", "text"],
    usage: { input_tokens: 7, output_tokens: 3 },
  });
  assert.deepEqual(summarizeAnthropicResponse(JSON.stringify({ content: [{ type: "text" }], usage: { input_tokens: 1 }, input_transformations: [] }), "application/json").inputTransformations, []);
  assert.equal(summarizeAnthropicResponse(JSON.stringify({ content: [] }), "application/json").inputTransformations, null, "absent stays null (no beta)");
});

test("the agent's proxy fetch reaches api.anthropic.com through the recording proxy; other hosts are refused", { timeout: 60_000 }, async (t) => {
  const fake = await startFakeAnthropic5xServer();
  t.after(() => fake.close());
  const proxy = await startRecordingProxy({ upstream: fake.origin });
  t.after(() => proxy.close());
  const fetch = createNetworkProxyFetch({ env: { ORVLET_HTTP_PROXY: proxy.url, ORVLET_AGENT_CA_CERT: proxy.caFile } });
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": SECRET, "anthropic-beta": "thinking-binding-controls-2026-08-01" };
  const body = {
    model: "claude-sonnet-5-5",
    max_tokens: 64,
    stream: true,
    thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    messages: [
      { role: "user", content: "Edited question" },
      { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "sig:claude-sonnet-5-5:stale" }, { type: "text", text: "24" }] },
      { role: "user", content: "Again?" },
    ],
  };
  const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  const streamed = await response.text();
  assert.match(streamed, /message_stop/, "the answer reached the client unchanged");
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(fake.requests[0]!.body, body, "the request body was forwarded unchanged");
  assert.equal(fake.requests[0]!.headers["x-api-key"], SECRET, "the credential was forwarded");
  const [record] = proxy.records;
  assert.equal(record?.status, 200);
  assert.equal(record?.credentialHeaderSent, true);
  assert.deepEqual(record?.thinkingPaths, ["messages.1.content.0"]);
  assert.deepEqual(record?.inputTransformations, [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }]);
  assert.deepEqual(record?.replyBlocks, ["thinking", "text"]);
  assert.ok(!JSON.stringify(proxy.records).includes(SECRET), "the record holds no credential");

  // Any other host is refused at CONNECT and listed; the client sees an error or the proxy's 403,
  // never an answer from that host.
  const other = await fetch("https://example.com/", { method: "GET" }).then((answer) => answer.status, (error: unknown) => error);
  assert.ok(other instanceof Error || other === 403, `refused: ${String(other)}`);
  assert.deepEqual(proxy.refused, ["CONNECT example.com:443"]);
});
