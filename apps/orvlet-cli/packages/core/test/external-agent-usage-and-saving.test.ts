// External agents (specs/external-agents.md): token usage comes only from the tokens the agent
// reports, and a failed write never drops the updates that follow it.
import assert from "node:assert/strict";
import test from "node:test";
import { externalAgentTurnUsage } from "../src/runtime/methods/external-agent-turn.ts";
import { ExternalAgentTimeline } from "../src/runtime/methods/external-agent-timeline.ts";

test("usage is the agent's reported tokens, never its context size", () => {
  assert.equal(externalAgentTurnUsage({ usage: undefined }), undefined);
  assert.deepEqual(externalAgentTurnUsage({ usage: { inputTokens: 1_200, outputTokens: 300 } } as never), {
    inputTokens: 1_200,
    outputTokens: 300,
    totalTokens: 1_500,
  });
});

test("a failed write is surfaced at the end and later updates are still saved", async () => {
  const persisted: string[] = [];
  let failNext = true;
  const warnings: string[] = [];
  const runtime = {
    sessionId: "session-1",
    logger: { warn: (message: string) => warnings.push(message) },
    getMode: () => "build",
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async () => undefined,
    persistAssistantMessage: async () => undefined,
    persistPart: async (part: { type: string; text?: string }) => {
      if (failNext) {
        failNext = false;
        throw new Error("disk full");
      }
      persisted.push(part.type === "text" ? `text:${part.text ?? ""}` : part.type);
    },
  };
  const timeline = new ExternalAgentTimeline(runtime as never, {
    turnId: "turn-1" as never,
    traceContext: { traceId: "trace-1", turnId: "turn-1" } as never,
    userMessageId: "msg-user" as never,
    agentTitle: "Agent",
    events: [],
  });
  timeline.onUpdate({ type: "text", text: "first" } as never);
  await timeline.drain();
  timeline.onUpdate({ type: "tool_call", toolCall: { id: "t1", title: "Run", kind: "execute", status: "completed", rawInput: { command: "ls" }, content: [] } } as never);
  timeline.onUpdate({ type: "text", text: "second" } as never);
  await assert.rejects(timeline.finish("success"), /disk full/);
  assert.ok(persisted.length > 0, "updates after the failure were saved");
  assert.ok(persisted.some((entry) => entry.startsWith("text:") && entry.includes("second")), JSON.stringify(persisted));
  assert.ok(warnings.length >= 1);
});
