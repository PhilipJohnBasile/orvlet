// Run with: pnpm exec tsx --test tests/cloud-provider-requests.test.ts
// specs/cloud-provider-credentials.md: the real model adapter and the real Host resolver against
// fake Bedrock and Vertex AI servers on 127.0.0.1. The fake Bedrock server verifies each request's
// SigV4 signature itself. Credentials come from fixture files in an isolated HOME; nothing contacts
// AWS or Google.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { signAwsRequest } from "../apps/orvlet-cli/packages/adapters/src/model/aws-sigv4.ts";
import { encodeAwsEventStreamMessage } from "../apps/orvlet-cli/packages/adapters/src/model/aws-eventstream.ts";
import {
  fromConverseResponse,
  toConverseRequest,
} from "../apps/orvlet-cli/packages/adapters/src/model/bedrock-converse-fetch.ts";
import {
  clearLastModelRequests,
  getLastModelRequest,
} from "../apps/orvlet-cli/packages/adapters/src/model/last-model-request.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
  type ProviderCredentialSource,
} from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { createProviderCredentialSourceResolver } from "../packages/services/src/model-provider/credentialSources/credentialSourceResolver.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletProviderRuntimeHeadersResponseSchema,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";

const NODE = process.execPath;
const PROVIDER = "cloud-provider";
const MODEL = "fixture.model-v1:0";
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function isolatedHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-cloud-requests-"));
  roots.push(root);
  return root;
}

interface Captured {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
  /** For a signed request: whether the fake server's own SigV4 check passed, and with which key. */
  signature?: { valid: boolean; accessKeyId: string };
}

/** The fake Bedrock server's own SigV4 check against the keys it knows. */
function verifySignature(
  origin: string,
  method: string,
  url: string,
  headers: IncomingHttpHeaders,
  body: string,
  secrets: Record<string, string>,
): Captured["signature"] {
  const authorization = String(headers.authorization ?? "");
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/u.exec(authorization);
  if (!match) return undefined;
  const [, accessKeyId, , region, service, signedHeaders, signature] = match;
  const amzDate = String(headers["x-amz-date"] ?? "");
  const date = new Date(
    `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
  );
  const signed: Record<string, string> = {};
  for (const name of signedHeaders!.split(";")) if (name !== "host") signed[name] = String(headers[name] ?? "");
  const secret = secrets[accessKeyId!];
  if (!secret) return { valid: false, accessKeyId: accessKeyId! };
  const expected = signAwsRequest({
    method,
    url: new URL(url, origin),
    headers: signed,
    body,
    region: region!,
    service: service!,
    credentials: {
      accessKeyId: accessKeyId!,
      secretAccessKey: secret,
      ...(headers["x-amz-security-token"] ? { sessionToken: String(headers["x-amz-security-token"]) } : {}),
    },
    date,
  });
  return {
    valid: expected.signature === signature && region === "us-east-1" && service === "bedrock",
    accessKeyId: accessKeyId!,
  };
}

async function withServer(
  respond: (captured: Captured, response: ServerResponse) => void,
  run: (origin: string, captured: Captured[]) => Promise<void>,
  secrets: Record<string, string> = {},
): Promise<void> {
  const captured: Captured[] = [];
  let origin = "";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const entry: Captured = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
    const signature = verifySignature(origin, entry.method, entry.url, request.headers, body, secrets);
    if (signature) entry.signature = signature;
    captured.push(entry);
    respond(entry, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  try {
    await run(origin, captured);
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
    logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"), child: () => undefined } as never,
  };
}

/** The real Host resolver with credential sources in an isolated HOME, as the agent's port calls it. */
function hostFor(
  provider: { config: unknown },
  home: string,
  storedPayload?: Record<string, unknown>,
) {
  const requests: OrvletProviderRuntimeHeadersRequestParams[] = [];
  // The registry returns the same objects until settings change, which the Host checks.
  const model = { config: { enabled: true } };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => (id === PROVIDER ? provider : undefined),
      getModel: (providerId: string, id: string) => (providerId === PROVIDER && id === MODEL ? model : undefined),
    } as never,
    credentialStore: { load: async () => (storedPayload ? JSON.stringify({ schemaVersion: 1, providerId: PROVIDER, ...storedPayload }) : null) },
    credentialSources: createProviderCredentialSourceResolver({ env: { PATH: process.env.PATH ?? "" }, homeDir: home }),
  });
  const refreshRuntimeHeadersBeforeAttempt = async (input: {
    credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"];
    credentialRefresh?: boolean;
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
      ...(input.credentialRefresh ? { credentialRefresh: true as const } : {}),
    };
    requests.push(request);
    // Both sides validate the protocol like the Host service and the agent's port do.
    assert.equal(orvletProviderRuntimeHeadersRequestParamsSchema.safeParse(request).success, true);
    const response = await resolve(request);
    assert.equal(orvletProviderRuntimeHeadersResponseSchema.safeParse(response).success, true);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
    return response;
  };
  return { requests, refreshRuntimeHeadersBeforeAttempt };
}

function providerFor(apiType: ProviderApiType, baseUrl: string, source?: ProviderCredentialSource, extra: { credentialRef?: string; hasApiKey?: boolean } = {}) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ ...(source ? { credentialSource: source } : {}), ...extra }),
      api: new ProviderApiConfig({ type: apiType, baseUrl }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return created.config;
}

function createModel(providerConfig: ReturnType<typeof providerFor>, logger: never, supportsToolCall = true) {
  const adapter = new AiSdkModelAdapter({ env: {}, logger, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: PROVIDER,
    modelId: MODEL,
    providerConfig,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

const READ_TOOL = {
  name: "Read",
  description: "Reads a file.",
  inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
};

async function collect(
  model: ReturnType<typeof createModel>,
  context: Record<string, unknown>,
  request: Record<string, unknown> = {},
) {
  const events: Array<{ type: string; text?: string; toolCall?: { id: string; name: string; input: unknown }; error?: unknown; usage?: unknown; finishReason?: string }> = [];
  let failure: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: "cloud-session" }, ...context } as never, async () => {
    try {
      for await (const event of model.streamText({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Read /a" },
        ],
        ...request,
      } as never)) {
        events.push(event as (typeof events)[number]);
      }
    } catch (error) {
      failure = error;
    }
  });
  const text = events.filter((event) => event.type === "text_delta").map((event) => event.text).join("");
  const reasoning = events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("");
  const toolCalls = events.filter((event) => event.type === "tool_call").map((event) => event.toolCall!);
  return { events, text, reasoning, toolCalls, failure };
}

function eventStream(response: ServerResponse, messages: Array<[string, unknown]>, messageType = "event"): void {
  response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  for (const [eventType, payload] of messages) {
    const headers: Record<string, string> =
      messageType === "exception"
        ? { ":message-type": "exception", ":exception-type": eventType, ":content-type": "application/json" }
        : { ":message-type": "event", ":event-type": eventType, ":content-type": "application/json" };
    response.write(Buffer.from(encodeAwsEventStreamMessage(headers, JSON.stringify(payload))));
  }
  response.end();
}

async function awsProfileHome(credentials: string): Promise<string> {
  const home = await isolatedHome();
  await mkdir(join(home, ".aws"), { recursive: true });
  await writeFile(join(home, ".aws", "credentials"), credentials);
  return home;
}

test("Bedrock Converse streams text, reasoning and a tool call, signed with SigV4 from an AWS profile", { timeout: 20_000 }, async () => {
  const home = await awsProfileHome("[bedrock]\naws_access_key_id = AKIDPROFILE\naws_secret_access_key = synthetic-profile-secret\naws_session_token = synthetic-profile-token\n");
  await withServer(
    (_captured, response) =>
      eventStream(response, [
        ["messageStart", { role: "assistant", p: "abc" }],
        ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Thinking." } } }],
        ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Let me " } }],
        ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "read it." } }],
        ["contentBlockStop", { contentBlockIndex: 1 }],
        ["contentBlockStart", { contentBlockIndex: 2, start: { toolUse: { toolUseId: "tooluse_1", name: "Read" } } }],
        ["contentBlockDelta", { contentBlockIndex: 2, delta: { toolUse: { input: '{"file_' } } }],
        ["contentBlockDelta", { contentBlockIndex: 2, delta: { toolUse: { input: 'path":"/a"}' } } }],
        ["contentBlockStop", { contentBlockIndex: 2 }],
        ["messageStop", { stopReason: "tool_use" }],
        ["metadata", { usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadInputTokens: 3 }, metrics: { latencyMs: 5 } }],
      ]),
    async (origin, captured) => {
      const { lines, logger } = recordingLogger();
      const provider = providerFor("bedrock-converse", origin, { type: "aws", region: "us-east-1", keys: "profile", profile: "bedrock" });
      const host = hostFor({ config: provider }, home);
      clearLastModelRequests();
      const result = await collect(createModel(provider, logger), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt }, { tools: [READ_TOOL] });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "Let me read it.");
      assert.equal(result.reasoning, "Thinking.");
      assert.deepEqual(result.toolCalls.map((call) => ({ id: call.id, name: call.name, input: call.input })), [
        { id: "tooluse_1", name: "Read", input: { file_path: "/a" } },
      ]);
      const finish = result.events.find((event) => event.type === "finish");
      assert.equal(finish?.finishReason, "tool-calls");
      assert.equal(captured.length, 1);
      const request = captured[0]!;
      assert.equal(request.url, `/model/${encodeURIComponent(MODEL)}/converse-stream`);
      assert.deepEqual(request.signature, { valid: true, accessKeyId: "AKIDPROFILE" }, "the fake server verified the SigV4 signature");
      assert.equal(request.headers["x-amz-security-token"], "synthetic-profile-token");
      assert.equal(request.headers["x-api-key"], undefined);
      const body = JSON.parse(request.body) as Record<string, unknown>;
      assert.deepEqual(body.system, [{ text: "Be brief." }]);
      assert.deepEqual(body.messages, [{ role: "user", content: [{ text: "Read /a" }] }]);
      const toolConfig = body.toolConfig as { tools: Array<{ toolSpec: { name: string; inputSchema: { json: { properties: unknown } } } }> };
      assert.equal(toolConfig.tools[0]!.toolSpec.name, "Read");
      assert.ok(toolConfig.tools[0]!.toolSpec.inputSchema.json.properties);
      assert.equal("model" in body || "stream" in body || "max_tokens" in body, false, "no Chat Completions field is sent");
      // The Host was asked with a binding naming the AWS source.
      assert.equal(host.requests[0]!.credentialBinding?.credentialSource, "aws");
      // No secret in logs or in the request inspector's capture.
      const capturedRecord = JSON.stringify(getLastModelRequest("cloud-session"));
      for (const secret of ["synthetic-profile-secret", "synthetic-profile-token"]) {
        assert.equal(capturedRecord.includes(secret), false);
        for (const line of lines) assert.equal(line.includes(secret), false, line);
      }
    },
    { AKIDPROFILE: "synthetic-profile-secret" },
  );
});

test("a Converse tool-result round trip merges turns and maps tool results and images", () => {
  const { model, stream, request } = toConverseRequest({
    model: MODEL,
    stream: false,
    messages: [
      { role: "system", content: "S" },
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      {
        role: "assistant",
        content: "",
        reasoning_content: "not replayed",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "Read", arguments: '{"file_path":"/a"}' } },
          { id: "t2", type: "function", function: { name: "Read", arguments: "not json" } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "A" },
      { role: "tool", tool_call_id: "t2", content: [{ type: "text", text: "B" }] },
      { role: "user", content: "Thanks" },
    ],
    tools: [{ type: "function", function: { name: "Read", description: "Reads.", parameters: { type: "object" } } }],
    tool_choice: "required",
    temperature: 0.2,
    top_p: 0.9,
    stop: "END",
    max_tokens: 50,
    service_tier: "not a converse field",
    serviceTier: { type: "priority" },
    additionalModelRequestFields: { top_k: 5 },
  });
  assert.equal(model, MODEL);
  assert.equal(stream, false);
  assert.deepEqual(request, {
    system: [{ text: "S" }],
    messages: [
      { role: "user", content: [{ text: "Look" }, { image: { format: "png", source: { bytes: "AAAA" } } }] },
      {
        role: "assistant",
        content: [
          { toolUse: { toolUseId: "t1", name: "Read", input: { file_path: "/a" } } },
          { toolUse: { toolUseId: "t2", name: "Read", input: {} } },
        ],
      },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "t1", content: [{ text: "A" }] } },
          { toolResult: { toolUseId: "t2", content: [{ text: "B" }] } },
          { text: "Thanks" },
        ],
      },
    ],
    inferenceConfig: { maxTokens: 50, temperature: 0.2, topP: 0.9, stopSequences: ["END"] },
    toolConfig: {
      tools: [{ toolSpec: { name: "Read", description: "Reads.", inputSchema: { json: { type: "object" } } } }],
      toolChoice: { any: {} },
    },
    serviceTier: { type: "priority" },
    additionalModelRequestFields: { top_k: 5 },
  });
  assert.throws(
    () => toConverseRequest({ model: MODEL, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/a.png" } }] }] }),
    /accepts only images sent inline/u,
  );
  const response = fromConverseResponse(
    {
      output: { message: { role: "assistant", content: [{ text: "Hi" }, { toolUse: { toolUseId: "t", name: "Read", input: { a: 1 } } }] } },
      stopReason: "max_tokens",
      usage: { inputTokens: 2, outputTokens: 3 },
    },
    MODEL,
  ) as { choices: Array<{ message: { content: string; tool_calls: unknown[] }; finish_reason: string }>; usage: unknown };
  assert.equal(response.choices[0]!.message.content, "Hi");
  assert.equal(response.choices[0]!.finish_reason, "length");
  assert.deepEqual(response.choices[0]!.message.tool_calls, [{ id: "t", type: "function", function: { name: "Read", arguments: '{"a":1}' } }]);
  assert.deepEqual(response.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
});

test("Bedrock throttling and in-stream exceptions surface as provider errors with the AWS message", { timeout: 20_000 }, async () => {
  const home = await awsProfileHome("[default]\naws_access_key_id = AKIDTHROTTLE\naws_secret_access_key = synthetic-throttle-secret\n");
  let mode: "throttle" | "stream-exception" = "throttle";
  await withServer(
    (_captured, response) => {
      if (mode === "throttle") {
        response.writeHead(429, { "content-type": "application/json", "x-amzn-ErrorType": "ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/" });
        response.end(JSON.stringify({ message: "Too many requests, please wait before trying again." }));
        return;
      }
      eventStream(response, [["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Partial" } }]]);
    },
    async (origin) => {
      const { logger } = recordingLogger();
      const provider = providerFor("bedrock-converse", origin, { type: "aws", region: "us-east-1", keys: "profile" });
      const host = hostFor({ config: provider }, home);
      const throttled = await collect(createModel(provider, logger), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      const failure = throttled.failure ?? throttled.events.find((event) => event.type === "error")?.error;
      assert.ok(failure, "a throttled request fails");
      assert.match(String((failure as Error).message ?? failure), /Too many requests, please wait/u);
      const serialized = JSON.stringify(failure, Object.getOwnPropertyNames(failure as object));
      assert.match(serialized, /rate_limit|RateLimited|rate_limited|429/iu, "classified as a rate limit");
      mode = "stream-exception";
    },
    { AKIDTHROTTLE: "synthetic-throttle-secret" },
  );
  // An exception frame inside the stream becomes an error the SDK reports.
  await withServer(
    (_captured, response) => {
      response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      response.write(Buffer.from(encodeAwsEventStreamMessage({ ":message-type": "event", ":event-type": "contentBlockDelta" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "Partial" } }))));
      response.write(Buffer.from(encodeAwsEventStreamMessage({ ":message-type": "exception", ":exception-type": "serviceUnavailableException" }, JSON.stringify({ message: "Synthetic service unavailable." }))));
      response.end();
    },
    async (origin) => {
      const { logger } = recordingLogger();
      const provider = providerFor("bedrock-converse", origin, { type: "aws", region: "us-east-1", keys: "profile" });
      const host = hostFor({ config: provider }, home);
      const result = await collect(createModel(provider, logger), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      const failure = result.failure ?? result.events.find((event) => event.type === "error")?.error;
      assert.ok(failure, "the stream exception is reported");
      assert.match(String((failure as Error).message ?? failure), /Synthetic service unavailable/u);
    },
    { AKIDTHROTTLE: "synthetic-throttle-secret" },
  );
});

test("Anthropic Messages on Bedrock uses InvokeModel with the event stream turned back into Anthropic events", { timeout: 20_000 }, async () => {
  const home = await awsProfileHome("[default]\naws_access_key_id = AKIDINVOKE\naws_secret_access_key = synthetic-invoke-secret\n");
  const chunk = (event: Record<string, unknown>): [string, unknown] => ["chunk", { bytes: Buffer.from(JSON.stringify(event)).toString("base64"), p: "x" }];
  await withServer(
    (_captured, response) =>
      eventStream(response, [
        chunk({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }),
        chunk({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        chunk({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello from " } }),
        chunk({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "InvokeModel." } }),
        chunk({ type: "content_block_stop", index: 0 }),
        chunk({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }),
        chunk({ type: "message_stop" }),
      ]),
    async (origin, captured) => {
      const { logger } = recordingLogger();
      const provider = providerFor("anthropic-messages", origin, { type: "aws", region: "us-east-1", keys: "profile" });
      const host = hostFor({ config: provider }, home);
      const result = await collect(createModel(provider, logger, false), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "Hello from InvokeModel.");
      const request = captured[0]!;
      assert.equal(request.url, `/model/${encodeURIComponent(MODEL)}/invoke-with-response-stream`);
      assert.deepEqual(request.signature, { valid: true, accessKeyId: "AKIDINVOKE" });
      assert.equal(request.headers["x-api-key"], undefined);
      assert.equal(request.headers["anthropic-version"], undefined);
      const body = JSON.parse(request.body) as Record<string, unknown>;
      assert.equal(body.anthropic_version, "bedrock-2023-05-31");
      assert.equal("model" in body || "stream" in body, false);
      assert.ok(Array.isArray(body.messages));
    },
    { AKIDINVOKE: "synthetic-invoke-secret" },
  );
});

test("Anthropic Messages on Vertex AI uses streamRawPredict with a Google access token", { timeout: 20_000 }, async () => {
  const home = await isolatedHome();
  const tokens: string[] = [];
  await withServer(
    (captured, response) => {
      if (captured.url === "/token") {
        tokens.push(captured.body);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "synthetic-vertex-access-token", expires_in: 3600 }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, data: unknown) => response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } });
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello from Vertex." } });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
      send("message_stop", { type: "message_stop" });
      response.end();
    },
    async (origin, captured) => {
      const adc = join(home, "adc.json");
      await writeFile(adc, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "synthetic-client-secret", refresh_token: "synthetic-refresh", quota_project_id: "quota-proj", token_uri: `${origin}/token` }));
      const { lines, logger } = recordingLogger();
      const base = `${origin}/v1/projects/example-project/locations/us-east5`;
      const provider = providerFor("anthropic-messages", base, { type: "google-adc", credentialsFile: adc });
      const host = hostFor({ config: provider }, home);
      const result = await collect(createModel(provider, logger, false), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "Hello from Vertex.");
      const request = captured.find((entry) => entry.url !== "/token")!;
      assert.equal(request.url, `/v1/projects/example-project/locations/us-east5/publishers/anthropic/models/${encodeURIComponent(MODEL)}:streamRawPredict`);
      assert.equal(request.headers.authorization, "Bearer synthetic-vertex-access-token");
      assert.equal(request.headers["x-goog-user-project"], "quota-proj");
      assert.equal(request.headers["x-api-key"], undefined, "the access token is not sent as an Anthropic key header");
      const body = JSON.parse(request.body) as Record<string, unknown>;
      assert.equal(body.anthropic_version, "vertex-2023-10-16");
      assert.equal("model" in body, false);
      assert.equal(tokens.length, 1);
      for (const line of lines) assert.equal(line.includes("synthetic-vertex-access-token"), false, line);
    },
  );
});

test("a 401 runs the API key helper again and re-sends the identical request once", { timeout: 20_000 }, async () => {
  const home = await isolatedHome();
  const counter = join(home, "runs");
  const script = join(home, "helper.mjs");
  await writeFile(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "x");
process.stdout.write("synthetic-helper-key-" + readFileSync(${JSON.stringify(counter)}, "utf8").length);`,
  );
  await withServer(
    (captured, response) => {
      if (captured.headers.authorization !== "Bearer synthetic-helper-key-2") {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid key", type: "authentication_error" } }));
        return;
      }
      const base = { id: "c", model: MODEL, created: 1, object: "chat.completion.chunk" };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    },
    async (origin, captured) => {
      const { lines, logger } = recordingLogger();
      const provider = providerFor("openai-chat-completions", `${origin}/v1`, { type: "command", command: [NODE, script], ttlSeconds: 300 });
      const host = hostFor({ config: provider }, home);
      clearLastModelRequests();
      const result = await collect(createModel(provider, logger, false), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "ok");
      assert.deepEqual(captured.map((entry) => entry.headers.authorization), ["Bearer synthetic-helper-key-1", "Bearer synthetic-helper-key-2"]);
      assert.equal(captured[1]!.body, captured[0]!.body, "the identical request");
      assert.equal(captured[1]!.url, captured[0]!.url);
      assert.deepEqual(host.requests.map((request) => request.credentialRefresh === true), [false, true]);
      assert.ok(lines.some((line) => line.includes("model.credential.refreshed")));
      const inspector = JSON.stringify(getLastModelRequest("cloud-session"));
      for (const key of ["synthetic-helper-key-1", "synthetic-helper-key-2"]) {
        for (const line of lines) assert.equal(line.includes(key), false, line);
        assert.equal(inspector.includes(key), false, "the request inspector never shows the key");
      }
    },
  );
});

test("a helper that always prints a rejected key is refreshed only once; the 401 surfaces", { timeout: 20_000 }, async () => {
  const home = await isolatedHome();
  await withServer(
    (_captured, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Invalid key", type: "authentication_error" } }));
    },
    async (origin, captured) => {
      const { logger } = recordingLogger();
      const provider = providerFor("openai-chat-completions", `${origin}/v1`, { type: "command", command: [NODE, "-e", "process.stdout.write('synthetic-always-rejected')"] });
      const host = hostFor({ config: provider }, home);
      const result = await collect(createModel(provider, logger, false), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.ok(result.failure ?? result.events.some((event) => event.type === "error"));
      assert.equal(captured.length, 2, "one refresh, no loop");
    },
  );
});

test("an expired AWS session token is refreshed: credential_process runs again and the request is signed again", { timeout: 20_000 }, async () => {
  const home = await isolatedHome();
  const counter = join(home, "runs");
  const script = join(home, "creds.mjs");
  await writeFile(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "x");
const run = readFileSync(${JSON.stringify(counter)}, "utf8").length;
process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: run === 1 ? "AKIDEXPIRED" : "AKIDFRESH", SecretAccessKey: run === 1 ? "synthetic-expired-secret" : "synthetic-fresh-secret", SessionToken: "synthetic-session-" + run }));`,
  );
  await mkdir(join(home, ".aws"), { recursive: true });
  await writeFile(join(home, ".aws", "config"), `[default]\ncredential_process = "${NODE}" "${script}"\n`);
  await withServer(
    (captured, response) => {
      if (captured.signature?.accessKeyId === "AKIDEXPIRED") {
        response.writeHead(403, { "content-type": "application/json", "x-amzn-ErrorType": "ExpiredTokenException:http://internal.amazon.com/" });
        response.end(JSON.stringify({ message: "The security token included in the request is expired" }));
        return;
      }
      eventStream(response, [
        ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "fresh" } }],
        ["messageStop", { stopReason: "end_turn" }],
      ]);
    },
    async (origin, captured) => {
      const { lines, logger } = recordingLogger();
      const provider = providerFor("bedrock-converse", origin, { type: "aws", region: "us-east-1", keys: "profile" });
      const host = hostFor({ config: provider }, home);
      const result = await collect(createModel(provider, logger, false), { refreshRuntimeHeadersBeforeAttempt: host.refreshRuntimeHeadersBeforeAttempt });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "fresh");
      assert.deepEqual(captured.map((entry) => entry.signature), [
        { valid: true, accessKeyId: "AKIDEXPIRED" },
        { valid: true, accessKeyId: "AKIDFRESH" },
      ]);
      assert.equal(captured[1]!.headers["x-amz-security-token"], "synthetic-session-2");
      assert.equal(captured[1]!.body, captured[0]!.body);
      for (const secret of ["synthetic-expired-secret", "synthetic-fresh-secret", "synthetic-session-1", "synthetic-session-2"]) {
        for (const line of lines) assert.equal(line.includes(secret), false, line);
      }
    },
    { AKIDEXPIRED: "synthetic-expired-secret", AKIDFRESH: "synthetic-fresh-secret" },
  );
});

test("Bedrock Converse with a Bedrock API key sends it as a bearer token and signs nothing", { timeout: 20_000 }, async () => {
  const home = await isolatedHome();
  await withServer(
    (_captured, response) =>
      eventStream(response, [
        ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "keyed" } }],
        ["messageStop", { stopReason: "end_turn" }],
      ]),
    async (origin, captured) => {
      const { logger } = recordingLogger();
      const ref = "provider:66666666-6666-4666-8666-666666666666";
      const provider = providerFor("bedrock-converse", origin, undefined, { credentialRef: ref, hasApiKey: true });
      const model = { config: { enabled: true } };
      const registryProvider = { config: provider };
      const resolve = createProviderRequestAuthResolver({
        start: async () => {},
        registry: { getProvider: () => registryProvider, getModel: () => model } as never,
        credentialStore: { load: async () => JSON.stringify({ schemaVersion: 1, providerId: PROVIDER, apiKey: "synthetic-bedrock-api-key" }) },
      });
      const result = await collect(createModel(provider, logger, false), {
        refreshRuntimeHeadersBeforeAttempt: async (input: { credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"] }) =>
          resolve({
            requestId: "r",
            sessionId: "s",
            reason: "model-request",
            workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
            providerId: PROVIDER,
            modelSelection: { providerId: PROVIDER, modelId: MODEL },
            ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
          }),
      });
      assert.equal(result.failure, undefined, String(result.failure));
      assert.equal(result.text, "keyed");
      assert.equal(captured[0]!.headers.authorization, "Bearer synthetic-bedrock-api-key");
      assert.equal(captured[0]!.headers["x-amz-date"], undefined);
      void home;
    },
  );
});
