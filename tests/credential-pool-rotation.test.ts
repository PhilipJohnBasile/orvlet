// Run with: pnpm exec tsx --test tests/credential-pool-rotation.test.ts
// specs/credential-pools.md "Rotation (agent)": the real model adapter against a local
// OpenAI-compatible server and the real Host credential resolver. A 429 for key A is retried with
// key B of the same provider (same URL, same body, same model); a single key is unchanged; key values
// never reach logs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import { ModelRetryBudget, runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  classifyCredentialResponse,
  parseRetryAfterMs,
} from "../apps/orvlet-cli/packages/adapters/src/model/credential-rotation-fetch.ts";
import { createAttemptCredentialRotation } from "../apps/orvlet-cli/packages/adapters/src/model/runner-runtime-headers.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
} from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { createCredentialPoolState } from "../packages/services/src/model-provider/credentialPool.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";
import { createCredentialRotationFetch } from "../apps/orvlet-cli/packages/adapters/src/model/credential-rotation-fetch.ts";

const KEY_A = "synthetic-rotation-key-A-000000000001";
const KEY_B = "synthetic-rotation-key-B-000000000002";
const KEY_C = "synthetic-rotation-key-C-000000000003";
const REF = "provider:33333333-3333-4333-8333-333333333333";

interface Captured {
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function withServer(
  statusForKey: (key: string) => number,
  run: (baseUrl: string, captured: Captured[]) => Promise<void>,
  retryAfter = "7",
): Promise<void> {
  const captured: Captured[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    captured.push({ url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString() });
    const key = String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const status = statusForKey(key);
    if (status !== 200) {
      response.writeHead(status, { "content-type": "application/json", "retry-after": retryAfter });
      response.end(JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error" } }));
      return;
    }
    const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, captured);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function recordingLogger() {
  const lines: string[] = [];
  const record = (level: string) => (message: string, context?: unknown) =>
    lines.push(`${level} ${message} ${JSON.stringify(context ?? {})}`);
  return {
    lines,
    logger: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
      child: () => undefined,
    } as never,
  };
}

function hostFor(baseUrl: string, pool: { keys: string[]; strategy?: "round-robin" | "fill-first" } | null) {
  const [primary, ...more] = pool?.keys ?? [KEY_A];
  const ids = more.map((_, index) => `k-${String(index + 1).padStart(12, "0")}`);
  const payload = {
    schemaVersion: 1,
    providerId: "pool-provider",
    apiKey: primary,
    ...(ids.length > 0 ? { poolKeys: ids.map((id, index) => ({ id, apiKey: more[index] })) } : {}),
  };
  const provider = {
    config: {
      access: {
        credentialRef: REF,
        ...(ids.length > 0
          ? { keyPool: { strategy: pool?.strategy ?? "round-robin", keys: ids.map((id) => ({ id })) } }
          : {}),
      },
      api: { type: "openai-chat-completions", baseUrl },
    },
  };
  const model = { config: { enabled: true } };
  const pools = createCredentialPoolState();
  const requests: OrvletProviderRuntimeHeadersRequestParams[] = [];
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => (id === "pool-provider" ? provider : undefined),
      getModel: (providerId: string, id: string) =>
        providerId === "pool-provider" && id === "fixture-model" ? model : undefined,
    } as never,
    credentialStore: { load: async () => JSON.stringify(payload) },
    credentialPools: pools,
  });
  // The agent's port: one Host request per physical request attempt or rotation.
  const refreshRuntimeHeadersBeforeAttempt = async (input: {
    credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"];
    credentialOutcome?: OrvletProviderRuntimeHeadersRequestParams["credentialOutcome"];
    providerId: string;
    modelId: string;
  }) => {
    const request: OrvletProviderRuntimeHeadersRequestParams = {
      requestId: `r${requests.length}`,
      sessionId: "s",
      reason: "model-request",
      workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
      providerId: input.providerId,
      modelSelection: { providerId: input.providerId, modelId: input.modelId },
      ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
      ...(input.credentialOutcome ? { credentialOutcome: input.credentialOutcome } : {}),
    };
    requests.push(request);
    // The Host validates the params like orvletAgentService does before resolving.
    if (!orvletProviderRuntimeHeadersRequestParamsSchema.safeParse(request).success) {
      throw new Error("Invalid provider runtime headers request params");
    }
    const response = await resolve(request);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
    return response;
  };
  return { pools, requests, refreshRuntimeHeadersBeforeAttempt };
}

function createModel(baseUrl: string, logger: never) {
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
    logger,
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId: "pool-provider",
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

async function drain(model: ReturnType<typeof createModel>, context: Record<string, unknown>) {
  let text = "";
  await runWithModelInvocationContext({ modelRetryBudget: ModelRetryBudget.Single, ...context } as never, async () => {
    for await (const event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
      const delta = (event as { type?: string; text?: string; delta?: string }).type === "text-delta"
        ? ((event as { text?: string; delta?: string }).text ?? (event as { delta?: string }).delta ?? "")
        : "";
      text += delta;
    }
  });
  return text;
}

test("a 429 for key A is sent again with key B of the same provider, same URL and body", { timeout: 20_000 }, async () => {
  await withServer(
    (key) => (key === KEY_A ? 429 : 200),
    async (baseUrl, captured) => {
      const { lines, logger } = recordingLogger();
      const host = hostFor(baseUrl, { keys: [KEY_A, KEY_B], strategy: "fill-first" });
      const model = createModel(baseUrl, logger);
      await drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(captured.length, 2);
      assert.equal(captured[0]!.headers.authorization, `Bearer ${KEY_A}`);
      assert.equal(captured[1]!.headers.authorization, `Bearer ${KEY_B}`);
      assert.equal(captured[1]!.url, captured[0]!.url, "same endpoint");
      assert.equal(captured[1]!.body, captured[0]!.body, "same body, so the same model");
      assert.equal(JSON.parse(captured[1]!.body).model, "fixture-model");
      // The Host was asked only about this provider and learned about the rate limit with Retry-After.
      assert.deepEqual(new Set(host.requests.map((request) => request.providerId)), new Set(["pool-provider"]));
      assert.deepEqual(host.requests[1]!.credentialOutcome, {
        keyId: "primary",
        outcome: "rate_limited",
        retryAfterMs: 7_000,
      });
      const status = host.pools.status("pool-provider", ["primary", "k-000000000001"]);
      assert.equal(status[0]!.state, "cooling");
      assert.equal(status[1]!.state, "ready");
      // Logs name key ids only.
      assert.ok(lines.some((line) => line.includes("model.credential.rotated") && line.includes("k-000000000001")));
      for (const line of lines) {
        assert.equal(line.includes(KEY_A), false, line);
        assert.equal(line.includes(KEY_B), false, line);
      }
    },
  );
});

test("round robin uses the pool in turn and rotates past every limited key", { timeout: 20_000 }, async () => {
  await withServer(
    (key) => (key === KEY_C ? 200 : 429),
    async (baseUrl, captured) => {
      const { logger } = recordingLogger();
      const host = hostFor(baseUrl, { keys: [KEY_A, KEY_B, KEY_C] });
      const model = createModel(baseUrl, logger);
      await drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.deepEqual(
        captured.map((request) => request.headers.authorization),
        [`Bearer ${KEY_A}`, `Bearer ${KEY_B}`, `Bearer ${KEY_C}`],
      );
    },
  );
});

test("when every key is limited the last 429 surfaces unchanged", { timeout: 20_000 }, async () => {
  await withServer(
    () => 429,
    async (baseUrl, captured) => {
      const { lines, logger } = recordingLogger();
      const host = hostFor(baseUrl, { keys: [KEY_A, KEY_B] });
      const model = createModel(baseUrl, logger);
      await assert.rejects(
        drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt }),
        (error: unknown) => {
          // The surfaced failure (what diagnostics and the transcript see) carries no key value.
          const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
          assert.equal(text.includes(KEY_A) || text.includes(KEY_B), false);
          return true;
        },
      );
      assert.equal(captured.length, 2, "each key once, no loop");
      for (const line of lines) assert.equal(line.includes(KEY_A) || line.includes(KEY_B), false, line);
      const status = host.pools.status("pool-provider", ["primary", "k-000000000001"]);
      assert.deepEqual(status.map((key) => key.state), ["cooling", "cooling"]);
    },
  );
});

test("a Retry-After beyond the protocol bound still rotates and cools the key for at most 1 h", { timeout: 20_000 }, async () => {
  for (const retryAfter of ["100000", "9".repeat(400), new Date(Date.now() + 7 * 86_400_000).toUTCString()]) {
    await withServer(
      (key) => (key === KEY_A ? 429 : 200),
      async (baseUrl, captured) => {
        const { logger } = recordingLogger();
        const host = hostFor(baseUrl, { keys: [KEY_A, KEY_B], strategy: "fill-first" });
        const model = createModel(baseUrl, logger);
        const before = Date.now();
        await drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
        assert.equal(captured.length, 2, retryAfter);
        assert.equal(captured[1]!.headers.authorization, `Bearer ${KEY_B}`);
        const primary = host.pools.status("pool-provider", ["primary", "k-000000000001"])[0]!;
        assert.equal(primary.state, "cooling");
        assert.ok(primary.cooldownUntil! <= Date.now() + 3_600_000 && primary.cooldownUntil! >= before + 3_000_000);
      },
      retryAfter,
    );
  }
});

test("a redirected rate-limit response never sends another pool key", { timeout: 20_000 }, async () => {
  // A provider that redirects to another origin forwards custom credential headers such as
  // x-api-key there; rotation must not spray the rest of the pool at that origin.
  const seenByOther: string[] = [];
  const other = createServer((request, response) => {
    seenByOther.push(String(request.headers["x-api-key"]));
    response.writeHead(429, { "content-type": "application/json" });
    response.end("{}");
  });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const otherPort = (other.address() as { port: number }).port;
  const origin = createServer((_request, response) => {
    response.writeHead(307, { location: `http://localhost:${otherPort}/elsewhere` });
    response.end();
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  try {
    const keys = [KEY_A, KEY_B, KEY_C];
    let rotations = 0;
    const fetch = createCredentialRotationFetch(globalThis.fetch, {
      providerId: "pool-provider",
      apiKey: KEY_A,
      rotate: async () => {
        rotations += 1;
        const apiKey = keys[rotations];
        return apiKey ? { apiKey, keyId: `k-00000000000${rotations}`, fromKeyId: "primary" } : undefined;
      },
    });
    const response = await fetch(`http://127.0.0.1:${(origin.address() as { port: number }).port}/v1/messages`, {
      method: "POST",
      body: "{}",
      headers: { "x-api-key": KEY_A },
    });
    assert.equal(response.status, 429);
    assert.equal(rotations, 0);
    assert.deepEqual(seenByOther, [KEY_A]);
  } finally {
    for (const server of [origin, other]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("a single key is unchanged: no rotation, no outcome, the 429 surfaces", { timeout: 20_000 }, async () => {
  await withServer(
    () => 429,
    async (baseUrl, captured) => {
      const { lines, logger } = recordingLogger();
      const host = hostFor(baseUrl, null);
      const model = createModel(baseUrl, logger);
      await assert.rejects(
        drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt }),
      );
      assert.equal(captured.length, 1);
      assert.equal(host.requests.length, 1);
      assert.equal(host.requests[0]!.credentialOutcome, undefined);
      assert.equal(lines.some((line) => line.includes("model.credential.rotated")), false);
    },
  );
});

test("an invalid key (401) is marked invalid and the next key is used", { timeout: 20_000 }, async () => {
  await withServer(
    (key) => (key === KEY_A ? 401 : 200),
    async (baseUrl, captured) => {
      const { logger } = recordingLogger();
      const host = hostFor(baseUrl, { keys: [KEY_A, KEY_B] });
      const model = createModel(baseUrl, logger);
      await drain(model, { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(captured.length, 2);
      assert.equal(host.pools.status("pool-provider", ["primary", "k-000000000001"])[0]!.state, "invalid");
    },
  );
});

test("response classification and Retry-After parsing", async () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  assert.equal(await classifyCredentialResponse(new Response("", { status: 429 })), "rate_limited");
  assert.equal(await classifyCredentialResponse(new Response("", { status: 402 })), "rate_limited");
  assert.equal(await classifyCredentialResponse(new Response("", { status: 401 })), "invalid");
  assert.equal(
    await classifyCredentialResponse(json(403, { error: { code: "insufficient_quota" } })),
    "rate_limited",
  );
  assert.equal(await classifyCredentialResponse(json(400, { error: { code: "invalid_api_key" } })), "invalid");
  assert.equal(await classifyCredentialResponse(json(403, { error: { code: "permission_denied" } })), undefined);
  assert.equal(await classifyCredentialResponse(new Response("", { status: 500 })), undefined);
  assert.equal(await classifyCredentialResponse(new Response("", { status: 200 })), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ "retry-after-ms": "1500" })), 1_500);
  assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "3" })), 3_000);
  assert.equal(
    parseRetryAfterMs(new Headers({ "retry-after": new Date(10_000).toUTCString() }), 4_000),
    6_000,
  );
  assert.equal(parseRetryAfterMs(new Headers()), undefined);
});

test("a rotation handle stops after poolSize − 1 rotations and at an unavailable key", async () => {
  const outcomes: unknown[] = [];
  let next = 0;
  const rotation = createAttemptCredentialRotation({
    first: { keyId: "primary", available: true, poolSize: 3 },
    refresh: async (outcome) => {
      outcomes.push(outcome);
      next += 1;
      return {
        requestAuth: { apiKey: `key-${next}` },
        credentialPool: { keyId: `k-00000000000${next}`, available: true, poolSize: 3 },
      };
    },
  });
  assert.deepEqual(await rotation({ outcome: "rate_limited" }), {
    apiKey: "key-1",
    keyId: "k-000000000001",
    fromKeyId: "primary",
  });
  assert.equal((await rotation({ outcome: "rate_limited" }))?.fromKeyId, "k-000000000001");
  // The third outcome is still reported, but no further rotation happens.
  assert.equal(await rotation({ outcome: "invalid" }), undefined);
  assert.equal(outcomes.length, 3);

  const unavailable = createAttemptCredentialRotation({
    first: { keyId: "primary", available: true, poolSize: 2 },
    refresh: async () => ({
      requestAuth: { apiKey: "other" },
      credentialPool: { keyId: "k-000000000001", available: false, poolSize: 2 },
    }),
  });
  assert.equal(await unavailable({ outcome: "rate_limited" }), undefined);
});
