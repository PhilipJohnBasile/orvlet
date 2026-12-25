// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/fast-mode-request-options.test.ts
// specs/session-fast-mode.md: each physical request reads the current task override without
// mutating the shared provider configuration or leaking it into a later request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { createProviderRequestOptionsFetch } from "../src/model/provider-request-options-fetch.ts";
import {
  ApiKeyAccessConfig,
  mapProviderRequestOptions,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "@orvlet/provider";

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

test("a model-authored service tier keeps precedence and unrelated request fields are preserved", async () => {
  let sentBody: Record<string, unknown> | undefined;
  const providerOptions = { serviceTier: "default", verbosity: "low" } as const;
  const map = (serviceTierOverride?: "priority") =>
    mapProviderRequestOptions({
      apiType: "openai-responses",
      options: serviceTierOverride
        ? { ...providerOptions, serviceTier: serviceTierOverride }
        : providerOptions,
    });
  const fetchWithOptions = createProviderRequestOptionsFetch(
    async (_input, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(null, { status: 200 });
    },
    {
      providerId: "fast-mode-precedence-fixture",
      mapping: map(),
      resolveMapping: map,
    },
  );

  await runWithModelInvocationContext({ requestServiceTierOverride: "priority" }, () =>
    fetchWithOptions("https://fixture.invalid/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture-model",
        service_tier: "flex",
        text: { format: { type: "text" } },
        metadata: { retained: true },
      }),
    }),
  );

  assert.equal(sentBody?.service_tier, "flex");
  assert.deepEqual(sentBody?.text, { format: { type: "text" }, verbosity: "low" });
  assert.deepEqual(sentBody?.metadata, { retained: true });
});

test("fast mode scopes priority to requests that observe the enabled task context", { timeout: 20_000 }, async () => {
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
  try {
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          requestOptions: { serviceTier: "default", verbosity: "low" },
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    });
    const model = adapter.createModel({
      providerId: "fast-mode-fixture",
      modelId: "fixture-model",
      providerConfig: created.config,
      modelConfig: MODEL_CONFIG,
      options: { maxOutputTokens: 64, reasoningLevel: "default" },
    });

    const requestUnderContext = async (context: { requestServiceTierOverride?: "priority" }) => {
      await runWithModelInvocationContext(context, async () => {
        try {
          for await (const _event of model.streamText({
            messages: [{ role: "user", content: "hello" }],
          } as never)) {
            // Drain the fixture request; the server refuses it after recording the body.
          }
        } catch {
          // A refused fixture request is expected after its body is captured.
        }
      });
    };

    await requestUnderContext({});
    await requestUnderContext({ requestServiceTierOverride: "priority" });
    await requestUnderContext({});

    assert.deepEqual(
      bodies.map((body) => body.service_tier),
      ["default", "priority", "default"],
    );
    assert.ok(bodies.every((body) => body.verbosity === "low"));
    assert.equal(created.config.api.requestOptions?.serviceTier, "default");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
