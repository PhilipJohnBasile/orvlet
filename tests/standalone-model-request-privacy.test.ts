// Network policy regression (specs/standalone-desktop.md): model requests carry only the headers the
// protocol needs plus a product User-Agent and X-Title. No device, installation, locale, timezone or
// operating-system identifier is sent, and Anthropic requests carry no metadata.user_id.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { createModelRequestAttributionHeaders } from "../apps/orvlet-cli/packages/adapters/src/model/runner-attribution.ts";
import { createRuntimeAiSdkModelExecutionConfig } from "../apps/orvlet-cli/packages/bootstrap/src/model-config.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import {
  buildOrvletToolEnvPassthroughEnv,
  sanitizeOrvletRuntimeEnv,
} from "../packages/shared/src/runtimeEnv.ts";

const FORBIDDEN_HEADER = /device|mid\b|fingerprint|installation|subject|client-language|client-timezone|locale|timezone|os-version|os-category|^x-platform$|release-channel|x-orvlet-agent|x-orvlet-app-version/i;

function assertNoIdentifyingHeaders(headers: Record<string, unknown>, context: string): void {
  for (const name of Object.keys(headers)) {
    assert.doesNotMatch(name, FORBIDDEN_HEADER, `${context}: unexpected header ${name}`);
  }
}

interface CapturedRequest {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

type ApiType = "openai-chat-completions" | "openai-responses" | "anthropic-messages";

function sse(response: ServerResponse, events: Array<[string | undefined, unknown]>): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [event, data] of events) {
    response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  }
  response.end();
}

function respondAnthropic(body: Record<string, unknown>, response: ServerResponse): void {
  const message = {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: "fixture-model",
    content: [] as unknown[],
    stop_reason: null as string | null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (body.stream) {
    sse(response, [
      ["message_start", { type: "message_start", message }],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
      ],
      ["message_stop", { type: "message_stop" }],
    ]);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({ ...message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
  );
}

function respondChat(body: Record<string, unknown>, response: ServerResponse): void {
  const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1 };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage,
    }),
  );
}

function respondResponses(body: Record<string, unknown>, response: ServerResponse): void {
  const item = {
    type: "message",
    id: "msg_fixture",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }],
  };
  const completed = {
    id: "resp_fixture",
    object: "response",
    created_at: 1,
    model: "fixture-model",
    status: "completed",
    output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (body.stream) {
    sse(response, [
      [undefined, { type: "response.created", response: { ...completed, status: "in_progress", output: [] } }],
      [undefined, { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }],
      [
        undefined,
        { type: "response.output_text.delta", item_id: "msg_fixture", output_index: 0, content_index: 0, delta: "ok" },
      ],
      [undefined, { type: "response.output_item.done", output_index: 0, item }],
      [undefined, { type: "response.completed", response: completed }],
    ]);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(completed));
}

async function withProviderFixture(
  apiType: ApiType,
  run: (baseUrl: string, captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    captured.push({ headers: request.headers, body });
    if (apiType === "anthropic-messages") respondAnthropic(body, response);
    else if (apiType === "openai-responses") respondResponses(body, response);
    else respondChat(body, response);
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

test("CLI product headers are limited to User-Agent and X-Title", () => {
  const cli = createRuntimeAiSdkModelExecutionConfig({}, { appVersion: "9.9.9", sourceTitle: "cli" });
  assert.deepEqual(cli.defaultHeaders, { "User-Agent": "Orvlet/9.9.9", "X-Title": "Orvlet@cli" });

});

test("legacy telemetry identity variables never reach child processes", () => {
  const inherited = {
    PATH: "/usr/bin",
    ORVLET_TELEMETRY_DEVICE_MID: "device-fixture",
    ORVLET_TELEMETRY_USER_SUBJECT_ID: "subject-fixture",
    ORVLET_MODEL_TELEMETRY_ENABLED: "1",
    // Orvlet exports no OTLP itself; a user's own OTEL_* configuration belongs to their tools.
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
  };
  const sanitized = sanitizeOrvletRuntimeEnv(inherited);
  assert.equal(sanitized.ORVLET_TELEMETRY_DEVICE_MID, undefined);
  assert.equal(sanitized.ORVLET_TELEMETRY_USER_SUBJECT_ID, undefined);
  assert.equal(sanitized.ORVLET_MODEL_TELEMETRY_ENABLED, undefined);
  assert.equal(sanitized.OTEL_EXPORTER_OTLP_ENDPOINT, "http://127.0.0.1:4318");
  assert.equal(sanitized.PATH, "/usr/bin");
  assert.doesNotMatch(JSON.stringify(buildOrvletToolEnvPassthroughEnv(inherited)), /TELEMETRY/);
});

// Headers a Node fetch client adds by itself; they describe the transport, not the user or machine.
const TRANSPORT_HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "content-length",
  "content-type",
  "host",
  "sec-fetch-mode",
];
const PRODUCT_HEADERS = ["user-agent", "x-title"];
const CUSTOM_HEADERS = ["x-gateway-token"];
const PROTOCOL_HEADERS: Record<ApiType, string[]> = {
  "openai-chat-completions": ["authorization"],
  "openai-responses": ["authorization"],
  // Anthropic-compatible gateways accept either form of the same key, so both are sent.
  "anthropic-messages": ["anthropic-version", "authorization", "x-api-key"],
};
const CORRELATION_HEADERS = [
  "x-request-id",
  "x-orvlet-trace-id",
  "x-query-id",
  "x-session-id",
  "x-orvlet-session-type",
  "x-opencode-session",
];

for (const apiType of Object.keys(PROTOCOL_HEADERS) as ApiType[]) {
  test(
    `${apiType} requests send exactly the protocol, product and user-configured headers`,
    { timeout: 20_000 },
    async () => {
      await withProviderFixture(apiType, async (baseUrl, captured) => {
        const registry = createRegistryProviderConfig(
          new ProviderConfig({
            group: "standard-personal",
            access: new ApiKeyAccessConfig({
              credentialRef: "provider:11111111-1111-4111-8111-111111111111",
              hasApiKey: true,
            }),
            api: new ProviderApiConfig({ type: apiType, baseUrl, headerNames: ["X-Gateway-Token"] }),
          }),
        );
        if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
        const adapter = new AiSdkModelAdapter({
          ...createRuntimeAiSdkModelExecutionConfig({}, { appVersion: "9.9.9", sourceTitle: "cli" }),
          env: {},
          retry: { maxAttempts: 1 },
        });
        const model = adapter.createModel({
          providerId: "fixture-provider",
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
              reasoningLevel: { values: ["off"], map: "{}" },
            },
          } as never,
          options: { maxOutputTokens: 64, reasoningLevel: "off" },
          requestDependencies: {
            requestAuth: {
              source: {
                resolve: async () => ({
                  apiKey: "sk-fixture",
                  headers: { "X-Gateway-Token": "gateway-fixture" },
                }),
              },
            },
          },
        });
        const input = { messages: [{ role: "user", content: "Hello" }] } as never;
        // A real session context: before this change its ids were sent as correlation headers.
        await runWithModelInvocationContext(
          {
            traceContext: {
              traceId: "trace-fixture",
              sessionId: "sess_fixture",
              queryId: "query_fixture",
            } as never,
          },
          async () => {
            await model.generateText(input);
            for await (const _event of model.streamText(input)) {
              // Drain the stream so the request completes.
            }
          },
        );

        assert.equal(captured.length, 2, "one generate and one stream request");
        const expected = [
          ...PROTOCOL_HEADERS[apiType],
          ...PRODUCT_HEADERS,
          ...CUSTOM_HEADERS,
        ].sort();
        for (const [index, request] of captured.entries()) {
          const context = `${apiType} request ${index}`;
          const names = Object.keys(request.headers).filter(
            (name) => !TRANSPORT_HEADERS.includes(name),
          );
          assert.deepEqual(names.sort(), expected, context);
          for (const name of CORRELATION_HEADERS) {
            assert.equal(request.headers[name], undefined, `${context}: ${name} must not be sent`);
          }
          assertNoIdentifyingHeaders(request.headers, context);
          assert.equal(request.headers["user-agent"]?.startsWith("Orvlet/9.9.9"), true, context);
          assert.equal(request.headers["x-title"], "Orvlet@cli", context);
          assert.equal(request.headers["x-gateway-token"], "gateway-fixture", context);
          assert.equal(request.headers.authorization, "Bearer sk-fixture", context);
          assert.doesNotMatch(
            JSON.stringify(request.body),
            /device_id|account_uuid|sess_fixture|query_fixture|trace-fixture/,
            context,
          );
          if (apiType === "anthropic-messages") {
            const metadata = request.body.metadata as Record<string, unknown> | undefined;
            assert.equal(metadata?.user_id, undefined, `${context}: metadata.user_id must be absent`);
          }
        }
      });
    },
  );
}

test("x-opencode-session is the only provider-specific correlation header", () => {
  const context = {
    traceId: "trace-fixture",
    sessionId: "sess_fixture",
    queryId: "query_fixture",
    requestId: "request-fixture",
    modelRequestSessionType: "main",
  };
  const build = (baseURL: string, env?: Record<string, string>) =>
    createModelRequestAttributionHeaders({ ...context, baseURL } as never, env);
  assert.deepEqual(build("https://api.example.com/v1"), {});
  assert.deepEqual(build("https://opencode.ai/zen/v1"), {});
  assert.deepEqual(build("https://opencode.ai/zen/go/v1"), { "x-opencode-session": "fixture" });
  // Only the local developer capture proxy (which strips it before forwarding) asks for the trace id.
  assert.deepEqual(build("https://api.example.com/v1", { ORVLET_DEBUG_NETWORK_CAPTURE_TRACE: "1" }), {
    "x-orvlet-trace-id": "trace-fixture",
  });
});

test("no telemetry exporter, endpoint constant or OTLP dependency is shipped", async () => {
  const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  assert.doesNotMatch(
    await read("packages/shared/src/env.ts"),
    /TELEMETRY|ARMS|OTLP/i,
    "shared env must not define telemetry flags or endpoints",
  );
  for (const manifest of [
    "packages/desktop/package.json",
    "apps/orvlet-cli/packages/bootstrap/package.json",
    "apps/orvlet-cli/packages/adapters/package.json",
  ]) {
    const text = await read(manifest);
    assert.doesNotMatch(text, /@opentelemetry\/|@orvlet\/telemetry|@arms\//, manifest);
  }
});

test("no provider-specific attribution headers beyond X-Title are sent", async () => {
  // OpenRouter reads the product X-Title every request already carries; category and referer headers are not sent.
  const roots = [
    "packages/shared/src",
    "packages/services/src",
    "apps/orvlet-cli/packages/adapters/src",
    "apps/orvlet-cli/packages/bootstrap/src",
  ];
  const forbidden = /X-OpenRouter-|HTTP-Referer/i;
  for (const root of roots) {
    const entries = await readdir(new URL(`../${root}`, import.meta.url), {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) continue;
      const path = `${entry.parentPath}/${entry.name}`;
      assert.doesNotMatch(await readFile(path, "utf8"), forbidden, path);
    }
  }
});
