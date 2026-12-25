// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import { generateText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import {
  AiSdkModelExecution,
  withoutEmptyCredentialHeaders,
} from "../src/model/model-execution.ts";

const ENV_SENTINEL = "env-key-must-not-leave-the-process";

async function captureKeylessRequestHeaders(
  apiType: "anthropic-messages" | "openai-responses",
): Promise<IncomingHttpHeaders> {
  let captured: IncomingHttpHeaders | undefined;
  const server = createServer((request, response) => {
    captured = request.headers;
    request.resume();
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { type: "invalid_request_error", message: "fixture" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const registry = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig(),
        // Header-only authentication: the configuration is valid without an API key.
        api: new ProviderApiConfig({
          type: apiType,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          headers: { "x-gateway-token": "gateway-fixture" },
        }),
      }),
    );
    if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
    const execution = new AiSdkModelExecution({ env: {} });
    const { model } = execution
      .bindModel({
        providerId: "local",
        modelId: "local-fixture-model",
        providerConfig: registry.config,
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      })
      .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 16 } });
    await generateText({ model, prompt: "hi", maxRetries: 0 }).catch(() => undefined);
  } finally {
    server.close();
  }
  assert.ok(captured, "the fixture server received the request");
  return captured;
}

test("header-only auth never sends the process-environment API key or an empty credential", async () => {
  const saved = { anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY };
  process.env.ANTHROPIC_API_KEY = ENV_SENTINEL;
  process.env.OPENAI_API_KEY = ENV_SENTINEL;
  try {
    for (const apiType of ["anthropic-messages", "openai-responses"] as const) {
      const headers = await captureKeylessRequestHeaders(apiType);
      assert.equal(headers["x-api-key"], undefined, apiType);
      assert.equal(headers.authorization, undefined, apiType);
      assert.equal(headers["x-gateway-token"], "gateway-fixture", apiType);
    }
  } finally {
    if (saved.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved.anthropic;
    if (saved.openai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved.openai;
  }
});

test("only empty credential headers are removed", async () => {
  const seen: Array<Record<string, string>> = [];
  const fetch = withoutEmptyCredentialHeaders(async (_input, init) => {
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    return new Response("{}");
  });
  await fetch("http://127.0.0.1/", { headers: { "x-api-key": "", authorization: "Bearer ", "x-other": "1" } });
  await fetch("http://127.0.0.1/", { headers: { "x-api-key": "real", authorization: "Bearer real" } });
  assert.deepEqual(seen[0], { "x-other": "1" });
  assert.deepEqual(seen[1], { "x-api-key": "real", authorization: "Bearer real" });
});
