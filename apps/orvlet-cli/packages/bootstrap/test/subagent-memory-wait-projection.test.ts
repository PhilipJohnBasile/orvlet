// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-memory-wait-projection.test.ts
// specs/local-model-agent-aids.md "Memory admission for local subagents": a subagent row shows
// Waiting for memory between the two subagent_message notices and never after it stops.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_memory_wait";
const BASE_TIME = 1_790_000_000_000;
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type,
    timestamp: new Date(BASE_TIME + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

function subagentRow(projection: ProductProjection) {
  const row = projection.getSnapshot().rows.window.find((candidate) => candidate.kind === "subagent");
  assert.ok(row && row.kind === "subagent");
  return row;
}

function startSubagent(): ProductProjection {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(
    event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }),
  );
  projection.applyEvent(
    event(SessionEventType.SubagentSpawned, {
      agentId: "agent_1",
      agentType: "general-purpose",
      childSessionId: "child_1",
      description: "Look around",
      parentToolCallId: "call_agent",
      status: "running",
    }),
  );
  return projection;
}

test("the subagent row carries memoryWait while it waits and drops it when admitted", () => {
  const projection = startSubagent();
  assert.equal(subagentRow(projection).memoryWait, undefined);
  const waiting = event(SessionEventType.SubagentMessage, {
    agentId: "agent_1",
    childSessionId: "child_1",
    memoryWait: true,
    model: "local/qwen",
  });
  projection.applyEvent(waiting);
  assert.deepEqual(subagentRow(projection).memoryWait, { startedAt: waiting.timestamp.getTime() });
  assert.equal(subagentRow(projection).summaryText, "Look around");
  projection.applyEvent(
    event(SessionEventType.SubagentMessage, { agentId: "agent_1", memoryWait: false, waitedMs: 5 }),
  );
  assert.equal(subagentRow(projection).memoryWait, undefined);
});

test("a subagent that stops while waiting no longer shows the wait", () => {
  const projection = startSubagent();
  projection.applyEvent(
    event(SessionEventType.SubagentMessage, { agentId: "agent_1", memoryWait: true }),
  );
  projection.applyEvent(
    event(SessionEventType.SubagentStopped, {
      agentId: "agent_1",
      childSessionId: "child_1",
      status: "cancelled",
    }),
  );
  const row = subagentRow(projection);
  assert.equal(row.memoryWait, undefined);
  assert.equal(row.status, "cancelled");
});

// specs/local-model-agent-aids.md "Parallel request slots": Waiting for a free slot uses the
// same pattern with `slotWait`.
test("the subagent row carries slotWait while it waits for a free slot", () => {
  const projection = startSubagent();
  const waiting = event(SessionEventType.SubagentMessage, {
    agentId: "agent_1",
    childSessionId: "child_1",
    slotWait: true,
    provider: "ollama",
    limit: 1,
  });
  projection.applyEvent(waiting);
  assert.deepEqual(subagentRow(projection).slotWait, { startedAt: waiting.timestamp.getTime() });
  assert.equal(subagentRow(projection).memoryWait, undefined);
  projection.applyEvent(event(SessionEventType.SubagentMessage, { agentId: "agent_1", slotWait: false, waitedMs: 9 }));
  assert.equal(subagentRow(projection).slotWait, undefined);
  projection.applyEvent(event(SessionEventType.SubagentMessage, { agentId: "agent_1", slotWait: true }));
  projection.applyEvent(
    event(SessionEventType.SubagentStopped, { agentId: "agent_1", childSessionId: "child_1", status: "cancelled" }),
  );
  assert.equal(subagentRow(projection).slotWait, undefined);
});
