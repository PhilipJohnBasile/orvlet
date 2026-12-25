// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/ollama-keep-alive.test.ts
// Ollama keep-alive for agent sessions (specs/local-model-agent-aids.md): one native load call with
// `keep_alive` before a request, never retried, and a failure never fails the request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { sendOllamaKeepAlive, wantsOllamaKeepAlive } from "../src/model/ollama-keep-alive.ts";

test("only a set keep-alive on a local provider is sent", () => {
  assert.equal(wantsOllamaKeepAlive({ baseUrl: "http://127.0.0.1:11434/v1", keepAlive: "30m" }), true);
  assert.equal(wantsOllamaKeepAlive({ baseUrl: "http://127.0.0.1:11434/v1", keepAlive: undefined }), false);
  assert.equal(wantsOllamaKeepAlive({ baseUrl: "http://127.0.0.1:11434/v1", keepAlive: "5h" }), false);
  assert.equal(wantsOllamaKeepAlive({ baseUrl: "https://ollama.example.com/v1", keepAlive: "2h" }), false);
});

test("the keep-alive call goes to the native API of the provider's origin", async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push(`${request.method} ${request.url} ${body}`);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ model: "qwen3:8b", done: true, done_reason: "load" }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await sendOllamaKeepAlive({ baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "qwen3:8b", keepAlive: "-1" });
    await sendOllamaKeepAlive({ baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "qwen3:8b", keepAlive: "2h" });
  } finally {
    server.close();
  }
  assert.deepEqual(seen, [
    'POST /api/generate {"model":"qwen3:8b","stream":false,"keep_alive":-1}',
    'POST /api/generate {"model":"qwen3:8b","stream":false,"keep_alive":"2h"}',
  ]);
});

test("a failed keep-alive call is reported once and does not throw", async () => {
  let calls = 0;
  const failures: string[] = [];
  const fetchImpl = (async () => {
    calls += 1;
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  await sendOllamaKeepAlive({
    baseUrl: "http://127.0.0.1:11434/v1",
    modelId: "m",
    keepAlive: "30m",
    fetchImpl,
    onFailure: (message) => failures.push(message),
  });
  assert.equal(calls, 1);
  assert.equal(failures.length, 1);
  const status = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  await sendOllamaKeepAlive({ baseUrl: "http://127.0.0.1:11434/v1", modelId: "m", keepAlive: "30m", fetchImpl: status, onFailure: (m) => failures.push(m) });
  assert.equal(failures.length, 2);
});

test("an aborted request sends nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await sendOllamaKeepAlive({
    baseUrl: "http://127.0.0.1:11434/v1",
    modelId: "m",
    keepAlive: "30m",
    signal: controller.signal,
    fetchImpl: (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  assert.equal(calls, 0);
});
