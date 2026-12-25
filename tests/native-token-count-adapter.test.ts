// Run with: pnpm exec tsx --test tests/native-token-count-adapter.test.ts
// specs/orvlet-engine-runtime-parity.md: exact native POST /v1/token_count adapter wiring for both
// Apple Foundation Models (with live state-file Bearer auth) and Orvlet Engine (with runtime auth).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FOUNDATION_MODELS_STATE_FILE_ENV } from "../packages/shared/src/foundation-models-endpoint.ts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "../packages/shared/src/orvlet-engine.ts";
import { createNativeInputTokenCount } from "../apps/orvlet-cli/packages/adapters/src/model/apple-token-count.ts";

test("createNativeInputTokenCount routes Apple FM through live state file and Bearer token", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-token-count-fm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "fm-state.json");
  await writeFile(
    statePath,
    JSON.stringify({
      status: "ready",
      baseUrl: "http://127.0.0.1:51234/v1",
      authToken: "secret-fm-token",
    }),
  );

  let seenUrl = "";
  let seenAuth = "";
  const counter = createNativeInputTokenCount({
    providerId: "apple",
    providerTemplateId: "apple-foundation-models",
    modelId: "apple-foundation-model",
    baseUrl: "http://127.0.0.1:18090/v1",
    env: { [FOUNDATION_MODELS_STATE_FILE_ENV]: statePath },
    transport: (async (input, init) => {
      seenUrl = String(input);
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({ token_count: 4200, context_size: 8192, available_response_tokens: 3992 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  assert.ok(counter);
  const result = await counter({
    messages: [{ role: "user", content: "Hello" }],
    tools: [{ name: "Read", description: "Read file", inputSchema: { type: "object" } }],
  });
  assert.equal(seenUrl, "http://127.0.0.1:51234/v1/token_count");
  assert.equal(seenAuth, "Bearer secret-fm-token");
  assert.deepEqual(result, {
    tokenCount: 4200,
    contextSize: 8192,
    availableResponseTokens: 3992,
  });
});

test("createNativeInputTokenCount routes Orvlet Engine through runtime auth to POST /v1/token_count", async () => {
  let seenUrl = "";
  let seenAuth = "";
  let seenBody = "";
  const counter = createNativeInputTokenCount({
    providerId: "orvlet-engine",
    providerTemplateId: "orvlet-engine",
    modelId: "gemma-4-12b-it-q4",
    baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
    requestDependencies: {
      requestAuth: {
        source: {
          resolve: async () => ({
            baseUrl: "http://127.0.0.1:49210/v1",
            apiKey: "engine-secret-key",
          }),
        },
      },
    } as never,
    transport: (async (input, init) => {
      seenUrl = String(input);
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({ token_count: 11250, context_size: 32768, available_response_tokens: 21518 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  assert.ok(counter);
  const result = await counter({
    messages: [{ role: "user", content: "Explain KV caching." }],
    tools: [],
  });
  assert.equal(seenUrl, "http://127.0.0.1:49210/v1/token_count");
  assert.equal(seenAuth, "Bearer engine-secret-key");
  assert.match(seenBody, /"model":"gemma-4-12b-it-q4"/);
  assert.deepEqual(result, {
    tokenCount: 11250,
    contextSize: 32768,
    availableResponseTokens: 21518,
  });
});

test("createNativeInputTokenCount fails open to undefined on HTTP errors", async () => {
  const counter = createNativeInputTokenCount({
    providerId: "orvlet-engine",
    providerTemplateId: "orvlet-engine",
    modelId: "gemma-4-12b-it-q4",
    baseUrl: "http://127.0.0.1:49210/v1",
    transport: (async () => new Response("error", { status: 503 })) as typeof fetch,
  });
  assert.ok(counter);
  assert.equal(await counter({ messages: [{ role: "user", content: "Hi" }] }), undefined);
});
