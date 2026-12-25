// Ledger row 1387 live gate (specs/anthropic-5x-compatibility.md "Verification"): Orvlet's real model
// adapter sends a forced-tool request, a no-thinking request and edited-history requests to the real
// Claude API and each must be accepted. Skipped unless one of these is set:
//
//   ORVLET_LIVE_ANTHROPIC_API_KEY=<key>   live run against https://api.anthropic.com (owner only)
//   ORVLET_ROW1387_REHEARSAL=1            offline rehearsal against the local fake server in
//                                         tests/support/anthropic5xFakeServer.ts (never live credit)
//
// Optional: ORVLET_LIVE_ANTHROPIC_MODEL (default claude-sonnet-5-5, the 5.x model with a
// no-up-front-thinking level), ORVLET_ROW1387_EVIDENCE (evidence JSON path).
// The key is read from the environment only, sent only to api.anthropic.com, and never written to
// the evidence file or the test output. Run with:
//   pnpm exec tsx --test tests/anthropic-5x-live-row-1387.test.ts
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
} from "../packages/provider/src/index.ts";
import { parseOrvletBuiltinModelConfigRules } from "../packages/provider/src/config/schema.ts";
import { resolveAnthropicRequestRules } from "../packages/shared/src/model-config.ts";
import { startFakeAnthropic5xServer, type FakeAnthropic5xServer } from "./support/anthropic5xFakeServer.ts";
import { summarizeAnthropicResponse, type ProxyTransformation } from "./support/anthropicRecordingProxy.ts";

type Json = Record<string, unknown>;
type Message = { role: string; content: unknown; toolCalls?: unknown[]; providerId?: string; modelId?: string };

const LIVE_KEY = process.env.ORVLET_LIVE_ANTHROPIC_API_KEY?.trim() ?? "";
const REHEARSAL = !LIVE_KEY && process.env.ORVLET_ROW1387_REHEARSAL === "1";
const ENABLED = Boolean(LIVE_KEY) || REHEARSAL;
const MODE = LIVE_KEY ? "live" : "rehearsal";
const MODEL_ID = process.env.ORVLET_LIVE_ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-5";
const API_ORIGIN = "https://api.anthropic.com";
const SKIP = ENABLED ? false : "set ORVLET_LIVE_ANTHROPIC_API_KEY (live) or ORVLET_ROW1387_REHEARSAL=1 (offline rehearsal)";
const EVIDENCE_PATH =
  process.env.ORVLET_ROW1387_EVIDENCE?.trim() || join(tmpdir(), `orvlet-row1387-${MODE}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

interface WireRecord {
  scenario: string;
  endpoint: "claude-api" | "gateway" | "raw-control";
  path: string;
  status: number;
  requestId: string | null;
  model: unknown;
  toolChoice: unknown;
  thinking: unknown;
  outputConfig: unknown;
  betas: string;
  messageRoles: string[];
  thinkingBlocksSent: number;
  /** `messages.<i>.content.<j>` of each thinking block sent. */
  thinkingPaths: string[];
  /** The response's `input_transformations` (reported only under the binding-controls beta). */
  inputTransformations: ProxyTransformation[] | null;
  appendedInstruction: boolean;
  error?: string;
}

const evidence = {
  row: 1387,
  mode: MODE,
  note: MODE === "live" ? "Requests sent to https://api.anthropic.com by Orvlet's model adapter." : "Rehearsal against the local fake server; no live acceptance credit.",
  model: MODEL_ID,
  autoRule: resolveAnthropicRequestRules({ modelId: MODEL_ID }),
  startedAt: new Date().toISOString(),
  finishedAt: "",
  requests: [] as WireRecord[],
  scenarios: {} as Record<string, Json>,
  warnings: [] as string[],
};

let fake: FakeAnthropic5xServer | undefined;
let scenario = "setup";

before(async () => {
  if (REHEARSAL) fake = await startFakeAnthropic5xServer();
});

after(async () => {
  fake?.close();
  if (!ENABLED) return;
  evidence.finishedAt = new Date().toISOString();
  const text = JSON.stringify(evidence, null, 2);
  if (LIVE_KEY) assert.ok(!text.includes(LIVE_KEY), "the API key never reaches the evidence file");
  await writeFile(EVIDENCE_PATH, `${text}\n`, { mode: 0o600 });
  process.stdout.write(`row 1387 ${MODE} evidence: ${EVIDENCE_PATH}\n`);
});

function thinkingPaths(body: Json | undefined): string[] {
  const messages = (body?.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
  return messages.flatMap((message, i) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? (message.content as Json[]).flatMap((block, j) => (block.type === "thinking" || block.type === "redacted_thinking" ? [`messages.${i}.content.${j}`] : []))
      : [],
  );
}

/** Blocks the API reports it dropped because the history before them changed. */
const prefixDrops = (record: WireRecord | undefined) =>
  (record?.inputTransformations ?? []).filter((entry) => entry.type === "thinking_dropped" && entry.reason === "prefix_binding_mismatch");

/** Sends to the real API (or the rehearsal server) and records a credential-free summary. */
function recordingFetch(endpoint: WireRecord["endpoint"]): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const origin = fake ? fake.origin : API_ORIGIN;
    const response = await fetch(`${origin}${url.pathname}${url.search}`, init);
    let body: Json | undefined;
    try {
      body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
    } catch {
      body = undefined;
    }
    const headers = new Headers(init?.headers);
    // The clone is read to its end (the adapter's own branch is buffered meanwhile) so the
    // record carries what the API reported about the request, e.g. dropped thinking blocks.
    const answered = summarizeAnthropicResponse(await response.clone().text(), response.headers.get("content-type") ?? "");
    const sentPaths = thinkingPaths(body);
    const record: WireRecord = {
      scenario,
      endpoint,
      path: url.pathname,
      status: response.status,
      requestId: response.headers.get("request-id"),
      model: body?.model,
      toolChoice: body?.tool_choice,
      thinking: body?.thinking,
      outputConfig: body?.output_config,
      betas: headers.get("anthropic-beta") ?? "",
      messageRoles: ((body?.messages as Array<{ role: string }> | undefined) ?? []).map((message) => message.role),
      thinkingBlocksSent: sentPaths.length,
      thinkingPaths: sentPaths,
      inputTransformations: answered.inputTransformations,
      appendedInstruction: /Respond only by calling/.test(JSON.stringify(body?.messages ?? "")),
    };
    if (!response.ok) {
      const text = await response.clone().text();
      record.error = text.slice(0, 600);
    }
    evidence.requests.push(record);
    return response;
  };
}

const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message: string) => evidence.warnings.push(`[${scenario}] ${message}`),
  error: () => undefined,
  child: () => logger,
} as never;

const BASE_URL = { "claude-api": `${API_ORIGIN}/v1`, gateway: "https://anthropic-gateway.row1387.invalid/v1" } as const;

function providerConfig(endpoint: keyof typeof BASE_URL) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: LIVE_KEY || "rehearsal-key-for-the-fake-server" }),
      api: new ProviderApiConfig({ type: "anthropic-messages", baseUrl: BASE_URL[endpoint] }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return created.config;
}

function resolvedConfig(endpoint: keyof typeof BASE_URL) {
  return rules.resolve({ providerId: "anthropic-row1387", modelId: MODEL_ID, apiType: "anthropic-messages", baseUrl: BASE_URL[endpoint] }).toJSON() as Json & {
    properties: Json;
    optionSpecs: { reasoningLevel: { values?: string[] } & Json };
  };
}

function createModel(reasoningLevel: string, endpoint: keyof typeof BASE_URL, optionSpecs?: Json) {
  const config = resolvedConfig(endpoint);
  const adapter = new AiSdkModelAdapter({
    env: {},
    logger,
    transport: recordingFetch(endpoint),
    // One attempt per request: the forced-tool fallback and signature repair are the only extras.
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId: "anthropic-row1387",
    modelId: MODEL_ID,
    providerConfig: providerConfig(endpoint),
    modelConfig: (optionSpecs ? { ...config, optionSpecs } : config) as never,
    options: { maxOutputTokens: 4096, reasoningLevel },
  });
}

/** Streams one request and assembles the assistant message the way the runtime stores it. */
async function turn(model: ReturnType<typeof createModel>, messages: Message[]) {
  const events: Array<Json & { type: string }> = [];
  let failure: unknown;
  try {
    for await (const event of model.streamText({ messages } as never)) events.push(event as never);
  } catch (error) {
    failure = error;
  }
  const reasoning = new Map<string, { type: "reasoning"; text: string; providerOptions?: Json }>();
  let text = "";
  for (const event of events) {
    if (event.type === "reasoning_start" || event.type === "reasoning_delta" || event.type === "reasoning_end") {
      const id = String(event.id ?? "r");
      const block = reasoning.get(id) ?? { type: "reasoning" as const, text: "" };
      if (event.type === "reasoning_delta") block.text += String(event.text ?? "");
      if (event.providerMetadata) block.providerOptions = event.providerMetadata as Json;
      reasoning.set(id, block);
    } else if (event.type === "text_delta") text += String(event.text);
    else if (event.type === "error") failure ??= event.error;
  }
  const assistant: Message = {
    role: "assistant",
    content: [...reasoning.values(), ...(text ? [{ type: "text", text }] : [])],
    providerId: "anthropic-row1387",
    modelId: MODEL_ID,
  };
  const finish = events.find((event) => event.type === "finish");
  return { assistant, text, failure, reasoningBlocks: reasoning.size, usage: finish?.usage as Json | undefined };
}

const since = (start: number) => evidence.requests.slice(start);
const failureText = (failure: unknown) => (failure instanceof Error ? failure.message : failure === undefined ? undefined : String(failure));
const script = (...entries: Array<{ text?: string; toolCall?: { name: string; input: Json } }>) => fake?.script.push(...entries);

const SYSTEM: Message = { role: "system", content: "Be brief." };
const DECIDE_TOOL = {
  name: "decide",
  description: "Record the decision.",
  inputSchema: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"], additionalProperties: false },
};
const QUESTION = "How many positive divisors does 360 have? Work it out, then answer with only the number.";
const EDITED_QUESTION = "How many positive divisors does 720 have? Work it out, then answer with only the number.";

test("row 1387 runs only with a key or in rehearsal; the model is under the 5.x rules", { skip: SKIP }, () => {
  assert.equal(evidence.autoRule, "5x", `${MODEL_ID} must be a Claude 5.x point release (Auto rule)`);
});

test("a forced-tool request is accepted (sent as tool_choice auto with an instruction)", { skip: SKIP }, async () => {
  scenario = "forced-tool";
  script({ toolCall: { name: "decide", input: { verdict: "prime" } } });
  const start = evidence.requests.length;
  const model = createModel("low", "claude-api");
  const result = await model.generateText({
    messages: [SYSTEM, { role: "user", content: "Is 97 prime? Record the verdict." }],
    tools: [DECIDE_TOOL],
    toolChoice: { type: "tool", toolName: "decide" },
  } as never);
  const sent = since(start);
  evidence.scenarios[scenario] = { requests: sent.length, toolCalls: result.toolCalls?.map((call) => call.name), appendedMessages: result.appendedMessages };
  assert.ok(sent.length >= 1 && sent.length <= 2, "one request, plus at most the one visible retry");
  for (const record of sent) {
    assert.equal(record.status, 200, record.error ?? "expected HTTP 200");
    assert.deepEqual(record.toolChoice, { type: "auto" });
    assert.equal(record.appendedInstruction, true);
  }
  assert.deepEqual(result.toolCalls?.map((call) => call.name), ["decide"]);
});

test("no-thinking requests are accepted (between_tools level, and a disabled map corrected)", { skip: SKIP }, async () => {
  scenario = "no-thinking";
  const values = resolvedConfig("claude-api").optionSpecs.reasoningLevel.values ?? [];
  const results: Json = { reasoningLevels: values };
  if (values.includes("disabled")) {
    script({ text: "Paris." });
    const start = evidence.requests.length;
    const level = await turn(createModel("disabled", "claude-api"), [SYSTEM, { role: "user", content: "Capital of France? One word." }]);
    const [record] = since(start);
    results.betweenTools = { status: record?.status, thinking: record?.thinking, text: level.text, failure: failureText(level.failure) };
    assert.equal(level.failure, undefined, failureText(level.failure) ?? "expected no failure");
    assert.equal(record?.status, 200, record?.error ?? "expected HTTP 200");
    assert.deepEqual(record?.thinking, { type: "between_tools" });
  } else {
    results.betweenTools = `not offered for ${MODEL_ID}; only Claude Sonnet 5.5 has the disabled level`;
  }
  // A personal reasoning map written for earlier models sends thinking.type disabled; the guard removes it.
  scenario = "no-thinking-map";
  script({ text: "Paris." });
  const start = evidence.requests.length;
  const base = resolvedConfig("claude-api");
  const mapped = await turn(
    createModel("disabled", "claude-api", {
      ...base.optionSpecs,
      maxOutputTokens: { max: 4096, map: "{'max_tokens': maxOutputTokens}" },
      reasoningLevel: { values: ["disabled"], map: '{"thinking": {"type": "disabled"}}' },
    }),
    [SYSTEM, { role: "user", content: "Capital of Italy? One word." }],
  );
  const [record] = since(start);
  results.disabledMap = { status: record?.status, thinking: record?.thinking ?? null, text: mapped.text, failure: failureText(mapped.failure) };
  evidence.scenarios["no-thinking"] = results;
  assert.equal(mapped.failure, undefined, failureText(mapped.failure) ?? "expected no failure");
  assert.equal(record?.status, 200, record?.error ?? "expected HTTP 200");
  assert.ok(!["enabled", "disabled"].includes(String((record?.thinking as Json | undefined)?.type)), "thinking enabled/disabled never reaches a 5.x model");
});

for (const endpoint of ["claude-api", "gateway"] as const) {
  const protection = endpoint === "claude-api" ? "the API drops it (drop_block beta)" : "Orvlet removes it (client check)";
  test(`edited-history requests are accepted on ${endpoint}: ${protection}`, { skip: SKIP }, async () => {
    scenario = `edited-history-${endpoint}`;
    script({ text: "24" }, { text: "48" }, { text: "30" });
    const model = createModel("high", endpoint);
    const start = evidence.requests.length;
    const user1: Message = { role: "user", content: QUESTION };
    const first = await turn(model, [SYSTEM, user1]);
    assert.equal(first.failure, undefined, failureText(first.failure) ?? "expected no failure");
    assert.ok(first.reasoningBlocks > 0, "inconclusive: the first reply carried no thinking block to replay; rerun (adaptive thinking may skip trivial questions)");
    const unchanged = await turn(model, [SYSTEM, user1, first.assistant, { role: "user", content: "Now double that number. Only the number." }]);
    const edited = await turn(model, [SYSTEM, { role: "user", content: EDITED_QUESTION }, first.assistant, { role: "user", content: "What was the number you gave before? Only the number." }]);
    const [r1, r2, r3] = since(start);
    evidence.scenarios[scenario] = {
      firstReasoningBlocks: first.reasoningBlocks,
      replies: [first.text, unchanged.text, edited.text],
      failures: [failureText(unchanged.failure), failureText(edited.failure)],
      thinkingBlocksSent: since(start).map((record) => record.thinkingBlocksSent),
      inputTransformations: since(start).map((record) => record.inputTransformations),
      statuses: since(start).map((record) => record.status),
    };
    assert.equal(unchanged.failure, undefined, failureText(unchanged.failure) ?? "expected no failure");
    assert.equal(edited.failure, undefined, failureText(edited.failure) ?? "expected no failure");
    assert.equal(since(start).length, 3, "no repair retry was needed");
    for (const record of [r1, r2, r3]) assert.equal(record?.status, 200, record?.error ?? "expected HTTP 200");
    assert.ok((r2?.thinkingBlocksSent ?? 0) >= 1, "unchanged history replays the thinking");
    if (endpoint === "claude-api") {
      for (const record of [r1, r2, r3]) {
        assert.match(record!.betas, /thinking-binding-controls-2026-08-01/);
        assert.deepEqual((record!.thinking as Json).block_binding, { prefix_mismatch_behavior: "drop_block" });
      }
      assert.ok((r3?.thinkingBlocksSent ?? 0) >= 1, "the edited history passes the block back for the API to drop");
      // The API reports what it did with replayed thinking (input_transformations, binding-controls
      // beta): it must keep the block after the unchanged history and drop it after the edit.
      for (const record of [r1, r2, r3]) assert.ok(Array.isArray(record!.inputTransformations), "input_transformations reported under the beta");
      assert.deepEqual(prefixDrops(r2), [], "the API kept the thinking replayed after the unchanged history");
      const dropped = prefixDrops(r3);
      assert.ok(dropped.length >= 1, `the API reported dropping the stale block (input_transformations: ${JSON.stringify(r3!.inputTransformations)})`);
      for (const entry of dropped) assert.ok(r3!.thinkingPaths.includes(String(entry.path)), `a dropped path names a block Orvlet sent: ${String(entry.path)}`);
    } else {
      for (const record of [r1, r2, r3]) assert.doesNotMatch(record!.betas, /thinking-binding-controls/);
      assert.equal(r3?.thinkingBlocksSent, 0, "the client check removed the stale block");
    }
  });
}

test("controls: the API itself rejects the shapes Orvlet avoids (recorded, not asserted)", { skip: SKIP }, async () => {
  scenario = "raw-controls";
  const send = recordingFetch("raw-control");
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": LIVE_KEY || "rehearsal-key-for-the-fake-server" };
  const base = { model: MODEL_ID, max_tokens: 64, messages: [{ role: "user", content: "Is 97 prime?" }] };
  const decide = { name: "decide", description: "Record the decision.", input_schema: DECIDE_TOOL.inputSchema };
  const forced = await send(`${API_ORIGIN}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ ...base, tools: [decide], tool_choice: { type: "any" } }) });
  const disabled = await send(`${API_ORIGIN}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ ...base, thinking: { type: "disabled" } }) });
  await Promise.all([forced.text(), disabled.text()]);
  evidence.scenarios[scenario] = { toolChoiceAny: forced.status, thinkingDisabled: disabled.status };
});
