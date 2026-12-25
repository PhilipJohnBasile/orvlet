// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/provider-cache-controls-row1500.test.ts
// specs/provider-cache-controls.md: the wire report of each physical request, the retention option
// written by the real adapter transport chain onto the vendors' own hosts only (an injected
// in-process transport stands in for the network; nothing leaves this process), completed-request
// diagnostics that keep unknown counts unknown, and engine warming of a task's own partition.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
  type ProviderRequestOptions,
} from "@orvlet/provider";
import { providerCacheControlsSchema, promptCacheWarmResultSchema } from "@orvlet/shared/provider-cache-controls";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { getLastModelRequest } from "../src/model/last-model-request.ts";
import {
  clearEngineWarmSourcesForTest,
  describeWireCacheControls,
  draftSessionReadAhead,
  providerCacheSurface,
  recordWireCacheControls,
  rememberEngineWarmSource,
  takeWireCacheControls,
  warmSessionPromptCache,
  WIRE_CACHE_CONTROLS_MAX_REQUESTS,
} from "../src/model/provider-cache-controls-row-1500.ts";
import { forgetOrvletEngineSessions } from "../src/model/orvlet-engine-session-wipe.ts";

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
  },
  optionSpecs: {
    maxOutputTokens: { max: 128, map: "{}" },
    reasoningLevel: { values: ["default"], map: "{}" },
  },
} as never;

const RESPONSES_REPLY = {
  id: "resp_row1500",
  object: "response",
  created_at: 1,
  status: "completed",
  model: "fixture-model",
  output: [
    {
      type: "message",
      id: "msg_1",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 2048,
    input_tokens_details: { cached_tokens: 1536 },
    output_tokens: 2,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2050,
  },
};

const MESSAGES_REPLY = {
  id: "msg_row1500",
  type: "message",
  role: "assistant",
  model: "fixture-model",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 12, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 2 },
};

const CHAT_REPLY_WITHOUT_CACHE = {
  id: "chatcmpl-row1500",
  object: "chat.completion",
  created: 1,
  model: "fixture-model",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 900, completion_tokens: 2, total_tokens: 902 },
};

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

async function sendThrough(input: {
  apiType: ProviderApiType;
  baseUrl: string;
  requestOptions?: ProviderRequestOptions;
  promptCacheKey?: "prompt_cache_key";
  reply: unknown;
  sessionId: string;
  providerId?: string;
  credentialRef?: string;
}): Promise<{ sent: Sent[]; statuses: Array<Record<string, unknown>> }> {
  const sent: Sent[] = [];
  const statuses: Array<Record<string, unknown>> = [];
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(
        input.credentialRef ? { credentialRef: input.credentialRef, hasApiKey: true } : { apiKey: "test-key-row1500" },
      ),
      api: new ProviderApiConfig({
        type: input.apiType,
        baseUrl: input.baseUrl,
        ...(input.requestOptions ? { requestOptions: input.requestOptions } : {}),
        ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
      }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    statusSink: { publish: async (event: unknown) => void statuses.push(event as Record<string, unknown>) },
    transport: (async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify(input.reply), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  } as never);
  const model = adapter.createModel({
    providerId: input.providerId ?? "row1500-fixture",
    modelId: "fixture-model",
    providerConfig: created.config,
    modelConfig: MODEL_CONFIG,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
    // A saved credential is resolved per request, as the Host does.
    ...(input.credentialRef
      ? { requestDependencies: { requestAuth: { source: { resolve: async () => ({ apiKey: "test-key-row1500" }) } } } }
      : {}),
  } as never);
  await runWithModelInvocationContext(
    {
      metadata: { sessionId: input.sessionId },
      modelCall: { operation: "agent_step" },
      promptCacheScope: input.sessionId,
    } as never,
    () =>
      model.generateText({
        messages: [
          { role: "system", content: "Stable instructions.", cacheControl: { type: "ephemeral" } },
          { role: "user", content: "Hello" },
        ],
        metadata: { sessionId: input.sessionId, querySource: "main_turn" },
        promptCacheScope: input.sessionId,
        modelCall: { operation: "agent_step" },
      } as never),
  );
  return { sent, statuses };
}

const completed = (statuses: Array<Record<string, unknown>>) =>
  statuses.findLast((status) => status.type === "model_request_completed");

test("surfaces come from the request's own URL and provider, never from the format alone", () => {
  assert.equal(providerCacheSurface("p", "https://api.openai.com/v1/responses"), "openai");
  assert.equal(providerCacheSurface("p", "https://api.openai.com/v1/chat/completions"), "openai");
  assert.equal(providerCacheSurface("p", "https://api.anthropic.com/v1/messages"), "anthropic");
  assert.equal(providerCacheSurface("p", "http://api.openai.com/v1/responses"), "other");
  assert.equal(providerCacheSurface("p", "https://gateway.example/v1/messages"), "other");
  assert.equal(providerCacheSurface("orvlet-engine", "http://127.0.0.1:41234/v1/chat/completions"), "orvlet-engine");
  assert.equal(providerCacheSurface("lm-studio", "http://127.0.0.1:41234/v1/chat/completions"), "other");
  assert.equal(providerCacheSurface("orvlet-engine", "http://localhost:41234/v1/chat/completions"), "other");
});

test("the wire report counts marks, fingerprints carriers and never carries a key", () => {
  const key = "orvlet-0123456789abcdef0123456789abcdef";
  const report = describeWireCacheControls({
    providerId: "p",
    url: "https://api.anthropic.com/v1/messages",
    body: {
      prompt_cache_key: key,
      system: [{ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: [{ name: "t", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "q", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    },
  });
  assert.ok(report);
  providerCacheControlsSchema.parse(report);
  assert.equal(report.surface, "anthropic");
  assert.deepEqual(report.breakpoints, { state: "sent", count: 3, ttls: ["1h", "default"] });
  assert.equal(report.partition.state, "sent");
  assert.ok(!JSON.stringify(report).includes(key), "the key itself is never reported");
  assert.equal(report.warming, "not_wired");
  assert.equal(report.appendOnlyUpdates, "not_wired");
  const elsewhere = describeWireCacheControls({
    providerId: "p",
    url: "https://gateway.example/v1/messages",
    body: { messages: [{ role: "user", content: [{ type: "text", text: "q", cache_control: { type: "ephemeral" } }] }] },
  });
  assert.equal(elsewhere?.breakpoints.state, "sent_unverified");
  assert.equal(elsewhere?.warming, "unavailable");
  const chat = describeWireCacheControls({ providerId: "p", url: "http://127.0.0.1:1/v1/chat/completions", body: { messages: [] } });
  assert.equal(chat?.breakpoints.state, "not_applicable");
  assert.equal(chat?.partition.state, "not_sent");
  assert.equal(chat?.retention.state, "not_requested");
  const mtplx = describeWireCacheControls({
    providerId: "p",
    url: "http://127.0.0.1:1/v1/chat/completions",
    headers: { "X-MTPLX-Session-Id": "orvlet-abc" },
    body: { messages: [] },
  });
  assert.equal(mtplx?.partition.state === "sent" && mtplx.partition.carrier, "x-mtplx-session-id");
  const slot = describeWireCacheControls({ providerId: "p", url: "http://127.0.0.1:1/completion", body: { id_slot: 7, messages: [] } });
  assert.equal(slot?.partition.state === "sent" && slot.partition.carrier, "id_slot");
  const many = describeWireCacheControls({
    providerId: "p",
    url: "https://api.anthropic.com/v1/messages",
    body: { messages: Array.from({ length: 5_000 }, () => ({ role: "user", content: "x" })) },
  });
  assert.equal(many?.breakpoints.truncated, true);
  assert.equal(describeWireCacheControls({ providerId: "p", url: "x", body: "text" }), undefined);
});

test("the requestId store is bounded and read once", () => {
  const report = describeWireCacheControls({ providerId: "p", url: "http://127.0.0.1:1/v1/chat/completions", body: { messages: [] } })!;
  for (let index = 0; index <= WIRE_CACHE_CONTROLS_MAX_REQUESTS; index += 1) recordWireCacheControls(`r${index}`, report);
  assert.equal(takeWireCacheControls("r0"), undefined, "the oldest entry was dropped");
  assert.deepEqual(takeWireCacheControls("r1"), report);
  assert.equal(takeWireCacheControls("r1"), undefined, "read once");
  assert.equal(takeWireCacheControls(undefined), undefined);
});

test("OpenAI's own host: extended retention is written as prompt_cache_retention 24h and reported with the provider's counts", async () => {
  const { sent, statuses } = await sendThrough({
    apiType: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    requestOptions: { promptCacheRetention: "extended" },
    promptCacheKey: "prompt_cache_key",
    reply: RESPONSES_REPLY,
    sessionId: "row1500-openai",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body.prompt_cache_retention, "24h");
  assert.match(String(sent[0]!.body.prompt_cache_key), /^orvlet-[0-9a-f]{32}$/u);
  const done = completed(statuses);
  const controls = providerCacheControlsSchema.parse(done?.cacheControls);
  assert.equal(controls.surface, "openai");
  assert.deepEqual(controls.retention, { state: "sent", value: "24h" });
  assert.equal(controls.partition.state, "sent");
  assert.equal(controls.breakpoints.state, "not_applicable");
  assert.equal((done?.usage as { cacheReadTokens?: number } | undefined)?.cacheReadTokens, 1536);
  assert.deepEqual(done?.cacheUsageReport, { read: true, write: false });
  const record = getLastModelRequest("row1500-openai");
  assert.deepEqual(record?.cacheControls, controls, "the inspector record carries the same report");
  assert.ok(record?.requestControls?.applied.some((item) => item.option === "promptCacheRetention" && item.value === "24h"));
});

test("Anthropic's own host: extended retention sets ttl 1h on Orvlet's existing marks only", async () => {
  const { sent, statuses } = await sendThrough({
    apiType: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    requestOptions: { promptCacheRetention: "extended" },
    reply: MESSAGES_REPLY,
    sessionId: "row1500-anthropic",
  });
  const system = sent[0]!.body.system as Array<{ cache_control?: { ttl?: string } }>;
  assert.ok(system.length > 0);
  assert.ok(system.every((block) => block.cache_control?.ttl === "1h"));
  const marks = JSON.stringify(sent[0]!.body).match(/"cache_control"/gu)?.length ?? 0;
  const controls = providerCacheControlsSchema.parse(completed(statuses)?.cacheControls);
  assert.equal(controls.surface, "anthropic");
  assert.equal(controls.breakpoints.count, marks, "no mark was added for retention");
  assert.deepEqual(controls.breakpoints.ttls, ["1h"]);
  assert.deepEqual(controls.retention, { state: "sent", value: "1h" });
  assert.equal((completed(statuses)?.usage as { cacheReadTokens?: number } | undefined)?.cacheReadTokens, 1000);
  assert.deepEqual(completed(statuses)?.cacheUsageReport, { read: true, write: true });
});

test("every other endpoint: retention is not sent, the note says why, and an unreported count stays unknown", async () => {
  const { sent, statuses } = await sendThrough({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    requestOptions: { promptCacheRetention: "extended" },
    reply: CHAT_REPLY_WITHOUT_CACHE,
    sessionId: "row1500-local",
  });
  assert.equal(sent[0]!.body.prompt_cache_retention, undefined);
  assert.equal(JSON.stringify(sent[0]!.body).includes("\"ttl\""), false);
  const done = completed(statuses);
  const controls = providerCacheControlsSchema.parse(done?.cacheControls);
  assert.equal(controls.surface, "other");
  assert.equal(controls.retention.state, "not_sent");
  assert.match(controls.retention.message ?? "", /only OpenAI's API \(api\.openai\.com\) and Anthropic's API/u);
  assert.equal(controls.warming, "unavailable");
  // The SDK reports the missing count as 0; the response's own bytes say it was not reported.
  assert.deepEqual(done?.cacheUsageReport, { read: false, write: false }, "not reported is not zero");
  const warm = await warmSessionPromptCache("row1500-local");
  assert.equal(warm.outcome, "unsupported");
  assert.equal(warm.outcome === "unsupported" && warm.message, "This provider has no cache warming in Orvlet; nothing was sent.");
  // Bedrock-style Anthropic gateway and a compatible gateway on another host: not sent either.
  const gateway = await sendThrough({
    apiType: "anthropic-messages",
    baseUrl: "https://gateway.example/v1",
    requestOptions: { promptCacheRetention: "extended" },
    reply: MESSAGES_REPLY,
    sessionId: "row1500-gateway",
  });
  const system = gateway.sent[0]!.body.system as Array<{ cache_control?: { ttl?: string } }>;
  assert.ok(system.every((block) => block.cache_control?.ttl === undefined), "no ttl for a non-vendor host");
  const gatewayControls = providerCacheControlsSchema.parse(completed(gateway.statuses)?.cacheControls);
  assert.equal(gatewayControls.breakpoints.state, "sent_unverified");
  assert.equal(gatewayControls.retention.state, "not_sent");
});

test("an unwarmable engine request forgets the session's previous warm source", async () => {
  clearEngineWarmSourcesForTest();
  const transport = (async () => Response.json({ object: "orvlet.cache_warm", model: "m", partition: "pc-0123456789abcdef", prompt_tokens: 1, cached_tokens: 0, kept_tokens: 1, output_tokens: 0 })) as typeof fetch;
  rememberEngineWarmSource({
    sessionId: "engine-stale",
    transport,
    url: "http://127.0.0.1:41234/v1/chat/completions",
    headers: {},
    bodyText: JSON.stringify({ model: "m", messages: [{ role: "user", content: "old prompt" }] }),
  });
  rememberEngineWarmSource({ sessionId: "engine-stale", transport, url: "http://127.0.0.1:41234/v1/chat/completions", headers: {}, bodyText: "{not json" });
  assert.equal((await warmSessionPromptCache("engine-stale")).outcome, "no_request");
  rememberEngineWarmSource({
    sessionId: "engine-stale",
    transport,
    url: "http://127.0.0.1:41234/v1/chat/completions",
    headers: {},
    bodyText: JSON.stringify({ model: "m", messages: [{ role: "user", content: "new prompt" }] }),
  });
  rememberEngineWarmSource({ sessionId: "engine-stale", transport, url: "http://127.0.0.1:41234/v1/chat/completions", headers: {}, bodyText: JSON.stringify({ model: "m" }) });
  assert.equal((await warmSessionPromptCache("engine-stale")).outcome, "no_request");
});

test("engine warming replays only the kept fields to the same origin, once, and reports failures as failures", async () => {
  clearEngineWarmSourcesForTest();
  assert.equal((await warmSessionPromptCache("never")).outcome, "no_request");
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  let answer: () => Response = () =>
    Response.json({ object: "orvlet.cache_warm", model: "m", partition: "pc-0123456789abcdef", prompt_tokens: 120, cached_tokens: 0, kept_tokens: 120, output_tokens: 0 });
  const transport = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return answer();
  }) as typeof fetch;
  rememberEngineWarmSource({
    sessionId: "engine-task",
    transport,
    url: "http://127.0.0.1:41234/v1/chat/completions",
    headers: { Authorization: "Bearer engine-token", "Content-Length": "999" },
    bodyText: JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: "q" }],
      tools: [{ type: "function", function: { name: "t", parameters: {} } }],
      prompt_cache_key: "orvlet-key",
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
      max_tokens: 4096,
      temperature: 0.2,
    }),
  });
  const result = promptCacheWarmResultSchema.parse(await warmSessionPromptCache("engine-task"));
  assert.equal(result.outcome, "warmed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:41234/orvlet/cache/warm");
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer engine-token");
  assert.equal(calls[0]!.headers.get("content-length"), null);
  assert.deepEqual(Object.keys(calls[0]!.body).sort(), ["messages", "model", "prompt_cache_key", "tools"]);
  answer = () => Response.json({ error: { message: "the model is not loaded" } }, { status: 409 });
  const refused = await warmSessionPromptCache("engine-task");
  assert.equal(refused.outcome, "failed");
  assert.equal(refused.outcome === "failed" && refused.statusCode, 409);
  assert.match(refused.outcome === "failed" ? refused.message : "", /HTTP 409\)\. the model is not loaded/u);
  answer = () => Response.json({ object: "orvlet.cache_warm", model: "m", partition: "pc-0123456789abcdef", prompt_tokens: 1, cached_tokens: 0, kept_tokens: 1, output_tokens: 3 });
  assert.equal((await warmSessionPromptCache("engine-task")).outcome, "failed", "a receipt with output is not success");
  assert.equal(calls.length, 3, "one attempt per call, no retry");
  forgetOrvletEngineSessions(["engine-task"]);
  assert.equal((await warmSessionPromptCache("engine-task")).outcome, "no_request", "a closed session forgets its bearer and prompt");
});

test("row 2142 draft read-ahead replays the exact agent prefix and appends the draft, without generation fields", async () => {
  clearEngineWarmSourcesForTest();
  assert.equal((await draftSessionReadAhead("draft-none", "m", "hello ")).outcome, "no_request");
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  let answer: () => Response = () =>
    Response.json({
      object: "orvlet.draft",
      model: "m",
      partition: "pc-0123456789abcdef",
      prefilled: true,
      draft_characters: 6,
      prompt_tokens: 120,
      cached_tokens: 100,
      kept_tokens: 120,
      output_tokens: 0,
    });
  const transport = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return answer();
  }) as typeof fetch;
  rememberEngineWarmSource({
    sessionId: "draft-task",
    transport,
    url: "http://127.0.0.1:41234/v1/chat/completions",
    headers: { Authorization: "Bearer engine-token", "Content-Length": "999" },
    bodyText: JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: "first turn" }],
      tools: [{ type: "function", function: { name: "t", parameters: {} } }],
      system: "runtime system prompt",
      prompt_cache_key: "orvlet-key",
      stream: true,
      max_tokens: 4096,
      temperature: 0.2,
    }),
  });
  const result = await draftSessionReadAhead("draft-task", "m", "typed draft ", "OK");
  assert.equal(result.outcome, "prefilled");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:41234/v1/draft");
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer engine-token");
  assert.equal(calls[0]!.headers.get("content-length"), null);
  assert.deepEqual(Object.keys(calls[0]!.body).sort(), ["add_generation_prompt", "draft", "messages", "model", "prompt_cache_key", "system", "tools"]);
  assert.equal(calls[0]!.body.draft, "typed draft ");
  assert.deepEqual(calls[0]!.body.messages, [
    { role: "user", content: "first turn" },
    { role: "assistant", content: "OK" },
  ]);
  assert.equal(calls[0]!.body.stream, undefined);
  assert.equal(calls[0]!.body.max_tokens, undefined);
  const wrongModel = await draftSessionReadAhead("draft-task", "other-model", "typed draft ");
  assert.equal(wrongModel.outcome, "failed");
  assert.equal(calls.length, 1, "a model change sends nothing");
  answer = () => Response.json({ error: { message: "the model is not loaded" } }, { status: 409 });
  const refused = await draftSessionReadAhead("draft-task", "m", "typed draft ");
  assert.equal(refused.outcome, "failed");
  assert.match(refused.outcome === "failed" ? refused.message : "", /HTTP 409\)\. the model is not loaded/u);
});

test("each report names the account scope it was sent under, so an account change is visible", async () => {
  const first = await sendThrough({
    apiType: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    promptCacheKey: "prompt_cache_key",
    reply: RESPONSES_REPLY,
    sessionId: "row1500-account",
    credentialRef: "provider:00000000-0000-4000-8000-00000000000a",
  });
  const second = await sendThrough({
    apiType: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    promptCacheKey: "prompt_cache_key",
    reply: RESPONSES_REPLY,
    sessionId: "row1500-account",
    credentialRef: "provider:00000000-0000-4000-8000-00000000000b",
  });
  const a = providerCacheControlsSchema.parse(completed(first.statuses)?.cacheControls);
  const b = providerCacheControlsSchema.parse(completed(second.statuses)?.cacheControls);
  assert.deepEqual(a.account, { providerId: "row1500-fixture", credentialRef: "provider:00000000-0000-4000-8000-00000000000a" });
  assert.deepEqual(b.account, { providerId: "row1500-fixture", credentialRef: "provider:00000000-0000-4000-8000-00000000000b" });
  assert.equal(JSON.stringify([a, b]).includes("test-key-row1500"), false, "never the key itself");
  // Without a saved credential reference the scope is the provider alone.
  const plain = await sendThrough({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    reply: CHAT_REPLY_WITHOUT_CACHE,
    sessionId: "row1500-account-plain",
  });
  assert.deepEqual(providerCacheControlsSchema.parse(completed(plain.statuses)?.cacheControls).account, { providerId: "row1500-fixture" });
  assert.deepEqual(
    describeWireCacheControls({ providerId: "p", url: "http://127.0.0.1:1/v1/chat/completions", body: { messages: [] }, account: { credentialRef: "r", keyPool: true } })?.account,
    { providerId: "p", credentialRef: "r", keyPool: true },
  );
});
