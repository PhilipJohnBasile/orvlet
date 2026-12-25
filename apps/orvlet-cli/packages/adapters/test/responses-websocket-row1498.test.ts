// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/responses-websocket-row1498.test.ts
// Ledger row 1498, specs/openai-responses-websocket.md: through the real model adapter, a provider
// whose Responses transport is WebSocket sends each request as `response.create` on one persistent
// connection to a protocol fixture on 127.0.0.1 (test/fixtures/responses-websocket-fixture-server.ts,
// documented shapes only). Covered: continuation with previous_response_id and only the new items
// across a tool round trip; duplicate events dropped by sequence number; cancellation closes the
// socket and the next request starts fresh; a dropped connection fails the response without a
// replay; the two documented recoveries (previous_response_not_found, websocket_connection_limit_reached)
// happen once, visibly; other error events fail visibly; separate tasks get separate sockets; a
// configured proxy refuses the transport instead of silently using HTTP; non-streamed requests.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext, type Logger, type ModelInputMessage, type ModelStreamEvent } from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { startResponsesWebSocketFixture, type FixtureReply, type FixtureRequestRecord } from "./fixtures/responses-websocket-fixture-server.ts";

const KEY = "synthetic-row1498-key";
const TOOLS = [
  {
    name: "Read",
    description: "Reads a file.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"], additionalProperties: false },
  },
];

function modelConfig() {
  return {
    enabled: true,
    properties: {
      contextWindow: 128_000,
      requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
    },
    optionSpecs: {
      maxOutputTokens: { max: 256, map: "{}" },
      reasoningLevel: { values: ["low", "high"], map: '{"reasoning": {"effort": reasoningLevel}}' },
    },
  } as never;
}

function recordingLogger() {
  const entries: Array<{ message: string; details: Record<string, unknown> }> = [];
  const push = (message: string, details?: Record<string, unknown>) => entries.push({ message, details: details ?? {} });
  const logger = { info: push, warn: push, error: push, debug: () => undefined, child: () => logger } as unknown as Logger;
  return { logger, entries };
}

function setup(baseUrl: string, extra: { httpProxy?: string } = {}) {
  const log = recordingLogger();
  const config = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: KEY }),
      api: new ProviderApiConfig({ type: "openai-responses", baseUrl, requestOptions: { responsesTransport: "websocket", responseStorage: "off" } }),
    }),
  );
  if (!config.ok) throw new Error(JSON.stringify(config.issues));
  const httpCalls: string[] = [];
  const adapter = new AiSdkModelAdapter({
    env: {},
    logger: log.logger,
    ...(extra.httpProxy ? { network: { httpProxy: extra.httpProxy } } : {}),
    transport: (async (input: string | URL | Request) => {
      httpCalls.push(String(input instanceof Request ? input.url : input));
      return new Response("not used", { status: 599 });
    }) as typeof globalThis.fetch,
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  const model = adapter.createModel({ providerId: "ws-provider", modelId: "fixture-model", providerConfig: config.config, modelConfig: modelConfig(), options: { maxOutputTokens: 64, reasoningLevel: "low" } });
  return { model, log, httpCalls };
}

async function stream(
  model: ReturnType<typeof setup>["model"],
  sessionId: string,
  messages: ModelInputMessage[],
  signal?: AbortSignal,
) {
  const events: ModelStreamEvent[] = [];
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId } }, async () => {
    try {
      for await (const event of model.streamText({ messages, tools: TOOLS, ...(signal ? { abortSignal: signal } : {}) } as never)) events.push(event);
    } catch (caught) {
      error = caught;
    }
  });
  return { events, error };
}

const text = (events: readonly ModelStreamEvent[]) =>
  events.filter((event) => event.type === "text_delta").map((event) => (event as { text: string }).text).join("");
const calls = (events: readonly ModelStreamEvent[]) =>
  events.filter((event) => event.type === "tool_call").map((event) => (event as Extract<ModelStreamEvent, { type: "tool_call" }>).toolCall);

const FUNCTION_CALL = { type: "function_call", id: "fc_1", call_id: "call_read", name: "Read", arguments: JSON.stringify({ file_path: "README.md" }) };
const message = (id: string, value: string) => ({ type: "message", id, role: "assistant", content: [{ type: "output_text", text: value, annotations: [] }] });

test("a tool round trip continues on the same socket with previous_response_id and only the tool output", async (t) => {
  const fixture = await startResponsesWebSocketFixture({
    apiKey: KEY,
    reply: (_record, index): FixtureReply => (index === 0 ? { output: [FUNCTION_CALL] } : { output: [message("msg_2", "The README says hello.")] }),
  });
  t.after(() => fixture.close());
  const { model, log, httpCalls } = setup(fixture.baseUrl);
  const user: ModelInputMessage = { role: "user", content: "Read the README." };
  const first = await stream(model, "task-a", [user]);
  assert.equal(first.error, undefined, String(first.error));
  assert.deepEqual(calls(first.events).map((call) => [call.id, call.name, call.input]), [["call_read", "Read", { file_path: "README.md" }]]);

  const history: ModelInputMessage[] = [
    user,
    { role: "assistant", content: [], toolCalls: [{ id: "call_read", name: "Read", input: { file_path: "README.md" } }] },
    { role: "tool", toolCallId: "call_read", toolName: "Read", content: "hello" },
  ];
  const second = await stream(model, "task-a", history);
  assert.equal(second.error, undefined, String(second.error));
  assert.equal(text(second.events), "The README says hello.");

  assert.equal(fixture.connections(), 1, "both responses ran on one connection");
  const [a, b] = fixture.requests as [FixtureRequestRecord, FixtureRequestRecord];
  assert.equal(a.body.previous_response_id, undefined);
  assert.equal(a.body.stream, undefined, "the transport-only `stream` field is not sent");
  assert.equal(a.body.store, false);
  assert.equal(b.body.previous_response_id, "resp_fixture_1");
  assert.deepEqual(b.body.input, [{ type: "function_call_output", call_id: "call_read", output: "hello" }], "only the new item is sent");
  // The server's context is exactly the full history (its cache plus the new item).
  assert.deepEqual(
    b.context.map((item) => item.type ?? item.role),
    [...(a.body.input as Array<Record<string, unknown>>).map((item) => item.type ?? item.role), "function_call", "function_call_output"],
  );
  assert.deepEqual(httpCalls, [], "no request went over HTTP");
  assert.ok(log.entries.some((entry) => entry.details.event === "model.responses_ws.create" && entry.details.continuation === "previous_response_id"));
  assert.ok(!JSON.stringify(log.entries).includes(KEY), "the credential never reaches the log");
});

test("duplicate events (a repeated sequence_number) are dropped: one tool call, text once", async (t) => {
  const fixture = await startResponsesWebSocketFixture({
    apiKey: KEY,
    reply: (record) => {
      const { responseEvents } = fixtureEvents;
      const events = responseEvents("resp_dup", String(record.body.model), [message("msg_d", "once"), FUNCTION_CALL]);
      // Every event after the first is delivered twice.
      return { events: events.flatMap((event, index) => (index === 0 ? [event] : [event, event])) };
    },
  });
  t.after(() => fixture.close());
  const { model } = setup(fixture.baseUrl);
  const run = await stream(model, "task-dup", [{ role: "user", content: "Go." }]);
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(text(run.events), "once");
  assert.equal(calls(run.events).length, 1);
});

test("cancelling closes the socket; the next request opens a new connection with the full input", async (t) => {
  const fixture = await startResponsesWebSocketFixture({
    apiKey: KEY,
    reply: (_record, index) => (index === 0 ? { output: [message("msg_1", "first")] } : index === 1 ? { output: [message("msg_slow", "slow answer")], delayMs: 400 } : { output: [message("msg_3", "third")] }),
  });
  t.after(() => fixture.close());
  const { model } = setup(fixture.baseUrl);
  const user = { role: "user", content: "One." } as ModelInputMessage;
  assert.equal((await stream(model, "task-c", [user])).error, undefined);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const history = [user, { role: "assistant", content: "first" }, { role: "user", content: "Two." }] as ModelInputMessage[];
  const cancelled = await stream(model, "task-c", history, controller.signal);
  assert.ok(cancelled.error, "the cancelled response ends with an error");
  await waitFor(() => fixture.closes.length === 1);
  assert.equal(fixture.closes[0]!.code, 1000, "a normal close, not a hang-up");
  const third = await stream(model, "task-c", history);
  assert.equal(third.error, undefined, String(third.error));
  assert.equal(fixture.connections(), 2);
  const last = fixture.requests.at(-1)!;
  assert.equal(last.body.previous_response_id, undefined, "the closed connection's cache is gone: a new response");
  assert.equal((last.body.input as unknown[]).length, 3, "the full input");
});

test("a connection dropped mid-response fails that response without replaying it", async (t) => {
  const fixture = await startResponsesWebSocketFixture({
    apiKey: KEY,
    reply: (_record, index) => (index === 0 ? { output: [message("msg_x", "partial answer")], closeAfter: 4 } : { output: [message("msg_y", "fresh")] }),
  });
  t.after(() => fixture.close());
  const { model } = setup(fixture.baseUrl);
  const run = await stream(model, "task-drop", [{ role: "user", content: "Go." }]);
  assert.ok(run.error, "the response fails");
  assert.match(errorText(run.error), /Responses WebSocket closed/);
  assert.equal(fixture.requests.length, 1, "no hidden replay of the request");
  const next = await stream(model, "task-drop", [{ role: "user", content: "Again." }]);
  assert.equal(next.error, undefined, String(next.error));
  assert.equal(fixture.connections(), 2);
});

test("previous_response_not_found: one visible resend of the full input as a new response", async (t) => {
  const fixture = await startResponsesWebSocketFixture({
    apiKey: KEY,
    reply: (_record, index) => ({ output: [message(`msg_${index}`, `answer ${index}`)] }),
  });
  t.after(() => fixture.close());
  const { model, log } = setup(fixture.baseUrl);
  const user = { role: "user", content: "One." } as ModelInputMessage;
  await stream(model, "task-nf", [user]);
  fixture.forgetCaches();
  const run = await stream(model, "task-nf", [user, { role: "assistant", content: "answer 0" }, { role: "user", content: "Two." }]);
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(text(run.events), "answer 1");
  assert.equal(fixture.refusedCreates(), 1, "the continuation was refused once");
  const last = fixture.requests.at(-1)!;
  assert.equal(last.body.previous_response_id, undefined);
  assert.equal((last.body.input as unknown[]).length, 3);
  assert.ok(log.entries.some((entry) => entry.details.event === "model.responses_ws.recover" && entry.details.code === "previous_response_not_found"));
});

test("websocket_connection_limit_reached: a new connection and the full input, once", async (t) => {
  const fixture = await startResponsesWebSocketFixture({ apiKey: KEY, reply: (_record, index) => ({ output: [message(`msg_${index}`, `answer ${index}`)] }) });
  t.after(() => fixture.close());
  const { model, log } = setup(fixture.baseUrl);
  const user = { role: "user", content: "One." } as ModelInputMessage;
  await stream(model, "task-limit", [user]);
  fixture.faults.push({ status: 400, code: "websocket_connection_limit_reached" });
  const run = await stream(model, "task-limit", [user, { role: "assistant", content: "answer 0" }, { role: "user", content: "Two." }]);
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(fixture.connections(), 2);
  assert.equal(fixture.requests.at(-1)!.connection, 2);
  assert.equal(fixture.requests.at(-1)!.body.previous_response_id, undefined);
  assert.ok(log.entries.some((entry) => entry.details.code === "websocket_connection_limit_reached"));
  // A second refusal in a row is not retried again: it fails visibly.
  fixture.faults.push({ status: 400, code: "websocket_connection_limit_reached" }, { status: 400, code: "websocket_connection_limit_reached" });
  const refused = await stream(model, "task-limit", [{ role: "user", content: "Three." }]);
  assert.ok(refused.error, "fails after the one documented recovery");
});

test("other error events fail the request visibly with their status; nothing is re-sent", async (t) => {
  const fixture = await startResponsesWebSocketFixture({ apiKey: KEY, reply: () => ({ output: [message("m", "unused")] }) });
  t.after(() => fixture.close());
  const { model } = setup(fixture.baseUrl);
  fixture.faults.push({ status: 400, code: "invalid_stream_id" });
  const run = await stream(model, "task-err", [{ role: "user", content: "Go." }]);
  assert.ok(run.error);
  assert.match(errorText(run.error), /invalid_stream_id|Fixture fault/);
  assert.equal(fixture.refusedCreates(), 1);
  assert.equal(fixture.requests.length, 0);
});

test("separate tasks use separate sockets; the upgrade carries the provider credential", async (t) => {
  const fixture = await startResponsesWebSocketFixture({ apiKey: KEY, reply: () => ({ output: [message("m", "ok")] }) });
  t.after(() => fixture.close());
  const { model } = setup(fixture.baseUrl);
  await Promise.all([stream(model, "task-1", [{ role: "user", content: "a" }]), stream(model, "task-2", [{ role: "user", content: "b" }])]);
  assert.equal(fixture.connections(), 2);
  assert.ok(fixture.requests.every((record) => record.authorization === `Bearer ${KEY}`));
});

test("a configured proxy refuses the WebSocket transport visibly; nothing falls back to HTTP", async () => {
  // Refused before any connection is attempted, so the endpoint need not exist.
  const { model, httpCalls } = setup("https://responses.example.invalid/v1", { httpProxy: "http://127.0.0.1:9" });
  const run = await stream(model, "task-proxy", [{ role: "user", content: "Go." }]);
  assert.ok(run.error);
  assert.match(errorText(run.error), /WebSocket transport is not available for this provider: requests to this endpoint go through a configured proxy/);
  assert.deepEqual(httpCalls, [], "no silent fallback to HTTP");
});

test("a non-streamed request runs over the socket and returns the completed response", async (t) => {
  const fixture = await startResponsesWebSocketFixture({ apiKey: KEY, reply: () => ({ output: [message("m", "a title")] }) });
  t.after(() => fixture.close());
  const { model, httpCalls } = setup(fixture.baseUrl);
  const result = await runWithModelInvocationContext({ metadata: { sessionId: "task-json" } }, () =>
    model.generateText({ messages: [{ role: "user", content: "Title?" }] } as never),
  );
  assert.equal(result.text, "a title");
  assert.deepEqual(httpCalls, []);
});

const fixtureEvents = await import("./fixtures/responses-websocket-fixture-server.ts");

/** The error's message with every cause's message (the adapter wraps provider failures). */
function errorText(error: unknown): string {
  const parts: string[] = [];
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    const record = current as { message?: unknown; cause?: unknown; details?: unknown; providerMessage?: unknown };
    parts.push(String(record.message ?? current));
    if (record.details) parts.push(JSON.stringify(record.details));
    if (record.providerMessage) parts.push(String(record.providerMessage));
    current = record.cause;
  }
  return parts.join(" | ");
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 20));
  }
}
