// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/microcompact.test.ts
// Clearing old tool results (specs/model-context-compaction.md, "Compaction strategy"): the token
// and idle triggers, the kept recent rounds, error traces and media kept, the minimum saving, and
// every tool call keeping a (possibly cleared) result.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE,
  maybeLocalMicrocompactMessages,
  type LocalMicrocompactMessage,
} from "../src/compact/microcompact.ts";

function rounds(count: number, options: { errorAt?: number; imageAt?: number } = {}): LocalMicrocompactMessage[] {
  const messages: LocalMicrocompactMessage[] = [{ role: "user", content: "Read the logs." }];
  for (let index = 1; index <= count; index += 1) {
    const id = `call_${index}`;
    messages.push({ role: "assistant", content: "", toolCalls: [{ id, name: "Read", input: { file_path: `log-${index}` } }] });
    messages.push({
      role: "tool",
      toolCallId: id,
      toolName: "Read",
      isError: options.errorAt === index,
      content:
        options.imageAt === index
          ? [{ type: "image", source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" } }]
          : options.errorAt === index
            ? `Error: stack trace ${index}\n${"at frame\n".repeat(200)}`
            : `log ${index} ${"line of output ".repeat(300)}`,
    } as LocalMicrocompactMessage);
  }
  return messages;
}

function assertPaired(messages: readonly LocalMicrocompactMessage[]): void {
  const calls = messages.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? []);
  const results = messages.filter((message) => message.role === "tool").map((message) => message.toolCallId);
  assert.deepEqual(results, calls);
}

test("below the token threshold and not idle, nothing is cleared", () => {
  const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 1_000_000 }, messages: rounds(8) });
  assert.equal(result.decision.reason, "not_triggered");
  assert.equal(result.payload, undefined);
});

test("token pressure clears the oldest results, keeps the five latest rounds and the error trace", () => {
  const messages = rounds(9, { errorAt: 2 });
  const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 100 }, messages });
  assert.equal(result.decision.reason, "applied");
  assert.equal(result.decision.trigger, "token_pressure");
  const cleared = result.messages.filter((message) => message.content === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE);
  assert.deepEqual(
    cleared.map((message) => message.toolCallId),
    ["call_1", "call_3", "call_4"],
    "8 clearable rounds (the error is not one), the latest 5 kept",
  );
  const error = result.messages.find((message) => message.toolCallId === "call_2")!;
  assert.match(String(error.content), /stack trace 2/u, "error traces are kept");
  assert.deepEqual(result.payload?.keptToolCallIds, ["call_5", "call_6", "call_7", "call_8", "call_9"]);
  assert.ok(result.payload!.tokensSaved > 0);
  assertPaired(result.messages);
  assert.equal(String(messages[2]!.content).startsWith("log 1"), true, "the input is not mutated");
});

test("errors are cleared only when configured; media is never cleared", () => {
  const messages = rounds(8, { errorAt: 1, imageAt: 2 });
  const result = maybeLocalMicrocompactMessages({
    config: { thresholdTokens: 100, clearErrorResults: true },
    messages,
  });
  const clearedIds = result.messages
    .filter((message) => message.content === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE)
    .map((message) => message.toolCallId);
  assert.ok(clearedIds.includes("call_1"), "an error is cleared when the configuration asks for it");
  assert.ok(!clearedIds.includes("call_2"), "an image result is kept");
});

test("an idle session clears on time; tiny savings are not applied", () => {
  const now = Date.UTC(2026, 8, 29, 12);
  const idle = maybeLocalMicrocompactMessages({
    config: {},
    messages: rounds(7),
    lastAssistantCompletedAtMs: now - 61 * 60_000,
    nowMs: now,
  });
  assert.equal(idle.decision.trigger, "time_based");
  assert.equal(idle.decision.reason, "applied");
  const small: LocalMicrocompactMessage[] = rounds(7).map((message) =>
    message.role === "tool" ? { ...message, content: "ok" } : message,
  );
  const tiny = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 1 }, messages: small });
  assert.equal(tiny.decision.reason, "below_min_savings");
  assert.equal(tiny.payload, undefined);
});

// specs/openai-responses-stateless-reasoning.md, "Context management": the reasoning guide asks
// that every item after the last user message stay untouched while opaque reasoning is replayed.
test("a turn whose steps carry provider-bound reasoning keeps its tool results; earlier turns still clear", () => {
  const binding = { providerId: "p", modelId: "m", endpoint: "e", credential: "c", complete: true };
  const opaque = (id: string) => ({
    type: "reasoning" as const,
    text: "",
    providerOptions: { openai: { itemId: `rs_${id}`, reasoningEncryptedContent: "opaque" }, orvlet: { openaiReasoningBinding: binding } },
  });
  const earlier = rounds(7);
  const current = rounds(7).map((message) =>
    message.role === "assistant" ? { ...message, content: [opaque(String(message.toolCalls?.[0]?.id))] } : message,
  ).map((message) => (message.toolCallId ? { ...message, toolCallId: `${message.toolCallId}_now`, toolCalls: undefined } : message.toolCalls ? { ...message, toolCalls: message.toolCalls.map((call) => ({ ...call, id: `${call.id}_now` })) } : message));
  const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 100 }, messages: [...earlier, ...current] as LocalMicrocompactMessage[] });
  assert.equal(result.decision.reason, "applied");
  const cleared = result.messages.filter((message) => message.content === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE).map((message) => message.toolCallId);
  assert.ok(cleared.length > 0, "the earlier turn is still compacted");
  assert.ok(cleared.every((id) => !String(id).endsWith("_now")), `nothing after the last user message is cleared: ${cleared.join(", ")}`);
  const reasoning = result.messages.filter((message) => message.role === "assistant" && Array.isArray(message.content)).flatMap((message) => message.content as unknown[]);
  assert.deepEqual(reasoning, current.filter((message) => message.role === "assistant").flatMap((message) => message.content as unknown[]), "reasoning items are byte-identical");
  // Without the binding (ordinary reasoning), the current turn is compacted as before.
  const plain = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 100 }, messages: rounds(9) });
  assert.ok(plain.messages.some((message) => message.content === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE));
});
