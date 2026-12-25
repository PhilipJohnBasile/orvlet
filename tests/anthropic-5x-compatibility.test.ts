// Run with: pnpm exec tsx --test tests/anthropic-5x-compatibility.test.ts
// specs/anthropic-5x-compatibility.md: the real model adapter, with each model's configuration
// resolved from the builtin catalog, against the fake Anthropic Messages server on 127.0.0.1 in
// tests/support/anthropic5xFakeServer.ts, which records every request and behaves as the notes
// describe (forbidden shapes rejected, thinking bound to its wire prefix, drop_block). Requests
// to https://api.anthropic.com and to a public gateway are routed to it by the adapter's transport.
// Nothing contacts the real API or a local Ollama.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { classifyModelFailure } from "../apps/orvlet-cli/packages/adapters/src/model/failure-classifier.ts";
import { repairAnthropic5xBody } from "../apps/orvlet-cli/packages/adapters/src/model/anthropic-5x-rules.ts";
import { projectBoundThinking } from "../apps/orvlet-cli/packages/adapters/src/model/thinking-binding.ts";
import { formatToolAdditionMarker } from "../apps/orvlet-cli/packages/contracts/src/model/tool-addition.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
} from "../packages/provider/src/index.ts";
import { parseOrvletBuiltinModelConfigRules } from "../packages/provider/src/config/schema.ts";
import { resolveAnthropicRequestRules } from "../packages/shared/src/model-config.ts";
import {
  startFakeAnthropic5xServer,
  type FakeAnthropic5xServer,
  type FakeAnthropicRecorded,
  type FakeAnthropicScripted,
} from "./support/anthropic5xFakeServer.ts";

type Json = Record<string, unknown>;
type Message = { role: string; content: unknown; toolCalls?: unknown[]; toolCallId?: string; toolName?: string; providerId?: string; modelId?: string };

// ---------------------------------------------------------------- fake Anthropic Messages server

let fake: FakeAnthropic5xServer;
let requests: FakeAnthropicRecorded[] = [];
let script: FakeAnthropicScripted[] = [];
let localBaseUrl = "";
let localOrigin = "";
type Recorded = FakeAnthropicRecorded;

before(async () => {
  fake = await startFakeAnthropic5xServer();
  ({ requests, script } = fake);
  localOrigin = fake.origin;
  localBaseUrl = fake.baseUrl;
});

after(() => fake.close());

function resetServer(...scripted: FakeAnthropicScripted[]): void {
  requests.length = 0;
  script.length = 0;
  script.push(...scripted);
}

const bodies = () => requests.map((request) => request.body);

// ---------------------------------------------------------------- the real adapter

const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);
const warnings: Array<{ message: string; details: unknown }> = [];
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message: string, details: unknown) => warnings.push({ message, details }),
  error: () => undefined,
  child: () => logger,
} as never;

type Endpoint = "claude-api" | "gateway" | "local";
const ENDPOINT_BASE_URL: Record<Endpoint, () => string> = {
  "claude-api": () => "https://api.anthropic.com/v1",
  gateway: () => "https://gateway.example.test/v1",
  local: () => localBaseUrl,
};

/** Routes the public endpoints to the fake server; the local one is reached directly. */
const transport: typeof globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return fetch(`${localOrigin}${url.pathname}${url.search}`, init);
};

function createModel(
  modelId: string,
  reasoningLevel: string,
  options: { personal?: Json; reasoningValues?: string[]; endpoint?: Endpoint } = {},
) {
  const endpoint = options.endpoint ?? "gateway";
  const baseUrl = ENDPOINT_BASE_URL[endpoint]();
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({
        type: "anthropic-messages",
        baseUrl,
        ...(endpoint === "local" ? {} : { headers: { "x-api-key": "fixture-key-for-the-fake-server" } }),
      }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  const config = rules.resolve({ providerId: "anthropic-fixture", modelId, apiType: "anthropic-messages", baseUrl }).toJSON() as Json & {
    properties: Json;
    optionSpecs: { reasoningLevel: Json };
  };
  if (options.reasoningValues) config.optionSpecs.reasoningLevel = { ...config.optionSpecs.reasoningLevel, values: options.reasoningValues };
  const adapter = new AiSdkModelAdapter({ env: {}, logger, transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: "anthropic-fixture",
    modelId,
    providerConfig: created.config,
    modelConfig: { ...config, properties: { ...config.properties, ...options.personal } } as never,
    options: { maxOutputTokens: 1024, reasoningLevel },
  });
}

const DECIDE_TOOL = {
  name: "decide",
  description: "Record the decision.",
  inputSchema: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"], additionalProperties: false },
};
const READ_TOOL = {
  name: "Read",
  description: "Reads a file.",
  inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
};

/** Streams one request and assembles the assistant message the way the runtime stores it. */
async function turn(model: ReturnType<typeof createModel>, messages: Message[], extra: Json = {}) {
  const events: Array<Json & { type: string }> = [];
  let failure: unknown;
  try {
    for await (const event of model.streamText({ messages, ...extra } as never)) events.push(event as never);
  } catch (error) {
    failure = error;
  }
  const reasoning = new Map<string, { type: "reasoning"; text: string; providerOptions?: Json }>();
  let text = "";
  const toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
  for (const event of events) {
    if (event.type === "reasoning_start" || event.type === "reasoning_delta" || event.type === "reasoning_end") {
      const id = String(event.id ?? "r");
      const block = reasoning.get(id) ?? { type: "reasoning" as const, text: "" };
      if (event.type === "reasoning_delta") block.text += String(event.text ?? "");
      if (event.providerMetadata) block.providerOptions = event.providerMetadata as Json;
      reasoning.set(id, block);
    } else if (event.type === "text_delta") text += String(event.text);
    else if (event.type === "tool_call") toolCalls.push(event.toolCall as never);
    else if (event.type === "error") failure ??= event.error;
  }
  const assistant: Message = {
    role: "assistant",
    content: [...reasoning.values(), ...(text ? [{ type: "text", text }] : [])],
    ...(toolCalls.length ? { toolCalls } : {}),
    providerId: "anthropic-fixture",
    modelId: model.modelId,
  };
  const finish = events.find((event) => event.type === "finish");
  return { events, assistant, text, toolCalls, failure, usage: finish?.usage as Json | undefined, finish };
}

function thinkingBlocksSent(body: Json): number {
  return (body.messages as Array<{ role: string; content: unknown }>)
    .filter((message) => message.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => message.content as Json[])
    .filter((block) => block.type === "thinking" || block.type === "redacted_thinking").length;
}

const betasOf = (recorded: Recorded) => String(recorded.headers["anthropic-beta"] ?? "");

const SYSTEM: Message = { role: "system", content: "Be brief." };

// ---------------------------------------------------------------- the Auto rule

test("the Auto rule matches 5.x point releases and aliases served from outside the local network", () => {
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-mythos-5-1", "anthropic/claude-opus-5.5", "anthropic.claude-sonnet-5-5", "us.anthropic.claude-fable-5-1-v1:0", "claude-opus-5-5[1m]", "claude-opus-latest", "claude-sonnet-latest"]) {
    assert.equal(resolveAnthropicRequestRules({ modelId: id }), "5x", id);
  }
  for (const id of ["claude-opus-5", "claude-sonnet-5", "claude-fable-5", "claude-opus-5-20260401", "claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-haiku-latest", "gpt-5.5", "my-gateway-alias"]) {
    assert.equal(resolveAnthropicRequestRules({ modelId: id }), "earlier", id);
  }
  // Amazon Bedrock and Google Vertex AI id forms (specs/cloud-provider-credentials.md).
  for (const id of ["anthropic.claude-opus-5-5-v1:0", "us.anthropic.claude-opus-5-5-v1:0", "global.anthropic.claude-sonnet-5-5-v1:0", "claude-opus-5-5@20260922", "claude-mythos-5-1@20260901", "arn:aws:bedrock:us-east-1:111122223333:inference-profile/us.anthropic.claude-opus-5-5-v1:0"]) {
    assert.equal(resolveAnthropicRequestRules({ modelId: id }), "5x", id);
  }
  for (const id of ["anthropic.claude-opus-5-20260401-v1:0", "claude-opus-5@20260401", "anthropic.claude-opus-4-8-v1:0", "claude-sonnet-4-6@20260101", "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/a1b2c3d4e5f6"]) {
    assert.equal(resolveAnthropicRequestRules({ modelId: id }), "earlier", id);
  }
  // A model on this Mac or the local network is a local model, whatever its name says.
  assert.equal(resolveAnthropicRequestRules({ modelId: "hf.co/someone/claude-sonnet-5-1-distill:Q4_K_M", localEndpoint: true }), "earlier");
  assert.equal(resolveAnthropicRequestRules({ modelId: "claude-opus-5-5", localEndpoint: true, preference: "5x" }), "5x");
  assert.equal(resolveAnthropicRequestRules({ modelId: "my-gateway-alias", preference: "5x" }), "5x");
  assert.equal(resolveAnthropicRequestRules({ modelId: "claude-opus-5-5", preference: "earlier" }), "earlier");
  assert.equal(resolveAnthropicRequestRules({ modelId: "claude-opus-5-5", preference: "auto" }), "5x");
});

test("a local model named after Claude gets no forced-tool fallback", async () => {
  resetServer({ toolCall: { name: "decide", input: { verdict: "yes" } } });
  const distill = createModel("hf.co/someone/claude-sonnet-5-1-distill:Q4_K_M", "high", { endpoint: "local" });
  await distill.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: { type: "tool", toolName: "decide" } } as never);
  assert.deepEqual(bodies()[0]!.tool_choice, { type: "tool", name: "decide" });
  assert.doesNotMatch(JSON.stringify(bodies()[0]!.messages), /Respond only by calling/);
});

test("the builtin rules cover Bedrock and Vertex id forms, and Sonnet 5.5 takes mid-conversation system messages", () => {
  const resolved = (modelId: string) =>
    rules.resolve({ providerId: "p", modelId, apiType: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1" }).toJSON() as {
      properties: { supportsMidConversationSystem?: boolean };
      optionSpecs: { reasoningLevel: { values: string[]; map: string } };
    };
  for (const id of ["claude-sonnet-5-5", "claude-sonnet-5-5@20260928", "us.anthropic.claude-sonnet-5-5-v1:0"]) {
    assert.deepEqual(resolved(id).optionSpecs.reasoningLevel.values, ["disabled", "low", "medium", "high", "xhigh", "max"], id);
    assert.match(resolved(id).optionSpecs.reasoningLevel.map, /between_tools/u, id);
    assert.equal(resolved(id).properties.supportsMidConversationSystem, true, id);
  }
  for (const id of ["claude-mythos-5-1@20260901", "anthropic.claude-fable-5-1-v1:0", "claude-opus-5-5@20260922"]) {
    assert.deepEqual(resolved(id).optionSpecs.reasoningLevel.values, ["low", "medium", "high", "xhigh", "max"], id);
    assert.equal(resolved(id).properties.supportsMidConversationSystem, true, id);
  }
  assert.notEqual(resolved("claude-sonnet-5").properties.supportsMidConversationSystem, true, "Sonnet 5 does not take them");
});

// ---------------------------------------------------------------- forced tool choice

test("a forced tool is sent as auto with an instruction, and the result names the instruction", async () => {
  resetServer({ toolCall: { name: "decide", input: { verdict: "yes" } } });
  const model = createModel("claude-opus-5-5", "high");
  const result = await model.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: { type: "tool", toolName: "decide" } } as never);
  assert.equal(requests.length, 1);
  assert.deepEqual(bodies()[0]!.tool_choice, { type: "auto" });
  assert.match(JSON.stringify(bodies()[0]!.messages), /Respond only by calling the `decide` tool/);
  assert.deepEqual(result.toolCalls?.map((call) => call.name), ["decide"]);
  assert.deepEqual(result.appendedMessages, [{ role: "user", content: "Respond only by calling the `decide` tool. Do not answer in plain text." }]);
});

test("a forced tool the model ignores is retried once, visibly, then fails with an English error", async () => {
  warnings.length = 0;
  resetServer({ text: "I think yes." }, { toolCall: { name: "decide", input: { verdict: "yes" } } });
  const model = createModel("claude-sonnet-5-5", "high");
  const ok = await turn(model, [SYSTEM, { role: "user", content: "Decide." }], { tools: [DECIDE_TOOL], toolChoice: "required" });
  assert.equal(ok.failure, undefined);
  assert.equal(requests.length, 2, "exactly one retry");
  assert.ok(bodies().every((body) => (body.tool_choice as Json).type === "auto"));
  const retryText = JSON.stringify(bodies()[1]!.messages);
  assert.match(retryText, /Respond only by calling the `decide` tool now; a reply without that tool call cannot be used\./);
  assert.doesNotMatch(retryText, /previous reply|I think yes/, "the retry neither shows nor mentions the first reply");
  assert.deepEqual(ok.toolCalls.map((call) => call.name), ["decide"]);
  assert.equal(ok.text, "", "the ignored first reply never reaches the conversation");
  assert.equal(ok.usage?.inputTokens, 20, "both attempts are counted");
  assert.match(JSON.stringify(ok.finish?.appendedMessages), /now; a reply without that tool call/);
  assert.equal(warnings.filter((entry) => /retrying once/.test(entry.message)).length, 1);

  resetServer({ text: "No." }, { text: "Still no." });
  await assert.rejects(
    model.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: { type: "tool", toolName: "decide" } } as never),
    /did not call the required tool `decide`, even after one retry\. This model does not accept forced tool use \(tool_choice\)/,
  );
  assert.equal(requests.length, 2, "no further retries");
});

test("Claude Mythos 5.1 gets the forced-tool fallback but no history binding", async () => {
  resetServer({ toolCall: { name: "decide", input: { verdict: "yes" } } }, { text: "One." }, { text: "Two." });
  const mythos = createModel("claude-mythos-5-1", "high");
  await mythos.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: "required" } as never);
  assert.deepEqual(bodies()[0]!.tool_choice, { type: "auto" });
  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(mythos, [SYSTEM, user1]);
  for (const block of first.assistant.content as Json[]) {
    if (block.type === "reasoning") assert.equal((block.providerOptions as Json).orvlet, undefined, "no prefix is recorded");
  }
  const edited = await turn(mythos, [SYSTEM, { role: "user", content: "Edited" }, first.assistant, { role: "user", content: "Two" }]);
  assert.equal(edited.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[2]!), 1, "Mythos 5.1 runs no prefix check, so nothing is removed");
});

// ---------------------------------------------------------------- thinking configuration

test("thinking maps to adaptive with effort; Sonnet 5.5's disabled level is between_tools", async () => {
  resetServer({ text: "a" }, { text: "b" }, { text: "c" });
  await turn(createModel("claude-opus-5-5", "low"), [SYSTEM, { role: "user", content: "Hi" }]);
  assert.deepEqual(bodies()[0]!.thinking, { type: "adaptive" });
  assert.deepEqual(bodies()[0]!.output_config, { effort: "low" });
  await turn(createModel("claude-sonnet-5-5", "disabled"), [SYSTEM, { role: "user", content: "Hi" }]);
  assert.deepEqual(bodies()[1]!.thinking, { type: "between_tools" });
  assert.equal(bodies()[1]!.output_config, undefined);
  await turn(createModel("claude-fable-5-1", "max"), [SYSTEM, { role: "user", content: "Hi" }]);
  assert.deepEqual(bodies()[2]!.thinking, { type: "adaptive" });
  assert.deepEqual(bodies()[2]!.output_config, { effort: "max" });
  for (const body of bodies()) assert.ok(!["enabled", "disabled"].includes(String((body.thinking as Json | undefined)?.type)));
});

test("a personal map that sends thinking enabled or disabled is corrected before sending", async () => {
  assert.deepEqual(repairAnthropic5xBody({ thinking: { type: "disabled" }, tool_choice: { type: "any", disable_parallel_tool_use: true } }).body, { tool_choice: { type: "auto", disable_parallel_tool_use: true } });
  resetServer({ text: "ok" });
  const model = createModel("claude-opus-5-5", "disabled", { reasoningValues: ["disabled"] });
  // The catalog's map has no disabled branch for Opus 5.5; use a personal map written for earlier models.
  const personal = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig(), api: new ProviderApiConfig({ type: "anthropic-messages", baseUrl: ENDPOINT_BASE_URL.gateway(), headers: { "x-api-key": "fixture-key-for-the-fake-server" } }) }));
  if (!personal.ok) throw new Error("provider");
  const config = rules.resolve({ providerId: "p", modelId: "claude-opus-5-5", apiType: "anthropic-messages", baseUrl: ENDPOINT_BASE_URL.gateway() }).toJSON() as Json;
  const adapter = new AiSdkModelAdapter({ env: {}, logger, transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const withMap = adapter.createModel({
    providerId: "p",
    modelId: "claude-opus-5-5",
    providerConfig: personal.config,
    modelConfig: { ...config, optionSpecs: { maxOutputTokens: { max: 4096, map: "{'max_tokens': maxOutputTokens}" }, reasoningLevel: { values: ["disabled"], map: '{"thinking": {"type": "disabled"}}' } } } as never,
    options: { maxOutputTokens: 256, reasoningLevel: "disabled" },
  });
  assert.ok(model);
  const result = await turn(withMap, [SYSTEM, { role: "user", content: "Hi" }]);
  assert.equal(result.failure, undefined);
  assert.equal(bodies()[0]!.thinking, undefined);
});

// ---------------------------------------------------------------- replayed thinking: API drop

test("on the Claude API the API drops changed thinking (drop_block) and Orvlet removes nothing", async () => {
  resetServer({ text: "One." }, { text: "After edit." });
  const opus = createModel("claude-opus-5-5", "high", { endpoint: "claude-api" });
  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(opus, [SYSTEM, user1]);
  assert.equal(first.failure, undefined);
  assert.match(betasOf(requests[0]!), /thinking-binding-controls-2026-08-01/);
  assert.deepEqual(bodies()[0]!.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  const edited = await turn(opus, [SYSTEM, { role: "user", content: "Question one, edited" }, first.assistant, { role: "user", content: "Two" }]);
  assert.equal(edited.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 1, "the block is passed back as returned");
  assert.equal(requests[1]!.dropped, 1, "the API dropped it");
  // Under the beta the API reports what it did (input_transformations): nothing on the first
  // request, the dropped block on the edited one.
  assert.deepEqual(requests[0]!.transformations, []);
  assert.deepEqual(requests[1]!.transformations, [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }]);
});

test("with between_tools on the Claude API, Orvlet checks replayed thinking itself", async () => {
  resetServer({ text: "One." }, { text: "After edit." });
  const sonnet = createModel("claude-sonnet-5-5", "disabled", { endpoint: "claude-api" });
  const first = await turn(sonnet, [SYSTEM, { role: "user", content: "Question one" }]);
  assert.deepEqual(bodies()[0]!.thinking, { type: "between_tools" }, "no block_binding with between_tools");
  assert.doesNotMatch(betasOf(requests[0]!), /thinking-binding-controls/);
  const edited = await turn(sonnet, [SYSTEM, { role: "user", content: "Edited" }, first.assistant, { role: "user", content: "Two" }]);
  assert.equal(edited.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 0);
});

// ---------------------------------------------------------------- replayed thinking: client check

test("on a gateway, thinking is replayed on an unchanged history, including a tool loop and a plain rewind", async () => {
  resetServer({ toolCall: { name: "Read", input: { file_path: "/a" } } }, { text: "Read it." }, { text: "Second." }, { text: "Third." });
  const model = createModel("claude-opus-5-5", "high");
  const user1: Message = { role: "user", content: "Read /a" };
  const first = await turn(model, [SYSTEM, user1], { tools: [READ_TOOL] });
  assert.equal(first.failure, undefined);
  assert.doesNotMatch(betasOf(requests[0]!), /thinking-binding-controls/, "a gateway never gets the beta controls");
  assert.deepEqual(bodies()[0]!.thinking, { type: "adaptive" });
  const toolResult: Message = { role: "tool", content: [{ type: "text", text: "contents" }], toolCallId: first.toolCalls[0]!.id, toolName: "Read" };
  const second = await turn(model, [SYSTEM, user1, first.assistant, toolResult], { tools: [READ_TOOL] });
  assert.equal(second.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 1, "the tool loop replays its thinking");
  const history = [SYSTEM, user1, first.assistant, toolResult, second.assistant];
  const third = await turn(model, [...history, { role: "user", content: "More" }], { tools: [READ_TOOL] });
  assert.equal(third.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[2]!), 2);
  const rewound = await turn(model, [...history, { role: "user", content: "Something else" }], { tools: [READ_TOOL] });
  assert.equal(rewound.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[3]!), 2);
});

test("on a gateway, thinking is removed after compaction, an edit and a changed system prompt", async () => {
  resetServer({ text: "One." }, { text: "Two." });
  const opus = createModel("claude-opus-5-5", "high");
  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(opus, [SYSTEM, user1]);
  const user2: Message = { role: "user", content: "Question two" };
  const second = await turn(opus, [SYSTEM, user1, first.assistant, user2]);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 1);

  resetServer({ text: "After compaction." });
  const compacted = await turn(opus, [SYSTEM, { role: "user", content: "Summary: asked question one." }, second.assistant, { role: "user", content: "Question three" }]);
  assert.equal(compacted.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[0]!), 0);

  resetServer({ text: "After edit." });
  const edited = await turn(opus, [SYSTEM, { role: "user", content: "Question one, edited" }, first.assistant, user2]);
  assert.equal(edited.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[0]!), 0);

  resetServer({ text: "New system." });
  const system = await turn(opus, [{ role: "system", content: "Be very brief." }, user1, first.assistant, user2]);
  assert.equal(system.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[0]!), 0);
});

test("across a model switch thinking is passed back and the API drops what the model cannot read", async () => {
  resetServer({ text: "One." }, { text: "Switched." }, { text: "Back." });
  const opus = createModel("claude-opus-5-5", "high");
  const user1: Message = { role: "user", content: "Question one" };
  const user2: Message = { role: "user", content: "Question two" };
  const first = await turn(opus, [SYSTEM, user1]);
  const sonnet = createModel("claude-sonnet-5-5", "high");
  const switched = await turn(sonnet, [SYSTEM, user1, first.assistant, user2]);
  assert.equal(switched.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 1, "Opus 5.5's block is kept for the API to drop");
  const back = await turn(opus, [SYSTEM, user1, first.assistant, user2, switched.assistant, { role: "user", content: "Back to Opus" }]);
  assert.equal(back.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[2]!), 2, "returning to Opus 5.5 replays its own thinking again");
});

test("thinking replayed without a recorded prefix (an earlier build) is removed on a gateway", async () => {
  resetServer({ text: "One." }, { text: "Two." });
  const opus = createModel("claude-opus-5-5", "high");
  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(opus, [SYSTEM, user1]);
  const legacy = structuredClone(first.assistant) as Message;
  for (const block of legacy.content as Json[]) {
    if (block.type === "reasoning") delete (block.providerOptions as Json).orvlet;
  }
  const second = await turn(opus, [SYSTEM, user1, legacy, { role: "user", content: "Two" }]);
  assert.equal(second.failure, undefined);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 0);
});

test("the prefix digest ignores the order of the tools", () => {
  const messages = [{ role: "user", content: "Hi" }] as never;
  const other = { name: "Write", description: "Writes a file.", inputSchema: { type: "object" } };
  const one = projectBoundThinking(messages, [READ_TOOL, other] as never, { strip: false });
  const two = projectBoundThinking(messages, [other, READ_TOOL] as never, { strip: false });
  assert.equal(one.prefixDigest, two.prefixDigest);
  const changed = projectBoundThinking(messages, [READ_TOOL] as never, { strip: false });
  assert.notEqual(one.prefixDigest, changed.prefixDigest);
});

// ---------------------------------------------------------------- deferred tools

test("on the Claude API deferred tools are declared with defer_loading and activated with tool_addition", async () => {
  resetServer({ text: "Using it." });
  const opus = createModel("claude-opus-5-5", "high", { endpoint: "claude-api" });
  assert.equal(opus.deferredToolActivation, true);
  assert.notEqual(createModel("claude-opus-5-5", "high").deferredToolActivation, true, "not on a gateway");
  const deferred = { name: "mcp__jira__create_issue", description: "Create a Jira issue.", inputSchema: { type: "object", properties: {} }, deferLoading: true };
  const result = await turn(
    opus,
    [
      SYSTEM,
      { role: "user", content: "Create an issue" },
      { role: "system", content: formatToolAdditionMarker(["mcp__jira__create_issue"]) },
    ],
    { tools: [READ_TOOL, deferred] },
  );
  assert.equal(result.failure, undefined);
  const body = bodies()[0]!;
  const tools = body.tools as Json[];
  assert.equal(tools.find((tool) => tool.name === "mcp__jira__create_issue")?.defer_loading, true);
  assert.equal(tools.find((tool) => tool.name === "Read")?.defer_loading, undefined);
  assert.match(betasOf(requests[0]!), /mid-conversation-tool-changes-2026-07-01/, JSON.stringify(bodies()[0]!.messages));
  const system = (body.messages as Json[]).find((message) => message.role === "system");
  assert.deepEqual(system?.content, [{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__jira__create_issue" } }]);
  assert.doesNotMatch(JSON.stringify(body), /orvlet-tool-addition/, "the marker never reaches the model as text");
});

// ---------------------------------------------------------------- earlier models and the override

test("Claude 4.x requests are unchanged: forced tool choice, thinking disabled and replayed thinking", async () => {
  resetServer({ toolCall: { name: "decide", input: { verdict: "no" } } }, { text: "One." }, { text: "Two." });
  // The catalog declares no levels for Opus 4.8; a personal list uses the generic Anthropic map.
  const opus48 = createModel("claude-opus-4-8", "disabled", { reasoningValues: ["disabled", "high"], endpoint: "claude-api" });
  const decided = await opus48.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: { type: "tool", toolName: "decide" } } as never);
  assert.deepEqual(bodies()[0]!.tool_choice, { type: "tool", name: "decide" });
  assert.deepEqual(bodies()[0]!.thinking, { type: "disabled" });
  assert.doesNotMatch(betasOf(requests[0]!), /thinking-binding-controls|mid-conversation-tool-changes/);
  assert.doesNotMatch(JSON.stringify(bodies()[0]!.messages), /Respond only by calling/);
  assert.deepEqual(decided.toolCalls?.map((call) => call.name), ["decide"]);
  assert.equal(decided.appendedMessages, undefined);

  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(createModel("claude-opus-4-8", "high", { reasoningValues: ["disabled", "high"] }), [SYSTEM, user1]);
  assert.deepEqual(bodies()[1]!.thinking, { type: "adaptive" });
  for (const block of first.assistant.content as Json[]) {
    if (block.type === "reasoning") assert.equal((block.providerOptions as Json).orvlet, undefined, "no prefix is recorded for 4.x models");
  }
  await turn(createModel("claude-opus-4-8", "default"), [SYSTEM, { role: "user", content: "Edited" }, first.assistant, { role: "user", content: "Two" }]);
  assert.equal(thinkingBlocksSent(bodies()[2]!), 1);
});

test("the setting overrides the Auto rule in both directions", async () => {
  resetServer({ toolCall: { name: "decide", input: { verdict: "yes" } } });
  const alias = createModel("my-gateway-alias", "default", { personal: { anthropicRequestRules: "5x" } });
  await alias.generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: "required" } as never);
  assert.deepEqual(bodies()[0]!.tool_choice, { type: "auto" });

  resetServer();
  const earlier = createModel("claude-opus-5-5", "high", { personal: { anthropicRequestRules: "earlier" } });
  const failure = await earlier
    .generateText({ messages: [SYSTEM, { role: "user", content: "Decide." }], tools: [DECIDE_TOOL], toolChoice: { type: "tool", toolName: "decide" } } as never)
    .then(() => undefined, (error: unknown) => error);
  assert.ok(failure, "the fake API rejected the forced choice");
  assert.equal(requests.length, 1, "a rejected request is not retried");
  assert.match(
    (failure as Error).message,
    /The model rejected forced tool use \(tool_choice "any" or "tool"\)\. Set Anthropic request rules to Claude 5\.x for this model in Settings → Models/,
  );
});

test("the 400 texts for thinking settings and changed history name the setting", () => {
  const apiError = (message: string) =>
    Object.assign(new Error(message), { statusCode: 400, responseBody: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }) });
  const disabled = classifyModelFailure(apiError('"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.'));
  assert.match(disabled.message, /rejected the thinking setting "disabled" \(thinking\.type\)\. Set Anthropic request rules to Claude 5\.x/);
  assert.equal(disabled.retryable, false);
  const between = classifyModelFailure(apiError('"thinking.type.between_tools" is not supported for this model.'));
  assert.match(between.message, /rejected thinking type "between_tools" \(the disabled reasoning level\)/);
  const bound = classifyModelFailure(apiError("messages.2.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation."));
  assert.match(bound.message, /because the history changed \(compaction, rewind, an edit or a model switch\)\. Set Anthropic request rules to Claude 5\.x/);
  const other = classifyModelFailure(apiError("max_tokens: must be positive"));
  assert.equal(other.message, "Provider rejected the model request.");
});

test("rules off: a 5.x model set to earlier rules that replays changed thinking gets one repair retry", async () => {
  resetServer({ text: "One." }, { text: "Two." });
  const earlier = createModel("claude-opus-5-5", "high", { personal: { anthropicRequestRules: "earlier" } });
  const user1: Message = { role: "user", content: "Question one" };
  const first = await turn(earlier, [SYSTEM, user1]);
  resetServer({ text: "Repaired." });
  const edited = await turn(earlier, [SYSTEM, { role: "user", content: "Edited" }, first.assistant, { role: "user", content: "Two" }]);
  assert.equal(edited.failure, undefined, "the documented 5.x wording triggers the one-time signature repair");
  assert.equal(requests.length, 2);
  assert.equal(thinkingBlocksSent(bodies()[0]!), 1);
  assert.equal(thinkingBlocksSent(bodies()[1]!), 0);
});
