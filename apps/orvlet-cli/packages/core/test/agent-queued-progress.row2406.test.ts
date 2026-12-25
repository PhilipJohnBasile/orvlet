// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/agent-queued-progress.row2406.test.ts
// specs/subagent-limits.md, "Waiting launches" (row 2406): an Agent launch that has to wait for a free
// slot under the concurrent-subagent limit shows a waiting line on its tool call.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type AgentOutput, type SessionEvent, type SubagentPort } from "@orvlet/contracts";
import { agentToolEntry } from "../src/tool/handlers/agent.ts";
import { withSubagentLimits } from "../src/subagent/limits.ts";

const done = (id: string): AgentOutput =>
  ({ status: "completed", agentId: id, agentType: "general-purpose", description: id, prompt: "", content: [{ type: "text", text: "ok" }], totalToolUseCount: 0, totalDurationMs: 1 }) as AgentOutput;

test("a waiting Agent launch shows a progress line naming the slots and its place in line", async () => {
  const holds: Array<() => void> = [];
  const inner = {
    async launch() {
      await new Promise<void>((resolve) => holds.push(resolve));
      return done("a");
    },
    async run() {
      throw new Error("unused");
    },
  } as unknown as SubagentPort;
  const port = withSubagentLimits(inner, { read: async () => ({ allowed: true, source: { allowed: "default", maxConcurrent: "default" } }), envCap: 1 });
  const events: SessionEvent[] = [];
  const context = (toolCallId: string) =>
    ({
      toolCallId,
      sessionId: "sess_1",
      turnId: "turn_1",
      traceId: "trace_1",
      abortSignal: new AbortController().signal,
      workingDirectory: "/work",
      workspaceRoot: "/work",
      subagentPort: port,
      emitEvent: async (event: SessionEvent) => {
        events.push(event);
      },
    }) as never;
  const input = { description: "d", prompt: "p", subagent_type: "general-purpose" };
  const first = agentToolEntry.handler(input as never, context("call_1"));
  await new Promise((resolve) => setImmediate(resolve));
  const second = agentToolEntry.handler(input as never, context("call_2"));
  await new Promise((resolve) => setImmediate(resolve));
  const progress = events
    .filter((event) => event.type === SessionEventType.ToolCallProgress)
    .map((event) => ({ call: (event.payload as { toolCallId: string }).toolCallId, message: (event.payload as { mcpProgress?: { message?: string } }).mcpProgress?.message }));
  assert.deepEqual(progress, [{ call: "call_2", message: "Waiting for a free subagent slot (1 of 1 running, 1 waiting)" }]);
  holds.shift()!();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  holds.shift()!();
  await second;
});
