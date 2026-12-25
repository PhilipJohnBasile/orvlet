// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-stateless-reasoning-row1537.test.ts
// Ledger row 1537, specs/openai-responses-stateless-reasoning.md, through the real model adapter
// with a recording transport in place of the network:
// - a recorded OpenAI stream (test/fixtures/openai-responses-reasoning/openai-reasoning-summary.stream.sse:
//   reasoning summary, encrypted content, function call) is read with Response storage Off;
// - the reasoning item is stored as the Local Host stores it (a reasoning part's metadata in the
//   session database), the database is closed and reopened, and the history is rebuilt the way the
//   runtime rebuilds it;
// - the next request (the tool round trip) carries `store: false` and the same reasoning item
//   (id, final encrypted_content, summary) before its function_call and function_call_output;
// - another model, provider, endpoint or credential, a key pool, an item without a recorded binding
//   and an item cut off before `response.output_item.done` are not replayed, and the removal is logged;
// - without the option nothing changes (stored reasoning is not referenced);
// - a provider refusal of a replayed item fails visibly, once, with no hidden retry.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  runWithModelInvocationContext,
  type Logger,
  type ModelInputMessage,
  type ModelReasoningContentBlock,
  type ModelStreamEvent,
  type ProjectId,
  type SessionId,
} from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "@orvlet/provider";
import { assistantReasoningFromParts } from "../../core/src/agent/session-history-projection.ts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

const FIXTURE = await readFile(new URL("./fixtures/openai-responses-reasoning/openai-reasoning-summary.stream.sse", import.meta.url), "utf8");
const MODEL = "gpt-5.1-codex-max";
const BASE = "https://api.example.invalid/v1";
const KEY = "synthetic-row1537-key";
const TOOLS = [
  {
    name: "calculator",
    description: "Arithmetic.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" }, op: { type: "string", enum: ["add", "subtract", "multiply", "divide"] } },
      required: ["a", "b", "op"],
      additionalProperties: false,
    },
  },
];

/** The final reasoning item of the fixture, read from its own `response.output_item.done` event. */
const DONE_REASONING = FIXTURE.split("\n")
  .filter((line) => line.startsWith("data: "))
  .map((line) => JSON.parse(line.slice(6)) as { type: string; item?: Record<string, unknown> })
  .find((event) => event.type === "response.output_item.done" && event.item?.type === "reasoning")!.item!;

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

interface Target {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly keyPool?: boolean;
  readonly stateless?: boolean;
}

function adapterFor(target: Target, reply: () => Response) {
  const requests: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const push = (_message: string, details?: Record<string, unknown>) => logs.push(details ?? {});
  const logger = { info: push, warn: push, error: push, debug: () => undefined, child: () => logger } as unknown as Logger;
  const apiKey = target.apiKey ?? KEY;
  const config = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({
        apiKey,
        ...(target.keyPool ? { keyPool: { strategy: "fill-first", keys: [{ id: "k-0123456789ab", apiKey: `${apiKey}-2` }] } } : {}),
      } as never),
      api: new ProviderApiConfig({
        type: "openai-responses",
        baseUrl: target.baseUrl ?? BASE,
        ...(target.stateless === false ? {} : { requestOptions: { responseStorage: "off" } }),
      }),
    }),
  );
  if (!config.ok) throw new Error(JSON.stringify(config.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    logger,
    transport: (async (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return reply();
    }) as typeof globalThis.fetch,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  const model = adapter.createModel({
    providerId: target.providerId ?? "openai-a",
    modelId: target.modelId ?? MODEL,
    providerConfig: config.config,
    modelConfig: modelConfig(),
    options: { maxOutputTokens: 64, reasoningLevel: "high" },
  });
  return { model, requests, logs };
}

async function stream(model: ReturnType<typeof adapterFor>["model"], messages: ModelInputMessage[], signal?: AbortSignal) {
  const events: ModelStreamEvent[] = [];
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: "ses_row1537" } }, async () => {
    try {
      for await (const event of model.streamText({ messages, tools: TOOLS, ...(signal ? { abortSignal: signal } : {}) } as never)) events.push(event);
    } catch (caught) {
      error = caught;
    }
  });
  return { events, error };
}

/** The runtime's accumulation of streamed reasoning (core/src/runtime/methods/model-stream-request.ts). */
function reasoningBlocks(events: readonly ModelStreamEvent[]): ModelReasoningContentBlock[] {
  const blocks: ModelReasoningContentBlock[] = [];
  const byId = new Map<string, ModelReasoningContentBlock>();
  for (const event of events) {
    if (event.type !== "reasoning_start" && event.type !== "reasoning_delta" && event.type !== "reasoning_end") continue;
    const id = (event as { id?: string }).id ?? "default";
    let block = byId.get(id);
    if (!block) {
      block = { type: "reasoning", text: "", providerOptions: event.providerMetadata };
      byId.set(id, block);
      blocks.push(block);
    }
    if (event.type === "reasoning_delta") block.text += (event as { text: string }).text;
    if (event.providerMetadata) block.providerOptions = event.providerMetadata;
  }
  return blocks;
}

const sseReply = (body: string) => () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
const finalReply = sseReply(
  [
    { type: "response.created", sequence_number: 0, response: { id: "resp_2", created_at: 1_765_552_700, model: MODEL } },
    { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_text.delta", sequence_number: 2, item_id: "msg_2", output_index: 0, content_index: 0, delta: "19 times 2 is 38." },
    { type: "response.output_item.done", sequence_number: 3, output_index: 0, item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "19 times 2 is 38.", annotations: [] }] } },
    { type: "response.completed", sequence_number: 4, response: { id: "resp_2", status: "completed", incomplete_details: null, usage: { input_tokens: 200, output_tokens: 9 } } },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join(""),
);

/** Turn 1 on the fixture, then the assistant step stored and reloaded through a reopened session database. */
async function turnOneThroughRestart() {
  const first = adapterFor({}, sseReply(FIXTURE));
  const run = await stream(first.model, [{ role: "user", content: "What is (12 + 7) * 2? Use the calculator." }]);
  assert.equal(run.error, undefined, String(run.error));
  const call = run.events.find((event) => event.type === "tool_call") as Extract<ModelStreamEvent, { type: "tool_call" }>;
  assert.equal(call.toolCall.id, "call_AB6AaRZ1FYZB2RwS6A5vbdqn");
  const blocks = reasoningBlocks(run.events);

  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1537-"));
  const dbPath = join(dir, "sessions.db");
  const sessionID = "ses_row1537" as SessionId;
  let store = new SqliteSessionStore({ dbPath });
  await store.createSession({ id: sessionID, projectID: "prj_1" as ProjectId, slug: "row1537", directory: dir, title: "row 1537", version: "test" });
  const now = Date.now();
  await store.saveMessage({ id: "msg_a", sessionID, role: "assistant", time: { created: now } } as never);
  for (const [index, block] of blocks.entries()) {
    // As model-step-result-commit.ts persists it: the block's provider options are the part's metadata.
    await store.savePart({ id: `prt_r${index}`, sessionID, messageID: "msg_a", type: "reasoning", text: block.text, metadata: block.providerOptions, time: { start: now, end: now } } as never);
  }
  store.close();
  store = new SqliteSessionStore({ dbPath });
  const [stored] = await store.messages({ sessionID });
  store.close();
  await rm(dir, { recursive: true, force: true });
  const reloaded = assistantReasoningFromParts(stored!.parts as never);
  assert.deepEqual(reloaded, blocks, "the reasoning parts survive the database reopen unchanged");
  const history: ModelInputMessage[] = [
    { role: "user", content: "What is (12 + 7) * 2? Use the calculator." },
    { role: "assistant", content: reloaded, toolCalls: [{ id: call.toolCall.id, name: call.toolCall.name, input: call.toolCall.input }], providerId: "openai-a" as never, modelId: MODEL as never },
    { role: "tool", toolCallId: call.toolCall.id, toolName: "calculator", content: "19" },
  ];
  return { history, firstRequest: first.requests[0]! };
}

const reasoningItems = (body: Record<string, unknown>) => (body.input as Array<Record<string, unknown>>).filter((item) => item.type === "reasoning");
const removals = (logs: readonly Record<string, unknown>[]) =>
  logs.filter((entry) => entry.event === "model.openai_reasoning.removed").flatMap((entry) => (entry.removed as Array<{ reason: string }>).map((item) => item.reason));

test("the reasoning item survives a restart and is replayed in order with store: false on the tool round trip", async () => {
  const { history, firstRequest } = await turnOneThroughRestart();
  assert.equal(firstRequest.store, false, "Response storage Off sends store: false");
  const next = adapterFor({}, finalReply);
  const run = await stream(next.model, history);
  assert.equal(run.error, undefined, String(run.error));
  const body = next.requests[0]!;
  assert.equal(body.store, false);
  assert.ok((body.include as string[] | undefined)?.includes("reasoning.encrypted_content"), "encrypted reasoning is asked for");
  const input = body.input as Array<Record<string, unknown>>;
  assert.deepEqual(input.map((item) => item.type ?? item.role), ["user", "reasoning", "function_call", "function_call_output"]);
  const [reasoning] = reasoningItems(body);
  assert.equal(reasoning!.id, DONE_REASONING.id);
  assert.equal(reasoning!.encrypted_content, DONE_REASONING.encrypted_content, "the final encrypted content, byte for byte");
  assert.deepEqual(reasoning!.summary, DONE_REASONING.summary, "the summary as the provider returned it");
  assert.equal(input[2]!.call_id, "call_AB6AaRZ1FYZB2RwS6A5vbdqn");
  assert.equal(input[3]!.call_id, "call_AB6AaRZ1FYZB2RwS6A5vbdqn");
  assert.deepEqual(removals(next.logs), []);
  // The reply's reasoning (none here) and text arrive as usual.
  assert.ok(run.events.some((event) => event.type === "text_delta"));
});

for (const [name, target, reason] of [
  ["another model of the same provider", { modelId: "gpt-5.1-codex-mini" }, "other-model"],
  ["another provider", { providerId: "openai-b" }, "other-provider"],
  ["the same provider at another endpoint", { baseUrl: "https://gateway.example.invalid/v1" }, "other-endpoint"],
  ["the same provider with another key", { apiKey: "synthetic-row1537-other-account" }, "other-credential"],
  ["a provider with a key pool", { keyPool: true }, "credential-pool"],
] as const) {
  test(`${name}: the reasoning item is not replayed; the tool call and its result are`, async () => {
    const { history } = await turnOneThroughRestart();
    const next = adapterFor(target, finalReply);
    const run = await stream(next.model, history);
    assert.equal(run.error, undefined, String(run.error));
    const input = next.requests[0]!.input as Array<Record<string, unknown>>;
    assert.deepEqual(input.map((item) => item.type ?? item.role), ["user", "function_call", "function_call_output"]);
    assert.ok(!JSON.stringify(input).includes(String(DONE_REASONING.encrypted_content)), "no encrypted content leaves for another binding");
    assert.deepEqual(removals(next.logs), [reason]);
  });
}

test("an item without a recorded binding (older history) is not replayed", async () => {
  const { history } = await turnOneThroughRestart();
  const assistant = history[1]!;
  const stripped = (assistant.content as ModelReasoningContentBlock[]).map((block) => {
    const { orvlet: _orvlet, ...rest } = block.providerOptions as Record<string, unknown>;
    return { ...block, providerOptions: rest };
  });
  const next = adapterFor({}, finalReply);
  await stream(next.model, [history[0]!, { ...assistant, content: stripped }, history[2]!]);
  assert.deepEqual(reasoningItems(next.requests[0]!), []);
  assert.deepEqual(removals(next.logs), ["unbound"]);
});

test("an item cut off before response.output_item.done (a cancelled stream) is never replayed", async () => {
  // The fixture up to the last summary delta: the reasoning item never finishes.
  const lines = FIXTURE.split("\n\n");
  const cut = lines.findIndex((chunk) => chunk.includes("response.reasoning_summary_text.done"));
  const partial = adapterFor({}, sseReply(`${lines.slice(0, cut).join("\n\n")}\n\n`));
  const run = await stream(partial.model, [{ role: "user", content: "What is (12 + 7) * 2?" }]);
  const blocks = reasoningBlocks(run.events);
  assert.ok(blocks.length > 0 && blocks.every((block) => (block.providerOptions as { openai?: { itemId?: string } }).openai?.itemId), "the partial item was recorded");
  const next = adapterFor({}, finalReply);
  await stream(next.model, [
    { role: "user", content: "What is (12 + 7) * 2?" },
    { role: "assistant", content: [...blocks, { type: "text", text: "Let me" }] },
    { role: "user", content: "Continue." },
  ]);
  assert.deepEqual(reasoningItems(next.requests[0]!), []);
  assert.deepEqual(removals(next.logs), ["incomplete"]);
});

test("without Response storage Off nothing changes: no store field, stored reasoning is not referenced", async () => {
  const { history } = await turnOneThroughRestart();
  const next = adapterFor({ stateless: false }, finalReply);
  await stream(next.model, history);
  const body = next.requests[0]!;
  assert.equal(body.store, undefined);
  assert.deepEqual(reasoningItems(body), []);
  assert.ok(!JSON.stringify(body).includes("item_reference"));
});

test("a provider refusal of the replayed item fails visibly, once, without retrying or rewriting history", async () => {
  const { history } = await turnOneThroughRestart();
  const refusal = () =>
    new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "The encrypted content for item rs_x could not be verified.", param: "input", code: null } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  const next = adapterFor({}, refusal);
  const run = await stream(next.model, history);
  assert.ok(run.error, "the request fails");
  assert.equal(next.requests.length, 1, "a 400 is not retried and the item is not silently stripped and re-sent");
  assert.equal(next.requests[0]!.store, false, "retention is unchanged");
});
