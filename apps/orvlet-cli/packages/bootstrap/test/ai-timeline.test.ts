// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/ai-timeline.test.ts
// One timeline for every AI (specs/multi-ai-chat.md): a turn says who carried it out, the snapshot
// carries the current AI and its capabilities, and a child finishing never closes the parent's turn.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { acpAgentCapabilities, type AiAttribution } from "@orvlet/shared/ai-participants";
import { sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_ai_timeline";
let sequence = 0;

function event(type: SessionEventType, payload: unknown, turnId = "turn_1"): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId,
    type,
    timestamp: new Date(1_790_000_000_000 + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

const agent: AiAttribution = { runner: "external", id: "fake", integration: "fake", title: "Fake Agent", location: "agent" };

function header(projection: ProductProjection) {
  const row = projection.getSnapshot().rows.window.find((candidate) => candidate.kind === "turnHeader");
  assert.ok(row && row.kind === "turnHeader");
  return row;
}

test("a turn header carries who carried out the turn", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hi", messageId: "m1", ai: agent }));
  assert.deepEqual(header(projection).ai, agent);
});

test("a turn from before attribution has none", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hi", messageId: "m1" }));
  assert.equal("ai" in header(projection), false);
});

test("config.ai follows the runtime and a malformed payload changes nothing", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  const current = { ai: agent, capabilities: acpAgentCapabilities({ loadSession: true, image: false }) };
  projection.applyEvent(event(SessionEventType.AiChanged, current));
  assert.deepEqual(projection.getSnapshot().config.ai, current);
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);
  projection.applyEvent(event(SessionEventType.AiChanged, { ai: { id: "x" } }));
  assert.deepEqual(projection.getSnapshot().config.ai, current);
});

test("a child finishing leaves the parent's turn running", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "go", messageId: "m1", ai: agent }));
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
  projection.applyEvent(
    event(SessionEventType.SubagentStopped, { agentId: "agent_1", childSessionId: "child_1", status: "completed" }),
  );
  assert.equal(header(projection).state, "running");
  assert.equal(projection.getSnapshot().control.phase === "idle", false);
  projection.applyEvent(event(SessionEventType.TurnComplete, { response: "done", resultType: "success" }));
  assert.equal(header(projection).state, "completedSuccess");
});
