// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test from "node:test";
import { generateText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import {
  MODEL_HTTP_DISPATCHER_TIMEOUTS,
  createModelDirectFetch,
} from "../src/model/model-http-dispatcher.ts";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.ts";

// undici checks its timeouts on a timer with roughly one-second resolution, so the delay must
// comfortably exceed one second for the short-timeout control to fire.
const HEADER_DELAY_MS = 1_500;
const SHORT_TIMEOUT_MS = 200;

async function withServer(handler: RequestListener, run: (origin: string) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// Sends nothing, not even headers, until HEADER_DELAY_MS has passed, then pauses again inside the
// body: like a local runtime that answers only after processing a long prompt.
const slowPlainHandler: RequestListener = (request, response) => {
  request.resume();
  setTimeout(() => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("first");
    setTimeout(() => response.end(" last"), HEADER_DELAY_MS);
  }, HEADER_DELAY_MS);
};

// A chat-completions server that stays silent (no headers) before it answers.
const slowChatHandler: RequestListener = (request, response) => {
  request.resume();
  setTimeout(() => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "slow",
        created: 1,
        model: "slow-model",
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: "late answer" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  }, HEADER_DELAY_MS);
};

test("model requests disable undici's headers and body timeouts", () => {
  assert.deepEqual({ ...MODEL_HTTP_DISPATCHER_TIMEOUTS }, { headersTimeout: 0, bodyTimeout: 0 });
});

test("a response slower than the transport timeouts is aborted with them and kept without them", async () => {
  await withServer(slowPlainHandler, async (origin) => {
    // Control: the same dispatcher with short timeouts standing in for Node's 300 s defaults.
    const shortTimeouts = createModelDirectFetch({
      headersTimeout: SHORT_TIMEOUT_MS,
      bodyTimeout: SHORT_TIMEOUT_MS,
    });
    await assert.rejects(shortTimeouts(origin, { method: "POST", body: "{}" }), (error: unknown) => {
      const cause = (error as { cause?: { code?: string } }).cause;
      return cause?.code === "UND_ERR_HEADERS_TIMEOUT";
    });

    const response = await createModelDirectFetch()(origin, { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "first last");
  });
});

test("the model execution sends direct requests through the model dispatcher", async () => {
  await withServer(slowChatHandler, async (origin) => {
    const registry = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig(),
        api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `${origin}/v1` }),
      }),
    );
    if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
    const generateWith = (execution: AiSdkModelExecution) => {
      const { model } = execution
        .bindModel({
          providerId: "local",
          modelId: "slow-model",
          providerConfig: registry.config,
          supportsJsonSchemaOutput: false,
          optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
        })
        .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 16 } });
      return generateText({ model, prompt: "hi", maxRetries: 0 });
    };

    await assert.rejects(
      generateWith(
        new AiSdkModelExecution(
          { env: {} },
          {
            directTransportTimeouts: {
              headersTimeout: SHORT_TIMEOUT_MS,
              bodyTimeout: SHORT_TIMEOUT_MS,
            },
          },
        ),
      ),
      "short transport timeouts abort the silent request (control)",
    );
    const result = await generateWith(new AiSdkModelExecution({ env: {} }));
    assert.equal(result.text, "late answer");
  });
});

// Answers with the headers model adapters depend on, and echoes the request so tests can check
// what reached the server.
const headerEchoHandler: RequestListener = (request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    response.writeHead(429, {
      "content-type": "text/event-stream",
      "retry-after": "7",
      "x-request-id": "req-1",
      "x-ratelimit-remaining-requests": "0",
    });
    response.end(
      JSON.stringify({
        method: request.method,
        marker: request.headers["x-marker"] ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });
};

function assertModelHeaders(response: Response) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("retry-after"), "7");
  assert.equal(response.headers.get("x-request-id"), "req-1");
  assert.equal(response.headers.get("x-ratelimit-remaining-requests"), "0");
}

// Regression: on Node 26 (bundled undici 8) passing the package undici 7 Agent as the dispatcher
// of the global fetch returned every response with no headers at all.
test("direct model requests keep every response header on this Node version", async () => {
  await withServer(headerEchoHandler, async (origin) => {
    const response = await createModelDirectFetch()(origin, { method: "POST", body: "{}" });
    assertModelHeaders(response);
    assert.deepEqual(await response.json(), { method: "POST", marker: null, body: "{}" });
  });
});

test("a global Request from a wrapper keeps its method, headers and body and the response headers", async () => {
  await withServer(headerEchoHandler, async (origin) => {
    const request = new Request(origin, {
      method: "POST",
      headers: { "x-marker": "from-request" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    const response = await createModelDirectFetch()(request);
    assertModelHeaders(response);
    assert.deepEqual(await response.json(), {
      method: "POST",
      marker: "from-request",
      body: JSON.stringify({ prompt: "hi" }),
    });
  });
});

test("options passed with a global Request win over the Request's own", async () => {
  await withServer(headerEchoHandler, async (origin) => {
    const request = new Request(origin, { method: "POST", body: "original" });
    const response = await createModelDirectFetch()(request, {
      headers: { "x-marker": "from-init" },
      body: "patched",
    });
    assertModelHeaders(response);
    assert.deepEqual(await response.json(), { method: "POST", marker: "from-init", body: "patched" });
  });
});

test("aborting a global Request's own signal cancels the direct model request", async () => {
  await withServer(slowPlainHandler, async (origin) => {
    const controller = new AbortController();
    const request = new Request(origin, { method: "POST", body: "{}", signal: controller.signal });
    const pending = createModelDirectFetch()(request);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, (error: unknown) => (error as { name?: string }).name === "AbortError");
  });
});

test("proxy-aware wrapping still falls through to the model dispatcher for direct requests", async () => {
  await withServer(slowPlainHandler, async (origin) => {
    const direct = createNetworkProxyFetch({ env: {}, fetch: createModelDirectFetch() });
    const response = await direct(origin, { method: "POST", body: "{}" });
    assert.equal(await response.text(), "first last");
  });
});
