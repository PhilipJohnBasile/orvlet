// Run with: pnpm exec tsx --test tests/provider-credential-redirects.test.ts
// specs/credential-pools.md "Redirects" and "Rotation (agent)": requests that carry provider
// credentials never follow a redirect to another origin (fetch would keep x-api-key, api-key and
// other custom key headers there), same-origin redirects keep working, and pool rotation replaces
// the key only in credential headers whose value is the key. Everything runs against loopback
// servers with synthetic keys.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  createCredentialRotationFetch,
  withRotatedKey,
} from "../apps/orvlet-cli/packages/adapters/src/model/credential-rotation-fetch.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  createSameOriginRedirectFetch,
  CrossOriginCredentialRedirectError,
  ProviderApiConfig,
  ProviderConfig,
} from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { createCredentialPoolState } from "../packages/services/src/model-provider/credentialPool.ts";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.ts";
import { ProviderModelDiscoveryError } from "../packages/services/src/model-provider/providerModelDiscoveryTypes.ts";

const KEY = "synthetic-redirect-key-000000000000001";
const KEY_B = "synthetic-redirect-key-000000000000002";
const REF = "provider:44444444-4444-4444-8444-444444444444";

interface Captured {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function listen(handler: (request: Captured, response: Parameters<RequestListener>[1]) => void) {
  const captured: Captured[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const entry = {
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(chunks).toString(),
    };
    captured.push(entry);
    handler(entry, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { server, captured, port };
}

function close(...servers: Server[]) {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}

function streamCompletion(response: Parameters<RequestListener>[1]) {
  const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1, object: "chat.completion.chunk" };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
  response.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

/** A single-key provider (no pool) whose credential also sends a custom `api-key` header. */
function singleKeyHost(baseUrl: string) {
  const payload = { schemaVersion: 1, providerId: "redirect-provider", apiKey: KEY, headers: { "api-key": KEY } };
  const provider = {
    config: { access: { credentialRef: REF }, api: { type: "openai-chat-completions", baseUrl } },
  };
  const model = { config: { enabled: true } };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => (id === "redirect-provider" ? provider : undefined),
      getModel: (providerId: string, id: string) =>
        providerId === "redirect-provider" && id === "fixture-model" ? model : undefined,
    } as never,
    credentialStore: { load: async () => JSON.stringify(payload) },
  });
  return async (input: { credentialBinding?: never; providerId: string; modelId: string }) => {
    const response = await resolve({
      requestId: "r",
      sessionId: "s",
      reason: "model-request",
      workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
      providerId: input.providerId,
      modelSelection: { providerId: input.providerId, modelId: input.modelId },
      ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
    } as never);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
    return response;
  };
}

function createModel(baseUrl: string) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ credentialRef: REF, hasApiKey: true }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId: "redirect-provider",
    modelId: "fixture-model",
    providerConfig: registry.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: false,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: {
        maxOutputTokens: { max: 128, map: "{}" },
        reasoningLevel: { values: ["default"], map: "{}" },
      },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

async function drain(baseUrl: string) {
  const model = createModel(baseUrl);
  let text = "";
  await runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt: singleKeyHost(baseUrl) } as never, async () => {
    for await (const event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
      const typed = event as { type?: string; text?: string; delta?: string };
      if (typed.type === "text_delta" || typed.type === "text-delta") text += typed.text ?? typed.delta ?? "";
    }
  });
  return text;
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? `${error.message} ${JSON.stringify(error, Object.getOwnPropertyNames(error))}`
    : String(error);
}

test("a model request never follows a redirect to another origin, even with a single key", { timeout: 20_000 }, async () => {
  const other = await listen((_request, response) => streamCompletion(response));
  // localhost and 127.0.0.1 are different origins although they reach the same machine.
  const otherOrigin = `http://localhost:${other.port}`;
  const origin = await listen((_request, response) => {
    response.writeHead(307, { location: `${otherOrigin}/v1/chat/completions` });
    response.end();
  });
  try {
    await assert.rejects(drain(`http://127.0.0.1:${origin.port}/v1`), (error: unknown) => {
      const text = errorText(error);
      assert.ok(text.includes(otherOrigin), text);
      assert.equal(text.includes(KEY), false, "no key value in the surfaced error");
      return true;
    });
    assert.equal(origin.captured.length, 1, "no retry of a refused redirect");
    assert.deepEqual(other.captured, [], "nothing, and no key header, reached the other origin");
  } finally {
    close(origin.server, other.server);
  }
});

test("a same-origin redirect is followed with the same credential headers and body", { timeout: 20_000 }, async () => {
  const origin = await listen((request, response) => {
    if (request.url === "/v1/chat/completions") {
      response.writeHead(308, { location: "/v2/chat/completions" });
      response.end();
      return;
    }
    streamCompletion(response);
  });
  try {
    assert.equal(await drain(`http://127.0.0.1:${origin.port}/v1`), "ok");
    assert.equal(origin.captured.length, 2);
    const [first, second] = origin.captured;
    assert.equal(second!.url, "/v2/chat/completions");
    assert.equal(second!.method, "POST");
    assert.equal(second!.body, first!.body);
    assert.equal(second!.headers.authorization, `Bearer ${KEY}`);
    assert.equal(second!.headers["api-key"], KEY);
  } finally {
    close(origin.server);
  }
});

test("model discovery refuses a cross-origin redirect and follows a same-origin one", { timeout: 20_000 }, async () => {
  const other = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "leaked-model" }] }));
  });
  const otherOrigin = `http://localhost:${other.port}`;
  const origin = await listen((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(302, { location: `${otherOrigin}/v1/models` });
      response.end();
      return;
    }
    if (request.url === "/same/v1/models") {
      response.writeHead(301, { location: "/moved/v1/models" });
      response.end();
      return;
    }
    if (request.url === "/moved/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  try {
    await assert.rejects(
      discoverProviderModels({
        apiType: "anthropic-messages",
        baseUrl: `http://127.0.0.1:${origin.port}/v1`,
        apiKey: KEY,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderModelDiscoveryError, errorText(error));
        assert.ok(error.message.includes(otherOrigin), error.message);
        return true;
      },
    );
    assert.deepEqual(other.captured, [], "the x-api-key header never reached the other origin");

    const result = await discoverProviderModels({
      apiType: "anthropic-messages",
      baseUrl: `http://127.0.0.1:${origin.port}/same/v1`,
      apiKey: KEY,
    });
    assert.deepEqual(result.models.map((model) => model.modelId), ["fixture-model"]);
    const moved = origin.captured.find((request) => request.url === "/moved/v1/models");
    assert.equal(moved?.headers["x-api-key"], KEY);
  } finally {
    close(origin.server, other.server);
  }
});

test("the redirect guard: 303 continues as GET without a body; other origins throw", { timeout: 20_000 }, async () => {
  const origin = await listen((request, response) => {
    if (request.url === "/submit") {
      response.writeHead(303, { location: "/result" });
      response.end();
      return;
    }
    if (request.url === "/away") {
      response.writeHead(302, { location: "http://localhost:1/elsewhere" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("done");
  });
  const fetch = createSameOriginRedirectFetch(globalThis.fetch);
  const base = `http://127.0.0.1:${origin.port}`;
  try {
    const response = await fetch(`${base}/submit`, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", "x-goog-api-key": KEY },
    });
    assert.equal(await response.text(), "done");
    const result = origin.captured[1]!;
    assert.equal(result.method, "GET");
    assert.equal(result.body, "");
    assert.equal(result.headers["x-goog-api-key"], KEY);
    await assert.rejects(
      fetch(new Request(`${base}/away`, { headers: { "x-api-key": KEY } })),
      (error: unknown) =>
        error instanceof CrossOriginCredentialRedirectError && error.targetOrigin === "http://localhost:1",
    );
  } finally {
    close(origin.server);
  }
});

test("rotation replaces the key only in credential headers whose value is the key", async () => {
  // A short key occurs inside unrelated header values; those must never change.
  const rotated = withRotatedKey(
    {
      authorization: "Bearer ab",
      "x-api-key": "ab",
      "x-title": "ab testing lab",
      "user-agent": "Orvlet/ab",
      "x-request-note": "ab",
      "x-custom-key": "ab",
      "api-key": "prefix-ab",
    },
    "ab",
    "cd",
    ["x-custom-key"],
  );
  assert.equal(rotated.get("authorization"), "Bearer cd");
  assert.equal(rotated.get("x-api-key"), "cd");
  assert.equal(rotated.get("x-custom-key"), "cd", "a configured header that holds exactly the key");
  assert.equal(rotated.get("x-title"), "ab testing lab");
  assert.equal(rotated.get("user-agent"), "Orvlet/ab");
  assert.equal(rotated.get("x-request-note"), "ab", "not a credential header");
  assert.equal(rotated.get("api-key"), "prefix-ab", "not an exact match");
});

test("rotation re-sends with only the credential header changed, and never uses an empty key", { timeout: 20_000 }, async () => {
  const origin = await listen((request, response) => {
    response.writeHead(request.headers.authorization === `Bearer ${KEY}` ? 429 : 200, {
      "content-type": "application/json",
    });
    response.end("{}");
  });
  const url = `http://127.0.0.1:${origin.port}/v1/chat/completions`;
  const headers = { authorization: `Bearer ${KEY}`, "x-title": `note ${KEY}`, "content-type": "application/json" };
  try {
    const rotating = createCredentialRotationFetch(globalThis.fetch, {
      providerId: "p",
      apiKey: KEY,
      rotate: async () => ({ apiKey: KEY_B, keyId: "k-000000000001", fromKeyId: "primary" }),
    });
    assert.equal((await rotating(url, { method: "POST", body: "{}", headers })).status, 200);
    assert.equal(origin.captured[1]!.headers.authorization, `Bearer ${KEY_B}`);
    assert.equal(origin.captured[1]!.headers["x-title"], `note ${KEY}`);

    // An empty key is never rotated from, nor rotated to.
    origin.captured.length = 0;
    let rotations = 0;
    const fromEmpty = createCredentialRotationFetch(globalThis.fetch, {
      providerId: "p",
      apiKey: "",
      rotate: async () => {
        rotations += 1;
        return { apiKey: KEY_B, keyId: "k-000000000001", fromKeyId: "primary" };
      },
    });
    assert.equal((await fromEmpty(url, { method: "POST", body: "{}", headers })).status, 429);
    const toEmpty = createCredentialRotationFetch(globalThis.fetch, {
      providerId: "p",
      apiKey: KEY,
      rotate: async () => {
        rotations += 1;
        return { apiKey: " ", keyId: "k-000000000001", fromKeyId: "primary" };
      },
    });
    assert.equal((await toEmpty(url, { method: "POST", body: "{}", headers })).status, 429);
    assert.equal(rotations, 1, "only the non-empty starting key asked for another key");
    assert.equal(origin.captured.length, 2, "no request was re-sent with an empty key");
  } finally {
    close(origin.server);
  }
});

test("the Host never pools an empty key", async () => {
  const provider = {
    config: {
      access: {
        credentialRef: REF,
        keyPool: { strategy: "round-robin", keys: [{ id: "k-000000000001" }, { id: "k-000000000002" }] },
      },
      api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9/v1" },
    },
  };
  const model = { config: { enabled: true } };
  const payload = {
    schemaVersion: 1,
    providerId: "pool-provider",
    apiKey: KEY,
    poolKeys: [
      { id: "k-000000000001", apiKey: " " },
      { id: "k-000000000002", apiKey: KEY_B },
    ],
  };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: { getProvider: () => provider, getModel: () => model } as never,
    credentialStore: { load: async () => JSON.stringify(payload) },
    credentialPools: createCredentialPoolState(),
  });
  const seen = new Set<string | undefined>();
  for (let index = 0; index < 4; index += 1) {
    const response = await resolve({
      requestId: `r${index}`,
      sessionId: "s",
      reason: "model-request",
      workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
      providerId: "pool-provider",
      modelSelection: { providerId: "pool-provider", modelId: "fixture-model" },
      credentialBinding: {
        credentialRef: REF,
        apiType: "openai-chat-completions",
        baseUrl: "http://127.0.0.1:9/v1",
      },
    } as never);
    assert.ok(response.headersApplied);
    seen.add(response.requestAuth?.apiKey);
    assert.equal(response.credentialPool?.poolSize, 2, "the empty key is not a pool member");
  }
  assert.deepEqual([...seen].sort(), [KEY, KEY_B].sort());
});
