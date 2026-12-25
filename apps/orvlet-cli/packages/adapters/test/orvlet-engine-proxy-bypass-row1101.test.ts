// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/orvlet-engine-proxy-bypass-row1101.test.ts
// Row 1101 (specs/orvlet-engine.md, "Lifecycle"): requests to this window's Orvlet Engine carry its
// per-process token to 127.0.0.1 and never go through Orvlet's HTTP proxy. The packaged-app
// acceptance found them sent to the proxy, which refused them (403, "Provider authentication
// failed."). Other providers keep following the proxy setting.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import test from "node:test";
import { generateText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "../../../../../packages/shared/src/orvlet-engine.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";

const TOKEN = "a".repeat(64);

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function chatAnswer(response: Parameters<RequestListener>[1]) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    id: "engine", created: 1, model: "orvlet/test", object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "blue" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
}

async function withEngineAndProxy(run: (engine: string, proxy: string, seen: { engine: IncomingMessage[]; proxy: IncomingMessage[] }) => Promise<void>) {
  const seen = { engine: [] as IncomingMessage[], proxy: [] as IncomingMessage[] };
  const engine = await listen((request, response) => {
    seen.engine.push(request);
    request.resume();
    chatAnswer(response);
  });
  // Like a proxy that refuses what it does not serve.
  const proxy = await listen((request, response) => {
    seen.proxy.push(request);
    request.resume();
    response.writeHead(403);
    response.end();
  });
  try {
    await run(engine.origin, proxy.origin, seen);
  } finally {
    engine.close();
    proxy.close();
  }
}

function generate(execution: AiSdkModelExecution, baseUrl: string, requestAuth?: { apiKey: string; baseUrl: string }) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const { model } = execution
    .bindModel({
      providerId: "engine",
      modelId: "orvlet/test",
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 16 }, ...(requestAuth ? { requestAuth } : {}) });
  return generateText({ model, prompt: "hi", maxRetries: 0 });
}

test("an Orvlet Engine request goes straight to 127.0.0.1, not through the HTTP proxy", async () => {
  await withEngineAndProxy(async (engine, proxy, seen) => {
    const execution = new AiSdkModelExecution({ env: {}, network: { httpProxy: proxy } });
    const result = await generate(execution, ORVLET_ENGINE_PLACEHOLDER_BASE_URL, { apiKey: TOKEN, baseUrl: `${engine}/v1` });
    assert.equal(result.text, "blue");
    assert.equal(seen.proxy.length, 0, "the proxy never sees the engine token");
    assert.equal(seen.engine.length, 1);
    assert.equal(seen.engine[0]?.headers.authorization, `Bearer ${TOKEN}`);
  });
});

test("a provider configured with its own endpoint still follows the HTTP proxy setting", async () => {
  await withEngineAndProxy(async (engine, proxy, seen) => {
    const execution = new AiSdkModelExecution({ env: {}, network: { httpProxy: proxy } });
    await assert.rejects(generate(execution, `${engine}/v1`));
    assert.equal(seen.proxy.length, 1, "the request went to the proxy");
    assert.equal(seen.engine.length, 0);
  });
});
