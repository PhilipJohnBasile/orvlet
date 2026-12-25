// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { MicrocompactTrigger } from "@orvlet/contracts";
import { maybeLocalMicrocompactMessages, shedStaleAssistantReasoning } from "../src/compact/index.js";

test("Stage-1 reasoning shedding drops older assistant reasoning while preserving recent turns and verbatim tool results", () => {
  const bigThinking = "step-by-step analysis ".repeat(400);
  const codeRead = "export function criticalAlgorithm() { return 42; }\n".repeat(40);
  const messages = [
    { role: "user" as const, content: "Inspect algorithm" },
    {
      role: "assistant" as const,
      content: [
        { type: "reasoning" as const, text: bigThinking },
        { type: "text" as const, text: "Reading file now." },
      ],
      toolCalls: [{ id: "tc-1", name: "Read", input: { file_path: "a.ts" } }],
    },
    { role: "tool" as const, toolCallId: "tc-1", toolName: "Read", content: codeRead },
    { role: "user" as const, content: "Now inspect b.ts" },
    {
      role: "assistant" as const,
      content: [
        { type: "reasoning" as const, text: bigThinking },
        { type: "text" as const, text: "Checking b.ts." },
      ],
    },
    { role: "user" as const, content: "Summarize" },
    {
      role: "assistant" as const,
      content: [
        { type: "reasoning" as const, text: "recent reasoning to keep verbatim" },
        { type: "text" as const, text: "Done." },
      ],
    },
  ];

  // Budget sits between full messages (with 2 big reasoning blocks) and messages with the oldest reasoning shed.
  const result = maybeLocalMicrocompactMessages({
    messages,
    config: { thresholdTokens: 4_000, minTokenSavings: 200, keepRecentToolResults: 1 },
  });

  assert.equal(result.decision.reason, "applied");
  assert.equal(result.decision.trigger, MicrocompactTrigger.TokenPressure);
  assert.ok((result.payload?.tokensSaved ?? 0) >= 200);
  // Verbatim tool read was preserved because Stage-1 reasoning shedding brought us under budget!
  assert.equal(result.messages[2]?.content, codeRead);
  assert.deepEqual(result.payload?.clearedToolCallIds, []);
  // Oldest assistant reasoning was dropped; newest 2 assistant turns kept their reasoning.
  const firstAssistantContent = result.messages[1]?.content;
  assert.ok(Array.isArray(firstAssistantContent));
  assert.equal(firstAssistantContent.some((b) => b.type === "reasoning"), false);
  const newestAssistantContent = result.messages[6]?.content;
  assert.ok(Array.isArray(newestAssistantContent));
  assert.equal(newestAssistantContent.some((b) => b.type === "reasoning"), true);
});

test("shedStaleAssistantReasoning never drops opaque provider-bound reasoning items", () => {
  const messages = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "reasoning" as const,
          text: "encrypted reasoning ".repeat(200),
          providerOptions: { orvlet: { openaiReasoningBinding: { id: "rs_123" } } },
        },
        { type: "text" as const, text: "answer" },
      ],
    },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "turn 2" }] },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "turn 3" }] },
  ];
  const shed = shedStaleAssistantReasoning(messages, { keepRecentTurns: 1 });
  assert.equal(shed.blocksDropped, 0);
});
