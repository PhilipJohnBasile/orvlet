// Run with: pnpm exec tsx --test tests/provider-request-options.test.ts
// specs/cloud-provider-credentials.md, "Request options" and "Configuration": the option mapping
// per API format, bodies recorded by a fake server for each format through the real model adapter,
// options never sent where unsupported, and validation of the new provider fields.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  applyProviderRequestOptionFields,
  bedrockRegionFromBaseUrl,
  bedrockRuntimeBaseUrl,
  createRegistryProviderConfig,
  mapProviderRequestOptions,
  offersUltrafastSpeed,
  ProviderApiConfig,
  ULTRAFAST_LOCAL_NOTE,
  ProviderConfig,
  serializeRegistryProviderConfig,
  vertexBaseUrl,
  vertexProjectAndRegion,
  type ProviderApiType,
  type ProviderRequestOptions,
} from "../packages/provider/src/index.ts";
import { providerConfigDataSchema } from "../packages/provider/src/config/provider-data-schema.ts";

const ALL: ProviderRequestOptions = { serviceTier: "priority", verbosity: "low", reasoningSummary: "detailed" };

test("the mapping table: fields per API format and a note for every unsupported choice", () => {
  const map = (apiType: ProviderApiType, source?: "aws" | "google-adc" | "command", options: ProviderRequestOptions = ALL) =>
    mapProviderRequestOptions({ apiType, ...(source ? { credentialSourceType: source } : {}), options });
  assert.deepEqual(map("openai-responses").fields, [
    { option: "serviceTier", path: ["service_tier"], value: "priority" },
    { option: "verbosity", path: ["text", "verbosity"], value: "low" },
    { option: "verbosity", path: ["text", "format", "type"], value: "text" },
    { option: "reasoningSummary", path: ["reasoning", "summary"], value: "detailed", onlyWhenPresent: ["reasoning"] },
  ]);
  assert.deepEqual(map("openai-responses").ignored, []);
  const chat = map("openai-chat-completions");
  assert.deepEqual(chat.fields.map((field) => [field.path.join("."), field.value]), [["service_tier", "priority"], ["verbosity", "low"]]);
  assert.deepEqual(chat.ignored, [
    { option: "reasoningSummary", message: "Not sent: the Chat Completions API has no reasoning summary setting." },
  ]);
  // A helper key changes nothing about the endpoint.
  assert.deepEqual(map("openai-chat-completions", "command").fields, chat.fields);
  const vertexChat = map("openai-chat-completions", "google-adc");
  assert.equal(vertexChat.fields.length, 0);
  assert.equal(vertexChat.ignored.length, 3);
  assert.equal(vertexChat.ignored[0]!.message, "Not sent: Chat Completions on Vertex AI has no speed setting.");
  const anthropic = map("anthropic-messages");
  assert.deepEqual(anthropic.fields, [{ option: "serviceTier", path: ["service_tier"], value: "auto" }]);
  assert.deepEqual(anthropic.ignored.map((item) => item.option), ["verbosity", "reasoningSummary"]);
  assert.deepEqual(map("anthropic-messages", undefined, { serviceTier: "default" }).fields[0]!.value, "standard_only");
  assert.equal(
    map("anthropic-messages", undefined, { serviceTier: "flex" }).ignored[0]!.message,
    "Not sent: the Anthropic Messages API has no Economy speed.",
  );
  assert.equal(map("anthropic-messages", "aws").fields.length, 0);
  assert.equal(map("anthropic-messages", "aws").ignored[0]!.message, "Not sent: Anthropic Messages on Bedrock has no speed setting.");
  assert.equal(map("anthropic-messages", "google-adc").fields.length, 0);
  assert.deepEqual(map("bedrock-converse").fields, [{ option: "serviceTier", path: ["serviceTier", "type"], value: "priority" }]);
  assert.deepEqual(map("bedrock-converse").ignored.map((item) => item.option), ["verbosity", "reasoningSummary"]);
  // Nothing chosen: nothing sent and nothing noted.
  assert.deepEqual(mapProviderRequestOptions({ apiType: "openai-responses", options: undefined }), { fields: [], ignored: [] });
});

test("Ultrafast: sent only to a cloud Responses endpoint, noted as not sent everywhere else", () => {
  const CLOUD = "https://api.example.invalid/v1";
  const ultrafast = (apiType: ProviderApiType, source?: "aws" | "google-adc", baseUrl: string | null = CLOUD) =>
    mapProviderRequestOptions({ apiType, ...(source ? { credentialSourceType: source } : {}), options: { serviceTier: "ultrafast" }, baseUrl });
  assert.deepEqual(ultrafast("openai-responses"), {
    fields: [{ option: "serviceTier", path: ["service_tier"], value: "ultrafast" }],
    ignored: [],
  });
  assert.equal(offersUltrafastSpeed({ apiType: "openai-responses", baseUrl: CLOUD }), true);
  for (const [apiType, source, api] of [
    ["openai-chat-completions", undefined, "the Chat Completions API"],
    ["anthropic-messages", undefined, "the Anthropic Messages API"],
    ["anthropic-messages", "aws", "Anthropic Messages on Bedrock"],
    ["anthropic-messages", "google-adc", "Anthropic Messages on Vertex AI"],
    ["bedrock-converse", undefined, "Bedrock Converse"],
  ] as const) {
    const mapped = ultrafast(apiType, source);
    assert.deepEqual(mapped.fields, [], `${apiType} ${source ?? ""} sends no tier`);
    assert.deepEqual(mapped.ignored, [{ option: "serviceTier", message: `Not sent: ${api} has no Ultrafast speed.` }]);
    assert.equal(offersUltrafastSpeed({ apiType, ...(source ? { credentialSourceType: source } : {}), baseUrl: CLOUD }), false);
  }
  assert.equal(ultrafast("openai-chat-completions", "google-adc").ignored[0]!.message, "Not sent: Chat Completions on Vertex AI has no speed setting.");
  // Local servers and the Orvlet Engine (stored at its loopback placeholder) never get it.
  for (const local of ["http://127.0.0.1:0/v1", "http://localhost:11434/v1", "http://192.168.1.20:8080/v1", "http://10.0.0.5/v1", "http://studio.local:1234/v1", "http://[::1]:8000/v1"]) {
    const mapped = mapProviderRequestOptions({ apiType: "openai-responses", options: { serviceTier: "ultrafast", verbosity: "low" }, baseUrl: local });
    assert.deepEqual(
      mapped.fields,
      [
        { option: "verbosity", path: ["text", "verbosity"], value: "low" },
        { option: "verbosity", path: ["text", "format", "type"], value: "text" },
      ],
      local,
    );
    assert.deepEqual(mapped.ignored, [{ option: "serviceTier", message: ULTRAFAST_LOCAL_NOTE }], local);
    assert.equal(offersUltrafastSpeed({ apiType: "openai-responses", baseUrl: local }), false, local);
  }
  // Other tiers reach a local endpoint only when the model declares them (a forwarding proxy;
  // specs/model-capability-lifecycle.md "Speeds on this Mac").
  assert.deepEqual(
    mapProviderRequestOptions({ apiType: "openai-responses", options: { serviceTier: "priority" }, baseUrl: "http://127.0.0.1:0/v1" }).fields,
    [],
  );
  assert.deepEqual(
    mapProviderRequestOptions({
      apiType: "openai-responses",
      options: { serviceTier: "priority" },
      baseUrl: "http://127.0.0.1:0/v1",
      modelControls: { serviceTiers: ["priority"] },
    }).fields,
    [{ option: "serviceTier", path: ["service_tier"], value: "priority" }],
  );
  const parse = (value: unknown) => providerConfigDataSchema.safeParse(value).success;
  assert.equal(parse({ api: { requestOptions: { serviceTier: "ultrafast" } } }), true);
});

test("recorded bodies: a local Responses or Chat Completions server never receives Ultrafast", { timeout: 20_000 }, async () => {
  // The fake servers listen on 127.0.0.1, like a local model server or the Orvlet Engine.
  const responses = await recordBodies("openai-responses", { serviceTier: "ultrafast", verbosity: "low" });
  assert.equal("service_tier" in responses.body, false);
  assert.equal((responses.body.text as { verbosity?: string }).verbosity, "low");
  assert.ok(responses.lines.some((line) => line.includes("model.request_options.ignored") && line.includes('"serviceTier"')));
  const chat = await recordBodies("openai-chat-completions", { serviceTier: "ultrafast" });
  assert.equal("service_tier" in chat.body, false);
  // The runtime logs each provider's ignored options once; this provider id had logged only
  // reasoningSummary before, so serviceTier is a new entry.
  assert.ok(chat.lines.some((line) => line.includes("model.request_options.ignored") && line.includes('"serviceTier"')));
});

test("fields are written only where absent, and the reasoning summary only next to a reasoning level", () => {
  const { fields } = mapProviderRequestOptions({ apiType: "openai-responses", options: ALL });
  const plain = { model: "m", input: [] };
  assert.deepEqual(applyProviderRequestOptionFields(plain, fields), {
    model: "m",
    input: [],
    service_tier: "priority",
    // The documented default format goes with the answer length (LM Studio refuses `text` without it).
    text: { verbosity: "low", format: { type: "text" } },
  });
  // A structured-output format the request already sets is kept.
  const structured = { model: "m", text: { format: { type: "json_schema", name: "x", schema: {} } } };
  assert.deepEqual(applyProviderRequestOptionFields(structured, fields).text, {
    format: { type: "json_schema", name: "x", schema: {} },
    verbosity: "low",
  });
  const reasoning = { model: "m", reasoning: { effort: "high" }, text: { format: { type: "text" } }, service_tier: "flex" };
  assert.deepEqual(applyProviderRequestOptionFields(reasoning, fields), {
    model: "m",
    reasoning: { effort: "high", summary: "detailed" },
    text: { format: { type: "text" }, verbosity: "low" },
    // A value the model's own rules set is kept.
    service_tier: "flex",
  });
  const unchanged = { service_tier: "x", text: { verbosity: "high" } };
  assert.equal(applyProviderRequestOptionFields(unchanged, fields.slice(0, 2)), unchanged, "same object when nothing changed");
});

async function recordBodies(apiType: ProviderApiType, requestOptions: ProviderRequestOptions | undefined, reasoning = false) {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    // The body is what this test checks; the request itself is refused.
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
          type: apiType,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          ...(requestOptions ? { requestOptions } : {}),
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const { lines, logger } = (() => {
      const recorded: string[] = [];
      const record = (message: string, context?: unknown) => recorded.push(`${message} ${JSON.stringify(context ?? {})}`);
      return { lines: recorded, logger: { debug: record, info: record, warn: record, error: record, child: () => undefined } as never };
    })();
    const adapter = new AiSdkModelAdapter({ env: {}, logger, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
    const model = adapter.createModel({
      providerId: `options-${apiType}`,
      modelId: "fixture-model",
      providerConfig: created.config,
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
          // The loopback server stands in for a cloud endpoint that offers these speeds.
          requestControls: { serviceTiers: ["priority", "default", "flex"] },
        },
        optionSpecs: {
          maxOutputTokens: { max: 128, map: "{}" },
          reasoningLevel: reasoning
            ? { values: ["high"], map: '{ "reasoning": { "effort": reasoningLevel } }' }
            : { values: ["default"], map: "{}" },
        },
      } as never,
      options: { maxOutputTokens: 64, reasoningLevel: reasoning ? "high" : "default" },
    });
    await runWithModelInvocationContext({} as never, async () => {
      try {
        for await (const _event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
          // drain
        }
      } catch {
        // The fake server refuses every request.
      }
    });
    return { body: bodies[0]!, lines };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("recorded bodies: Responses gets service_tier, text.verbosity and reasoning.summary", { timeout: 20_000 }, async () => {
  const withReasoning = await recordBodies("openai-responses", ALL, true);
  assert.equal(withReasoning.body.service_tier, "priority");
  assert.equal((withReasoning.body.text as { verbosity?: string }).verbosity, "low");
  assert.deepEqual(withReasoning.body.reasoning, { effort: "high", summary: "detailed" });
  const withoutReasoning = await recordBodies("openai-responses", ALL, false);
  assert.equal("reasoning" in withoutReasoning.body, false, "no reasoning field for a model without reasoning");
  assert.equal(withoutReasoning.body.service_tier, "priority");
});

test("recorded bodies: Chat Completions and Anthropic Messages send only what they accept", { timeout: 20_000 }, async () => {
  const chat = await recordBodies("openai-chat-completions", ALL);
  assert.equal(chat.body.service_tier, "priority");
  assert.equal(chat.body.verbosity, "low");
  assert.equal(JSON.stringify(chat.body).includes("summary"), false);
  assert.ok(chat.lines.some((line) => line.includes("model.request_options.ignored") && line.includes("reasoningSummary")));
  const anthropic = await recordBodies("anthropic-messages", { serviceTier: "default", verbosity: "high" });
  assert.equal(anthropic.body.service_tier, "standard_only");
  assert.equal(JSON.stringify(anthropic.body).includes("verbosity"), false);
  const none = await recordBodies("openai-chat-completions", undefined);
  for (const field of ["service_tier", "verbosity", "reasoning", "text"]) assert.equal(field in none.body, false, field);
});

test("new provider fields validate: sources, formats, pools, request options and the registry projection", () => {
  const complete = (access: ConstructorParameters<typeof ApiKeyAccessConfig>[0], type: ProviderApiType, baseUrl = "https://cloud.example.invalid") =>
    createRegistryProviderConfig(
      new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig(access), api: new ProviderApiConfig({ type, baseUrl }) }),
    );
  // A source replaces the saved key for a cloud endpoint.
  assert.equal(complete({ credentialSource: { type: "command", command: ["/usr/bin/helper"] } }, "openai-chat-completions").ok, true);
  assert.equal(complete({ credentialSource: { type: "aws", region: "us-east-1", keys: "profile" } }, "bedrock-converse").ok, true);
  assert.equal(complete({ credentialSource: { type: "google-adc" } }, "anthropic-messages").ok, true);
  // Without a source or key a cloud endpoint is incomplete, as before.
  assert.equal(complete({}, "bedrock-converse").ok, false);
  // Stored AWS keys need saved keys.
  assert.equal(complete({ credentialSource: { type: "aws", region: "us-east-1", keys: "stored" } }, "bedrock-converse").ok, false);
  assert.equal(
    complete(
      { credentialSource: { type: "aws", region: "us-east-1", keys: "stored" }, credentialRef: "provider:77777777-7777-4777-8777-777777777777", hasApiKey: true },
      "bedrock-converse",
    ).ok,
    true,
  );
  // Sources only with the formats they serve, and never with a pool.
  const awsOnResponses = complete({ credentialSource: { type: "aws", region: "us-east-1", keys: "profile" } }, "openai-responses");
  assert.equal(awsOnResponses.ok, false);
  assert.match(JSON.stringify(awsOnResponses), /AWS credentials work only with the Bedrock Converse or Anthropic Messages API format/u);
  assert.equal(complete({ credentialSource: { type: "google-adc" } }, "bedrock-converse").ok, false);
  const pooled = complete(
    {
      credentialSource: { type: "command", command: ["/usr/bin/helper"] },
      credentialRef: "provider:77777777-7777-4777-8777-777777777777",
      hasApiKey: true,
      keyPool: { strategy: "round-robin", keys: [{ id: "k-000000000001" }] },
    },
    "openai-chat-completions",
  );
  assert.equal(pooled.ok, false);
  assert.match(JSON.stringify(pooled), /credential pool cannot be combined with a credential source/u);
  // Field validation.
  const parse = (value: unknown) => providerConfigDataSchema.safeParse(value).success;
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "aws", region: "US-EAST-1", keys: "profile" } } }), false);
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "aws", region: "us-east-1", keys: "profile", profile: "bad name" } } }), false);
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "command", command: [] } } }), false);
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "command", command: ["/bin/x"], timeoutMs: 500 } } }), false);
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "command", command: ["/bin/x"], shell: true } } }), false, "no shell option exists");
  assert.equal(parse({ access: { type: "api-key", credentialSource: { type: "google-adc", credentialsFile: "relative.json" } } }), false);
  assert.equal(parse({ access: { type: "api-key", credentialSource: null } }), true, "null removes the source");
  assert.equal(parse({ api: { requestOptions: { serviceTier: "turbo" } } }), false);
  assert.equal(parse({ api: { requestOptions: { serviceTier: "flex", verbosity: "medium", reasoningSummary: "auto" } } }), true);
  assert.equal(parse({ api: { type: "bedrock-converse" } }), true);
  // Files without the new fields parse unchanged.
  assert.equal(parse({ access: { type: "api-key", hasApiKey: true }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1/v1" } }), true);
  // The registry projection carries the source and options (never secrets).
  const projected = complete(
    { credentialSource: { type: "command", command: ["/usr/bin/helper", "--profile", "work"], ttlSeconds: 60 } },
    "openai-chat-completions",
  );
  assert.ok(projected.ok);
  const serialized = serializeRegistryProviderConfig(projected.config);
  assert.deepEqual(serialized.access.credentialSource, { type: "command", command: ["/usr/bin/helper", "--profile", "work"], ttlSeconds: 60 });
});

test("endpoint helpers compose and read Bedrock and Vertex AI base URLs without suggesting any", () => {
  assert.equal(bedrockRuntimeBaseUrl("eu-central-1"), "https://bedrock-runtime.eu-central-1.amazonaws.com");
  assert.equal(bedrockRuntimeBaseUrl("not a region"), undefined);
  assert.equal(bedrockRegionFromBaseUrl("https://bedrock-runtime.ap-south-1.amazonaws.com"), "ap-south-1");
  assert.equal(bedrockRegionFromBaseUrl("https://vpce-123.bedrock-runtime.example.invalid"), undefined);
  assert.equal(
    vertexBaseUrl("my-project-1", "us-east5", "anthropic-messages"),
    "https://us-east5-aiplatform.googleapis.com/v1/projects/my-project-1/locations/us-east5",
  );
  assert.equal(
    vertexBaseUrl("my-project-1", "global", "openai-chat-completions"),
    "https://aiplatform.googleapis.com/v1/projects/my-project-1/locations/global/endpoints/openapi",
  );
  assert.equal(vertexBaseUrl("x", "us-east5", "anthropic-messages"), undefined);
  assert.deepEqual(
    vertexProjectAndRegion("https://europe-west1-aiplatform.googleapis.com/v1/projects/p-12345/locations/europe-west1/endpoints/openapi"),
    { project: "p-12345", region: "europe-west1" },
  );
});
