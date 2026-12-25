// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-task-speed-tier.test.ts
// specs/session-fast-mode.md: task priority is request-scoped, while saved provider tiers remain authoritative when off.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  runWithModelInvocationContext,
  type ModelInvocationContext,
} from "@orvlet/contracts";
import {
  mapProviderRequestOptions,
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  type ProviderApiType,
  type ProviderRequestOptions,
} from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { createProviderRequestOptionsFetch } from "../src/model/provider-request-options-fetch.ts";

const MODEL_CONFIG = {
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
    // The loopback fixture stands in for a cloud endpoint: an endpoint on this Mac is sent a speed only
    // when the model declares it (specs/model-capability-lifecycle.md "Speeds on this Mac").
    requestControls: { serviceTiers: ["priority", "default", "flex"] },
  },
  optionSpecs: {
    maxOutputTokens: { max: 128, map: "{}" },
    reasoningLevel: { values: ["default"], map: "{}" },
  },
} as never;

type SavedTier = NonNullable<ProviderRequestOptions["serviceTier"]>;

async function recordRequests(
  savedTier: SavedTier,
  contexts: readonly ModelInvocationContext[],
): Promise<{ bodies: Array<Record<string, unknown>>; providerOptions: ProviderRequestOptions }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "recorded", type: "invalid_request_error" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const providerOptions: ProviderRequestOptions = { serviceTier: savedTier, verbosity: "low" };

  try {
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-responses",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          requestOptions: providerOptions,
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    });
    const model = adapter.createModel({
      providerId: "provider-a",
      modelId: "model-a",
      providerConfig: created.config,
      modelConfig: MODEL_CONFIG,
      options: { maxOutputTokens: 64, reasoningLevel: "default" },
    });

    for (const context of contexts) {
      await runWithModelInvocationContext(context, async () => {
        try {
          for await (const _event of model.streamText({ messages: [{ role: "user", content: "hello" }] } as never)) {
            // Drain the deliberately refused fixture request.
          }
        } catch {
          // The fixture server refuses each request after recording its body.
        }
      });
    }
    return { bodies, providerOptions };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("saved default, flex, and priority tiers map through without a task override", { timeout: 20_000 }, async () => {
  for (const tier of ["default", "flex", "priority"] as const) {
    const result = await recordRequests(tier, [{}]);
    assert.equal(result.bodies[0]?.service_tier, tier, `saved provider tier ${tier}`);
    assert.equal(result.providerOptions.serviceTier, tier);
    assert.equal((result.bodies[0]?.text as { verbosity?: string } | undefined)?.verbosity, "low");
  }
});

test("an explicit task tier overrides saved provider tiers without rewriting provider options", { timeout: 20_000 }, async () => {
  for (const tier of ["priority", "default", "flex"] as const) {
    const result = await recordRequests("priority", [{ requestServiceTierOverride: tier }]);
    assert.equal(result.bodies[0]?.service_tier, tier);
    assert.equal(result.providerOptions.serviceTier, "priority");
    assert.equal((result.bodies[0]?.text as { verbosity?: string } | undefined)?.verbosity, "low");
  }
});

test("an explicit tier override does not leak into the next inherited request", { timeout: 20_000 }, async () => {
  const result = await recordRequests("flex", [
    { requestServiceTierOverride: "priority" },
    {},
  ]);
  assert.deepEqual(result.bodies.map((body) => body.service_tier), ["priority", "flex"]);
  assert.equal(result.providerOptions.serviceTier, "flex");
});

test("a model-mapped service_tier keeps precedence over an explicit task tier", async () => {
  const providerOptions: ProviderRequestOptions = { serviceTier: "flex", verbosity: "low" };
  const baseUrl = "http://127.0.0.1:8080/v1";
  const makeMapping = (options: ProviderRequestOptions) =>
    mapProviderRequestOptions({
      apiType: "openai-responses" as ProviderApiType,
      options,
      baseUrl,
      modelControls: { serviceTiers: ["priority", "default", "flex"] },
    });
  let sentBody: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (_request, init) => {
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestOptionsFetch = createProviderRequestOptionsFetch(transport, {
    providerId: "provider-a",
    mapping: makeMapping(providerOptions),
    resolveMapping: (serviceTierOverride) =>
      makeMapping({ ...providerOptions, serviceTier: serviceTierOverride }),
  });

  await runWithModelInvocationContext({ requestServiceTierOverride: "default" }, () =>
    requestOptionsFetch("http://127.0.0.1:8080/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "model-a",
        service_tier: "flex", // Written by the model option map before provider request options run.
        text: { verbosity: "high" },
      }),
    }),
  );

  assert.equal(sentBody?.service_tier, "flex");
  // The request's own verbosity wins; the default text format is added because the request set
  // none (specs/cloud-provider-credentials.md, "Request options").
  assert.deepEqual(sentBody?.text, { verbosity: "high", format: { type: "text" } });
  assert.equal(providerOptions.serviceTier, "flex");
});

test("a task tier does not invent a field for Vertex Chat Completions", async () => {
  const providerOptions: ProviderRequestOptions = { serviceTier: "flex" };
  const mapOptions = (serviceTier?: SavedTier) =>
    mapProviderRequestOptions({
      apiType: "openai-chat-completions",
      credentialSourceType: "google-adc",
      options: serviceTier ? { ...providerOptions, serviceTier } : providerOptions,
    });
  let sentBody: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (_request, init) => {
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestOptionsFetch = createProviderRequestOptionsFetch(transport, {
    providerId: "vertex-provider",
    mapping: mapOptions(),
    resolveMapping: (serviceTierOverride) => mapOptions(serviceTierOverride),
  });

  await runWithModelInvocationContext({ requestServiceTierOverride: "flex" }, () =>
    requestOptionsFetch("https://vertex.example.invalid/v1", {
      method: "POST",
      body: JSON.stringify({ model: "model-a" }),
    }),
  );

  assert.deepEqual(sentBody, { model: "model-a" });
  assert.equal(providerOptions.serviceTier, "flex");
});

test("Anthropic Messages does not receive an unsupported task economy tier", async () => {
  const providerOptions: ProviderRequestOptions = { serviceTier: "priority" };
  const mapping = mapProviderRequestOptions({
    apiType: "anthropic-messages",
    options: providerOptions,
  });
  const economyMapping = mapProviderRequestOptions({
    apiType: "anthropic-messages",
    options: { ...providerOptions, serviceTier: "flex" },
  });
  let sentBody: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (_request, init) => {
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestOptionsFetch = createProviderRequestOptionsFetch(transport, {
    providerId: "anthropic-provider",
    mapping,
    resolveMapping: (serviceTierOverride) =>
      mapProviderRequestOptions({
        apiType: "anthropic-messages",
        options: { ...providerOptions, serviceTier: serviceTierOverride },
      }),
  });

  assert.equal(economyMapping.fields.length, 0);
  await runWithModelInvocationContext({ requestServiceTierOverride: "flex" }, () =>
    requestOptionsFetch("https://api.anthropic.example.invalid/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "model-a" }),
    }),
  );

  assert.deepEqual(sentBody, { model: "model-a" });
  assert.equal(providerOptions.serviceTier, "priority");
});
