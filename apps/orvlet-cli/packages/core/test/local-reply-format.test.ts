import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemorySessionEventStore, type Model, type ModelRequest, type SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { withLocalReplyGuidance } from "../src/runtime/methods/local-reply-format.ts";

const QUESTION = "Read the note and return only its value.";
const OPEN = "Wait for the result before answering.";
const TAIL = "If only one value was requested and verified";
const PLAIN_JSON = '{"name":"Read","arguments":{"file_path":"note.txt"}}';

test("guidance stays out of structured, automated, delegated and steered requests", () => {
  const model = {
    providerId: "orvlet-engine", modelId: "orvlet/Qwen3-1.7B-4bit", promptProfile: "compact", toolCalling: "native",
  } as Model;
  const state = { model, input: QUESTION };
  const entries = [{ message: { role: "user" as const, content: QUESTION } }];
  const runtime = { config: {} };
  assert.equal(withLocalReplyGuidance(runtime, state, entries).length, 2);
  assert.equal(withLocalReplyGuidance(runtime, { ...state, outputSchema: {} }, entries), entries);
  assert.equal(withLocalReplyGuidance(runtime, { ...state, automationId: "job" }, entries), entries);
  assert.equal(withLocalReplyGuidance({ config: { taskType: "workflow_child" } }, state, entries), entries);
  const steered = [...entries, { message: { role: "user" as const, content: "Stop and wait." } }];
  assert.equal(withLocalReplyGuidance(runtime, state, steered), steered);
  const other = [...entries, { message: { role: "tool" as const, toolName: "Edit", content: "ok", isError: false } }];
  assert.ok(!JSON.stringify(withLocalReplyGuidance(runtime, state, other)).includes(TAIL));
});

async function run(t: TestContext, options: {
  providerId?: string;
  modelId?: string;
  profile?: "compact" | "minimal" | "full";
  mode?: "native" | "text" | "off";
  supportsMcs?: boolean;
  missing?: boolean;
  inert?: boolean;
  custom?: boolean;
} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "orvlet-reply-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const note = join(workspace, "note.txt");
  if (!options.missing) await writeFile(note, "harbor\n");
  const requests: ModelRequest[] = [];
  const providerId = options.providerId ?? "orvlet-engine";
  const modelId = options.modelId ?? "orvlet/Qwen3-1.7B-4bit";
  const model = {
    providerId, modelId, options: {}, promptProfile: options.profile ?? "compact",
    toolCalling: options.mode ?? "native",
    properties: {
      contextWindow: 40960, supportsToolCall: true, supportsMidConversationSystem: options.supportsMcs ?? false,
      inputFormat: { supportsImage: false }, outputFormat: {},
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() { return this; },
    async *streamText(request: ModelRequest) {
      requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
      const call = requests.length === 1 && !options.inert;
      if (call) {
        const toolCall = { id: "read-1", name: "Read", input: { file_path: note } };
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      } else {
        yield { type: "text_delta", text: options.inert ? PLAIN_JSON : "The answer is harbor." };
      }
      yield { type: "finish", finishReason: call ? "tool_calls" : "stop", usage: { inputTokens: 20, outputTokens: 5 } };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime("test-reply" as SessionId, {
    mcp: { enabled: false }, workingDirectory: workspace, modelSelection: { providerId, modelId },
    modelStreaming: "on", streamingToolExecution: "readOnly",
    ...(options.custom ? { systemPrompt: "Use the custom instructions." } : {}),
  }, {
    eventStore: new InMemorySessionEventStore(), eventSink: { onSessionEvent: async () => undefined },
    modelFactory: () => model, fileSystemPort: new NodeFileSystemAdapter(),
  });
  t.after(() => runtime.beginShutdown());
  await runtime.executeTurn(QUESTION);
  const history = (runtime as unknown as {
    messageHistory: { borrowReadOnlyRuntimeEntries(): readonly unknown[] };
  }).messageHistory.borrowReadOnlyRuntimeEntries();
  return { requests, history: JSON.stringify(history) };
}

for (const supportsMcs of [false, true]) {
  test(`compact engine reminders follow the user and successful Read, MCS=${supportsMcs}`, async (t) => {
    const { requests, history } = await run(t, { supportsMcs });
    assert.equal(requests.length, 2);
    const first = requests[0]!;
    const second = requests[1]!;
    assert.ok(first.tools?.some(tool => tool.name === "Read"));
    assert.equal(first.messages.at(-2)?.content, QUESTION);
    const opener = first.messages.at(-1)!;
    assert.equal(opener.role, "user");
    assert.match(String(opener.content), /^<system-reminder>\n.*<tool_call>.*<\/tool_call>.*\n<\/system-reminder>$/u);
    assert.ok(String(opener.content).includes(OPEN));
    assert.equal(second.messages.at(-4)?.content, opener.content);
    assert.deepEqual(second.messages.slice(-3).map(m => m.role), ["assistant", "tool", "user"]);
    assert.match(JSON.stringify(second.messages.at(-2)), /harbor/u);
    assert.ok(String(second.messages.at(-1)?.content).includes(TAIL));
    assert.ok(!history.includes(OPEN) && !history.includes(TAIL));
    assert.ok(history.includes("The answer is harbor."), "never rewrite a model response");
  });
}

test("a failed Read gets no answer-format instruction", async (t) => {
  const { requests } = await run(t, { missing: true });
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[0]!.messages).includes(OPEN));
  assert.ok(!JSON.stringify(requests[1]!.messages).includes(TAIL));
});

test("a native model printing bare JSON cannot execute it or cause a retry", async (t) => {
  const { requests, history } = await run(t, { inert: true, profile: "minimal" });
  assert.equal(requests.length, 1);
  assert.ok(JSON.stringify(requests[0]!.messages).includes(OPEN));
  assert.ok(history.includes(JSON.stringify(PLAIN_JSON)));
});

test("other models, prompt owners and non-native modes receive no engine guidance", async (t) => {
  for (const opts of [
    { providerId: "fixture" }, { modelId: "orvlet/Qwen3-4B-4bit" }, { mode: "off" }, { mode: "text" },
    { profile: "full" }, { custom: true },
  ] as const) {
    const { requests } = await run(t, { ...opts, inert: true });
    assert.equal(requests.length, 1);
    assert.ok(!JSON.stringify(requests[0]!.messages).includes(OPEN), JSON.stringify(opts));
  }
});
