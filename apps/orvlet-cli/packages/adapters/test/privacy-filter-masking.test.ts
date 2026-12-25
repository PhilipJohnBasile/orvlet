// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/privacy-filter-masking.test.ts
// Masking and restoration of the privacy filter (specs/privacy-filter.md, "Placeholders and the
// mapping", "Inbound"): round trips, stable numbering, streaming splits at every position, JSON
// escaping in tool arguments and restoring only placeholders the filter minted.
import assert from "node:assert/strict";
import test from "node:test";
import {
  runWithModelInvocationContext,
  type ModelEvent,
  type ModelInputMessage,
} from "@orvlet/contracts";
import {
  PrivacyRedactionMap,
  StreamingPlaceholderUnmasker,
  PRIVACY_FILTER_CATEGORIES,
} from "@orvlet/shared/privacy-filter";
import { withPrivacyFilter } from "../src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../src/model/privacy-filter-store.ts";
import type { ModelExecutionRequest, ModelExecutor } from "../src/model/model.ts";

const OPTIONS = { categories: PRIVACY_FILTER_CATEGORIES, terms: ["Globex Corporation"] };
const SECRET = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const EMAIL = "ana.silva@example.com";
const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqh "quoted" \\ back\n-----END PRIVATE KEY-----';

function request(messages: ModelInputMessage[]): ModelExecutionRequest {
  return { messages, options: { maxOutputTokens: 256, reasoningLevel: "default" } };
}

function recordingExecutor(events: (sent: ModelExecutionRequest) => ModelEvent[]) {
  const sent: ModelExecutionRequest[] = [];
  const executor: ModelExecutor = {
    async generateText(req) {
      sent.push(req);
      return { text: "", finishReason: "stop", usage: {} };
    },
    async *streamText(req) {
      sent.push(req);
      for (const event of events(req)) yield event;
    },
  };
  return { executor, sent };
}

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

test("masking is stable per task and restores only minted placeholders", () => {
  const map = new PrivacyRedactionMap();
  const first = map.mask(`mail ${EMAIL} key ${SECRET}`, OPTIONS);
  const second = map.mask(`again ${EMAIL}, and bob@example.org`, OPTIONS);
  assert.equal(first.text, "mail [EMAIL_1] key [SECRET_1]");
  assert.equal(second.text, "again [EMAIL_1], and [EMAIL_2]");
  assert.deepEqual(second.placeholders, ["[EMAIL_1]", "[EMAIL_2]"]);
  assert.equal(map.unmask("to [EMAIL_2] not [EMAIL_9] nor [PHONE_1]"), "to bob@example.org not [EMAIL_9] nor [PHONE_1]");
});

test("a literal placeholder in the user's text is reserved, never minted and never restored", () => {
  const map = new PrivacyRedactionMap();
  const masked = map.mask(`expect("[EMAIL_1]") from ${EMAIL}`, OPTIONS);
  assert.equal(masked.text, 'expect("[EMAIL_1]") from [EMAIL_2]');
  assert.equal(map.unmask("[EMAIL_1] and [EMAIL_2]"), `[EMAIL_1] and ${EMAIL}`);
});

test("streaming restoration is exact at every split point, in text and JSON", () => {
  const map = new PrivacyRedactionMap();
  map.mask(`${EMAIL} ${SECRET} ${PRIVATE_KEY}`, OPTIONS);
  const masked = "Use [SECRET_1] for [EMAIL_1]; key [SECRET_2]. Unknown [EMAIL_7] and [ stays.";
  const expected = map.unmask(masked);
  const expectedJson = map.unmask(masked, { json: true });
  for (let first = 0; first <= masked.length; first += 1) {
    for (const second of [first, Math.min(masked.length, first + 1), Math.min(masked.length, first + 5)]) {
      for (const json of [false, true]) {
        const unmasker = new StreamingPlaceholderUnmasker(map, { json });
        const out =
          unmasker.push(masked.slice(0, first)) +
          unmasker.push(masked.slice(first, second)) +
          unmasker.push(masked.slice(second)) +
          unmasker.flush();
        assert.equal(out, json ? expectedJson : expected, `split at ${first}/${second} json=${json}`);
      }
    }
  }
  // One character at a time.
  const unmasker = new StreamingPlaceholderUnmasker(map);
  let out = "";
  for (const character of masked) out += unmasker.push(character);
  assert.equal(out + unmasker.flush(), expected);
  // A restored private key is valid inside a JSON string.
  assert.deepEqual(JSON.parse(`{"v":"${map.unmask("[SECRET_2]", { json: true })}"}`), { v: PRIVATE_KEY });
});

test("the executor masks every outbound text and tool argument, not binary data", async () => {
  const store = new PrivacyFilterTaskStore();
  const { executor, sent } = recordingExecutor(() => [{ type: "finish", finishReason: "stop", usage: {} }]);
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  const image = { type: "image" as const, mediaType: "image/png", dataUrl: `data:image/png;base64,${Buffer.from(EMAIL).toString("base64")}` };
  await collect(
    runWithModelInvocationContext({ privacyFilter: { sessionId: "sess_a" } }, () =>
      filtered.streamText(
        request([
          { role: "system", content: `Owner: ${EMAIL}` },
          { role: "user", content: [{ type: "text", text: `Globex Corporation key ${SECRET}` }, image] },
          {
            role: "assistant",
            content: [{ type: "reasoning", text: `Thinking about ${EMAIL}` }],
            toolCalls: [{ id: "c1", name: "Write", input: { file_path: "/tmp/a.env", content: `KEY=${SECRET}`, n: 3 } }],
          },
          { role: "tool", toolCallId: "c1", toolName: "Read", content: [{ type: "file", mediaType: "text/plain", text: `mail ${EMAIL}` }] },
        ]),
      ),
    ),
  );
  const body = JSON.stringify(sent[0]!.messages);
  assert.ok(!body.includes(EMAIL.replace("@", "\\u0040")) && !body.includes(`Owner: ${EMAIL}`), body);
  assert.ok(!body.includes(SECRET), body);
  assert.ok(!body.includes("Globex Corporation"), body);
  assert.ok(body.includes("[EMAIL_1]") && body.includes("[SECRET_1]") && body.includes("[TERM_1]"));
  // Tool call keys and non-string values stay; image data is sent unchanged.
  assert.deepEqual(sent[0]!.messages[2]!.toolCalls![0]!.input, { file_path: "/tmp/a.env", content: "KEY=[SECRET_1]", n: 3 });
  assert.equal((sent[0]!.messages[1]!.content as { dataUrl?: string }[])[1]!.dataUrl, image.dataUrl);
});

test("streamed text, reasoning and tool input are restored across chunk splits", async () => {
  const store = new PrivacyFilterTaskStore();
  const input = JSON.stringify({ file_path: "/tmp/key.pem", content: "[SECRET_2]", to: "[EMAIL_1]" });
  const chunks = (text: string, size: number) =>
    Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, index * size + size));
  const { executor } = recordingExecutor(() => [
    { type: "start" },
    { type: "reasoning_start", id: "r" },
    ...chunks("Mail [EMAIL_1] now", 3).map((text) => ({ type: "reasoning_delta" as const, id: "r", text })),
    { type: "reasoning_end", id: "r" },
    { type: "text_start", id: "t" },
    ...chunks("Sending to [EMAIL_1] with [SECRET_1] and [EMAIL_9].", 2).map((text) => ({ type: "text_delta" as const, id: "t", text })),
    { type: "text_end", id: "t" },
    { type: "tool_input_start", id: "c1", toolName: "Write" },
    ...chunks(input, 4).map((delta) => ({ type: "tool_input_delta" as const, id: "c1", delta })),
    { type: "tool_input_end", id: "c1" },
    { type: "tool_call", toolCall: { id: "c1", name: "Write", input: JSON.parse(input) } },
    { type: "finish", finishReason: "tool_calls", usage: {} },
  ]);
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  const events = await collect(
    runWithModelInvocationContext({ privacyFilter: { sessionId: "sess_b" } }, () =>
      filtered.streamText(request([{ role: "user", content: `${EMAIL} ${SECRET} ${PRIVATE_KEY}` }])),
    ),
  );
  const text = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
  const reasoning = events.filter((e) => e.type === "reasoning_delta").map((e) => (e as { text: string }).text).join("");
  const toolInput = events.filter((e) => e.type === "tool_input_delta").map((e) => (e as { delta: string }).delta).join("");
  const call = events.find((e) => e.type === "tool_call") as Extract<ModelEvent, { type: "tool_call" }>;
  assert.equal(text, `Sending to ${EMAIL} with ${SECRET} and [EMAIL_9].`);
  assert.equal(reasoning, `Mail ${EMAIL} now`);
  assert.deepEqual(JSON.parse(toolInput), { file_path: "/tmp/key.pem", content: PRIVATE_KEY, to: EMAIL });
  assert.deepEqual(call.toolCall.input, { file_path: "/tmp/key.pem", content: PRIVATE_KEY, to: EMAIL });
  // End events still come after their last delta.
  const order = events.map((e) => e.type);
  assert.ok(order.lastIndexOf("text_delta") < order.indexOf("text_end"));
  assert.ok(order.lastIndexOf("tool_input_delta") < order.indexOf("tool_input_end"));
});

test("a subagent shares its parent task's mapping; reveal answers only within the task", async () => {
  const store = new PrivacyFilterTaskStore();
  const { executor, sent } = recordingExecutor(() => [{ type: "finish", finishReason: "stop", usage: {} }]);
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  const run = (privacyFilter: { sessionId: string; parentSessionId?: string }, content: string) =>
    collect(runWithModelInvocationContext({ privacyFilter }, () => filtered.streamText(request([{ role: "user", content }]))));
  await run({ sessionId: "parent" }, `a ${EMAIL}`);
  await run({ sessionId: "child", parentSessionId: "parent" }, `b bob@example.org ${EMAIL}`);
  await run({ sessionId: "other" }, "c bob@example.org");
  assert.equal(JSON.stringify(sent[1]!.messages), JSON.stringify([{ role: "user", content: "b [EMAIL_2] [EMAIL_1]" }]));
  assert.equal(JSON.stringify(sent[2]!.messages), JSON.stringify([{ role: "user", content: "c [EMAIL_1]" }]));
  assert.equal(store.reveal("parent", "[EMAIL_2]"), "bob@example.org");
  assert.equal(store.reveal("child", "[EMAIL_1]"), EMAIL);
  assert.equal(store.reveal("other", "[EMAIL_2]"), undefined);
});

test("reports placeholders, never values, and fails closed when masking fails", async () => {
  const store = new PrivacyFilterTaskStore();
  const reported: string[][] = [];
  const { executor, sent } = recordingExecutor(() => [{ type: "finish", finishReason: "stop", usage: {} }]);
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  await collect(
    runWithModelInvocationContext(
      { privacyFilter: { sessionId: "s", report: (placeholders) => reported.push([...placeholders]) } },
      () => filtered.streamText(request([{ role: "user", content: `${EMAIL} ${SECRET}` }])),
    ),
  );
  assert.deepEqual(reported, [["[EMAIL_1]", "[SECRET_1]"]]);
  // A task whose mapping is full refuses the request instead of sending it unfiltered.
  const full = store.taskFor({ sessionId: "full" });
  (full.map as unknown as { maxValues: number }).maxValues = 0;
  await assert.rejects(
    collect(
      runWithModelInvocationContext({ privacyFilter: { sessionId: "full" } }, () =>
        filtered.streamText(request([{ role: "user", content: `new@example.net` }])),
      ),
    ),
    /Privacy filter: too many distinct values/,
  );
  assert.equal(sent.length, 1, "the failed request was not sent");
});

test("generated results are restored, and structured output stays valid JSON", async () => {
  const store = new PrivacyFilterTaskStore();
  const executor: ModelExecutor = {
    async generateText() {
      return {
        text: '{"owner":"[EMAIL_1]","key":"[SECRET_2]"}',
        finishReason: "stop",
        usage: {},
        reasoning: [{ type: "reasoning", text: "about [EMAIL_1]" }],
        toolCalls: [{ id: "x", name: "Edit", input: { new_string: "[SECRET_1]" } }],
      };
    },
    streamText: () => (async function* () {})(),
  };
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  const result = await runWithModelInvocationContext({ privacyFilter: { sessionId: "g" } }, () =>
    filtered.generateText({
      ...request([{ role: "user", content: `${EMAIL} ${SECRET} ${PRIVATE_KEY}` }]),
      responseJsonSchema: { type: "object" },
    }),
  );
  assert.deepEqual(JSON.parse(result.text), { owner: EMAIL, key: PRIVATE_KEY });
  assert.equal(result.reasoning![0]!.text, `about ${EMAIL}`);
  assert.deepEqual(result.toolCalls![0]!.input, { new_string: SECRET });
});

test("a value nested deeper than the traversal limit fails closed instead of being sent", async () => {
  let deep: unknown = { note: `mail ${EMAIL}` };
  for (let depth = 0; depth < 80; depth += 1) deep = { child: deep };
  const { executor, sent } = recordingExecutor(() => []);
  const filtered = withPrivacyFilter(executor, OPTIONS, new PrivacyFilterTaskStore());
  await assert.rejects(
    runWithModelInvocationContext({ privacyFilter: { sessionId: "deep" } }, () =>
      filtered.generateText(
        request([
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c", name: "Write", input: deep as Record<string, unknown> }],
          },
        ]),
      ),
    ),
    /Privacy filter/,
  );
  assert.equal(sent.length, 0, "the unmasked request was not sent");
});
