// Adapter instructions survive accepted replies, later requests and cold hydration.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts, Model, ModelInputMessage } from "@orvlet/contracts";
import { createMessageHistory } from "../src/agent/message-history.ts";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.ts";
import { adapterAppendedMessageEntries } from "../src/agent/adapter-appended-messages.ts";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.ts";
import { runModelTextRequest } from "../src/runtime/methods/model.ts";
import { persistAssistantMessage } from "../src/runtime/methods/message-persistence.ts";
import { commitAssistantToTurnRequest, appendOutputTokenContinuation } from "../src/runtime/methods/turn-output-token-continuation.ts";
import { persistCompletedAssistantStep } from "../src/runtime/methods/turn-stop.ts";
import { persistToolModelStepFinish } from "../src/runtime/methods/turn-step-finish.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";
import type { RuntimeModelTextResult } from "../src/runtime/types.ts";

const instruction: ModelInputMessage = { role: "user", content: "Respond only by calling `Read`." };
const model = { providerId: "fixture", modelId: "fixture", properties: { inputFormat: { supportsImage: false }, contextWindow: 10000 } } as Model;
const traceContext = { traceId: "trace", spanId: "span", turnId: "turn", sessionId: "session" } as never;

function fixture() {
  const history = createMessageHistory();
  history.addUser("Read the file");
  const persisted = new Map<string, MessageWithParts>();
  const runtime = {
    config: {}, agentTelemetry: { actorKind: "main" }, messageHistory: history,
    sessionId: "session", workingDirectory: "/fixture", workspaceRoot: "/fixture",
    sessionStore: {}, getSessionModelSelection: () => model, getPlanEnabled: () => false,
    createModelStatusSink: () => undefined, buildContextUsageSnapshot: () => ({}),
    buildContextUsageBreakdownFromSnapshot: () => [], logContextUsageSnapshot: () => {},
    emitModelStreamingEvent: async () => {},
    persistMessage: async (info: MessageWithParts["info"]) => {
      persisted.set(info.id, { info, parts: persisted.get(info.id)?.parts ?? [] });
    },
    persistPart: async (part: MessageWithParts["parts"][number]) => {
      const entry = persisted.get(part.messageID);
      if (entry) entry.parts.push(part);
    },
  } as unknown as AgentRuntimeInternal;
  runtime.persistAssistantMessage = persistAssistantMessage.bind(runtime);
  const state = { model, modelResponse: "Done", currentUserMessageId: "user", turnRequestState: { entries: history.toRuntimeEntries(), outputTokenContinuationCount: 0 } } as unknown as RegularTurnLoopState;
  return { runtime, history, state, persisted };
}

for (const stream of [false, true]) {
  test(`${stream ? "streaming" : "non-streaming"} preserves instructions without committing unaccepted results`, async () => {
    const { runtime, history } = fixture();
    runtime.shouldStreamModelText = () => stream;
    const result: RuntimeModelTextResult = { text: "Done", finishReason: "stop", usage: { outputTokens: 1 }, appendedMessages: [instruction] };
    const requestModel = {
      ...model,
      generateText: async () => result,
      streamText: async function* () {
        yield { type: "text_delta", text: "Done" } as const;
        yield { type: "finish", finishReason: "stop", usage: result.usage, appendedMessages: [instruction] } as const;
      },
    } as Model;
    const collected = await runModelTextRequest.call(runtime, { model: requestModel, messages: [{ role: "user", content: "Read the file" }], tools: [], traceContext, events: [], assistantMessageId: "assistant" } as never);
    assert.deepEqual(collected.appendedMessages, [instruction]);
    assert.equal(history.toRuntimeEntries().length, 1, "collection cannot commit a discarded, cancelled or retry result");
  });
}

for (const kind of ["text", "tool", "output-limit", "empty"] as const) {
  test(`${kind} accepted assistant stores the instruction once before itself and cold hydration restores it`, async () => {
    const { runtime, history, state, persisted } = fixture();
    const toolCalls = kind === "tool" ? [{ id: "call", name: "Read", input: { path: "file" } }] : undefined;
    const result: RuntimeModelTextResult = { text: kind === "empty" ? "" : "Done", finishReason: kind === "output-limit" ? "length" : "stop", usage: { outputTokens: 1 }, appendedMessages: [instruction], ...(toolCalls ? { toolCalls } : {}) };
    state.modelResponse = result.text;
    const options = { assistantCreatedAt: 2, assistantMessageId: "assistant", modelTraceContext: traceContext, result } as never;
    if (toolCalls) {
      assert.equal(commitAssistantToTurnRequest(runtime, state, result, toolCalls), true);
      await persistToolModelStepFinish(runtime, state, options);
    } else {
      await persistCompletedAssistantStep(runtime, state, { ...options as object, includeEmptyAssistant: true, assistantPersistenceAnchor: {} } as never);
    }
    const entries = history.toRuntimeEntries();
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[1], { message: instruction, metadata: { source: "adapter_request" } });
    assert.deepEqual(JSON.parse(JSON.stringify(state.turnRequestState.entries)), JSON.parse(JSON.stringify(entries)));
    if (kind === "output-limit") {
      appendOutputTokenContinuation(state.turnRequestState);
      assert.equal(state.turnRequestState.entries.length, 4);
      assert.equal(history.toRuntimeEntries().length, 3);
    }
    const projected = buildProviderRequestMessages({ entries });
    assert.equal(projected.diagnostics.latestRealUserMessageIndex, 0);
    assert.deepEqual(projected.messages[1], instruction, "projection must not move the instruction before its original request");
    const record = persisted.get("assistant")!;
    assert.deepEqual(record.info.metadata?.adapterAppendedMessages, [instruction]);
    if (result.text) record.parts.push({ id: "text", sessionID: "session", messageID: "assistant", type: "text", text: result.text } as never);
    const resumed = createMessageHistory();
    resumed.addUser("Read the file");
    await hydrateMessageHistoryFromSession({ history: resumed, messages: JSON.parse(JSON.stringify([record])) });
    assert.deepEqual(resumed.toRuntimeEntries()[1], entries[1]);
    assert.equal(resumed.toRuntimeEntries().length, 3);
    assert.equal((resumed.toRuntimeEntries()[2] as { message: ModelInputMessage }).message.role, "assistant");
    resumed.addUser("Continue");
    const nextState = { ...state, modelResponse: "Next", turnRequestState: { entries: resumed.toRuntimeEntries(), outputTokenContinuationCount: 0 } };
    assert.equal(commitAssistantToTurnRequest({ ...runtime, messageHistory: resumed }, nextState, { text: "Next", finishReason: "stop", usage: {} }, undefined), true);
    assert.equal(resumed.toRuntimeEntries().filter((entry) => entry.metadata?.source === "adapter_request").length, 1, "the following result cannot replay the previous instruction twice");
    const rewound = createMessageHistory();
    await hydrateMessageHistoryFromSession({ history: rewound, messages: [] });
    assert.equal(rewound.toRuntimeEntries().length, 0, "an excluded assistant cannot leave its instruction in history");
  });
}

test("a response without accepted assistant content does not commit adapter instructions", () => {
  const { runtime, state, history } = fixture();
  state.modelResponse = "";
  assert.equal(commitAssistantToTurnRequest(runtime, state, { text: "", finishReason: "stop", usage: {}, appendedMessages: [instruction] }, undefined), false);
  assert.equal(history.toRuntimeEntries().length, 1);
});

test("legacy messages omit instructions and malformed stored instructions fail closed", () => {
  assert.deepEqual(adapterAppendedMessageEntries(undefined), []);
  assert.throws(() => adapterAppendedMessageEntries([{ role: "user", content: 3 }]), /invalid adapter request messages/);
  assert.throws(() => adapterAppendedMessageEntries("invalid"), /invalid adapter request messages/);
  assert.deepEqual(adapterAppendedMessageEntries([instruction, { role: "system", content: [{ type: "text", text: "Context" }] }]).length, 2);
});

test("accepted tool instructions survive interruption before the step completes", async () => {
  const { runtime, persisted } = fixture();
  await runtime.persistAssistantMessage("assistant" as never, "user" as never, 2, { appendedMessages: [instruction] }, traceContext, model);
  const record = persisted.get("assistant")!;
  assert.equal(record.info.time.completed, undefined);
  const resumed = createMessageHistory();
  await hydrateMessageHistoryFromSession({ history: resumed, messages: JSON.parse(JSON.stringify([record])) });
  const projected = buildProviderRequestMessages({ entries: resumed.toRuntimeEntries() });
  assert.deepEqual(projected.messages[0], instruction);
  assert.equal(projected.messages[1]?.role, "assistant");
});
