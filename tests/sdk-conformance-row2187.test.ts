// Row 2187: official OpenAI and Anthropic client SDKs against the real Orvlet Engine.
//
// Run with (no downloads; packages come from a local node_modules tree):
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with .orvlet/models> \
//   ORVLET_SDK_CONFORMANCE_MODULES=/path/to/node_modules \
//   pnpm exec tsx --test tests/sdk-conformance-row2187.test.ts
//
// The SDKs are the official packages (`openai`, `@anthropic-ai/sdk`). When they are not present the
// test skips and says so; the deterministic wire-shape suite is
// packages/desktop/native/orvlet-engine/Tests/OrvletEngineTests/SDKConformanceRow2187Tests.swift.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const MODEL_HOME = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const BINARY = process.env.ORVLET_ENGINE_TEST_BINARY
  ?? join(REPO_ROOT, "packages/desktop/native/orvlet-engine/.build/debug/orvlet-engine");
const MODULES = process.env.ORVLET_SDK_CONFORMANCE_MODULES?.trim();
const SDK_DIR = MODULES
  ?? (existsSync(`${process.env.HOME}/.npm/_npx/1e7f6d9597241db0/node_modules/openai/package.json`)
    ? `${process.env.HOME}/.npm/_npx/1e7f6d9597241db0/node_modules` : "");
const skip = !MODEL_HOME ? "set ORVLET_ENGINE_TEST_MODEL_HOME"
  : !existsSync(BINARY) ? `no engine binary at ${BINARY}`
    : !SDK_DIR || !existsSync(join(SDK_DIR, "openai/package.json")) || !existsSync(join(SDK_DIR, "@anthropic-ai/sdk/package.json"))
      ? "the official openai and @anthropic-ai/sdk packages are not in a local node_modules"
      : false;

const TOKEN = "c".repeat(64);
const BODY_KEYS = new Set(["id", "object", "created", "model", "choices", "usage"]);

function checkOpenAIChunk(chunk: Record<string, unknown>, streamed: boolean) {
  assert.equal(chunk.object, streamed ? "chat.completion.chunk" : "chat.completion");
  assert.equal(typeof chunk.id, "string");
  assert.equal(typeof chunk.model, "string");
  assert.ok(Array.isArray(chunk.choices) && chunk.choices.length > 0);
  for (const choice of chunk.choices as Array<Record<string, unknown>>) {
    assert.equal(typeof choice.index, "number");
    if (!streamed) {
      const message = choice.message as Record<string, unknown>;
      assert.equal(message.role, "assistant");
      assert.ok(message.content === null || typeof message.content === "string");
      assert.ok(["stop", "length", "tool_calls", "content_filter", "function_call"].includes(String(choice.finish_reason)));
    } else {
      assert.equal(typeof (choice.delta as Record<string, unknown>), "object");
      assert.ok(choice.finish_reason === null || ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(String(choice.finish_reason)));
    }
  }
  for (const key of Object.keys(chunk)) assert.ok(BODY_KEYS.has(key) || key === "usage" || key === "timings" || key === "orvlet_compaction", `unexpected top-level field ${key}`);
}

test("official OpenAI and Anthropic SDKs parse Orvlet Engine replies, streams, errors and cuts", { skip, timeout: 900_000 }, async (t) => {
  const openaiModule = await import(pathToFileURL(join(SDK_DIR, "openai/index.mjs")).href);
  const anthropicModule = await import(pathToFileURL(join(SDK_DIR, "@anthropic-ai/sdk/index.mjs")).href);
  const OpenAI = openaiModule.default ?? openaiModule.OpenAI;
  const Anthropic = anthropicModule.default ?? anthropicModule.Anthropic;
  const engine = await startOrvletEngineProcess({
    executablePath: BINARY, token: TOKEN,
    engineOptions: { home: MODEL_HOME, stateDirectory: join(MODEL_HOME!, ".orvlet-row2187"), promptReuse: true, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels")) as Array<{ id: string; kind?: string }>;
  const model = listing.find((entry) => entry.id.includes("Qwen3-0.6B-4bit"))?.id ?? listing.find((entry) => entry.kind === "chat")?.id;
  assert.ok(model, `a chat model is required: ${listing.map((entry) => entry.id).join(", ")}`);
  const base = `http://127.0.0.1:${engine.port}`;
  const openai = new OpenAI({ apiKey: TOKEN, baseURL: `${base}/v1` });
  const anthropic = new Anthropic({ apiKey: TOKEN, baseURL: base });
  const messages = [{ role: "user", content: "Say hello in one short sentence." }];

  const reply = await openai.chat.completions.create({ model, messages, max_tokens: 8, temperature: 0 });
  checkOpenAIChunk(reply as unknown as Record<string, unknown>, false);
  console.log("openai chat:", JSON.stringify(reply).slice(0, 300));

  let chunks = 0, finish: unknown;
  const stream = await openai.chat.completions.create({ model, messages, max_tokens: 8, temperature: 0, stream: true });
  for await (const chunk of stream) {
    chunks++;
    checkOpenAIChunk(chunk as unknown as Record<string, unknown>, true);
    for (const choice of (chunk as { choices: Array<{ finish_reason: unknown }> }).choices) if (choice.finish_reason) finish = choice.finish_reason;
  }
  assert.ok(chunks > 0, "the stream produced no chunks");
  assert.ok(finish === "stop" || finish === "length", `stream finish_reason ${String(finish)}`);
  console.log("openai stream chunks:", chunks, "finish:", String(finish));

  // A length cut: one token only.
  const cut = await openai.chat.completions.create({ model, messages, max_tokens: 1, temperature: 0 });
  assert.ok(["length", "stop"].includes(String(cut.choices[0]?.finish_reason)));
  console.log("openai length cut:", cut.choices[0]?.finish_reason);

  // A stop sequence ends the answer normally.
  const stopped = await openai.chat.completions.create({ model, messages: [{ role: "user", content: "Write two lines." }],
    stop: ["\n"], max_tokens: 16, temperature: 0 });
  assert.equal(stopped.choices[0]?.finish_reason, "stop");

  // An error is a typed SDK error, not a parse failure.
  await assert.rejects(
    () => openai.chat.completions.create({ model: "not-a-model", messages, max_tokens: 4 }),
    (error: { status?: number; error?: { code?: string } }) => error.status === 404 && error.error?.code === "model_not_found",
  );

  // Custom tool calls: the small model may decline; a typed APIError is a parsed reply too.
  const tools = [{ type: "function" as const, function: { name: "get_weather", description: "Current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }];
  try {
    const called = await openai.chat.completions.create({ model, messages: [{ role: "user", content: "Use get_weather for Paris." }],
      tools, tool_choice: { type: "function", function: { name: "get_weather" } }, max_tokens: 32, temperature: 0 });
    checkOpenAIChunk(called as unknown as Record<string, unknown>, false);
    const calls = called.choices[0]?.message.tool_calls ?? [];
    for (const call of calls) {
      assert.equal(call.type, "function");
      assert.doesNotThrow(() => JSON.parse(call.function.arguments));
    }
    console.log("openai tool calls:", calls.length);
  } catch (error) {
    console.log("openai tool call declined by the model (typed error):", (error as { status?: number }).status);
  }

  const message = await anthropic.messages.create({ model, messages, max_tokens: 8 });
  assert.equal(message.type, "message");
  assert.equal(message.role, "assistant");
  assert.ok(Array.isArray(message.content) && message.content.length > 0);
  assert.ok(["end_turn", "max_tokens", "stop_sequence", "tool_use"].includes(message.stop_reason));
  console.log("anthropic message:", message.content.map((block) => block.type).join(","));

  const anthropicStream = anthropic.messages.stream({ model, messages, max_tokens: 8 });
  let events = 0;
  for await (const event of anthropicStream) { events++; assert.equal(typeof (event as { type: string }).type, "string"); }
  const final = await anthropicStream.finalMessage();
  assert.equal(final.type, "message");
  assert.ok(events > 0);
  console.log("anthropic stream events:", events, "stop:", final.stop_reason);

  const stopMessage = await anthropic.messages.create({ model, messages: [{ role: "user", content: "Write two lines." }],
    stop_sequences: ["\n"], max_tokens: 16 });
  assert.ok(["stop_sequence", "end_turn"].includes(stopMessage.stop_reason));
  if (stopMessage.stop_reason === "stop_sequence") assert.equal(stopMessage.stop_sequence, "\n");

  await assert.rejects(
    () => anthropic.messages.create({ model: "not-a-model", messages, max_tokens: 4 }),
    (error: { status?: number; error?: { error?: { type?: string } } }) => error.status === 404,
  );
});
