// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-context-meter-row1662.test.ts
// specs/agent-profiles.md "Automatic compaction" (ledger row 1662): a subagent's own session gets a
// context meter with its agent's automatic compaction threshold; the main session's meter carries
// its own threshold; sidecar requests (titles) move neither.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

let sequence = 0;
function event(sessionId: string, type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId,
    turnId: "turn_1",
    type,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

test("a subagent session's model requests fill its context meter with the agent's threshold", () => {
  const child = "sess_child_meter";
  const projection = new ProductProjection(child, "epoch");
  projection.applyEvent(event(child, SessionEventType.TurnStarted, { turnNumber: 1, input: "Read the notes", messageId: "msg_user" }));
  projection.applyEvent(
    event(child, SessionEventType.ModelComplete, {
      content: "",
      querySource: "subagent",
      stopReason: "tool-calls",
      toolCallCount: 1,
      contextWindow: 131_072,
      autoCompactThresholdTokens: 1_000,
      usage: { inputTokens: 1_850, outputTokens: 20 },
    }),
  );
  const usage = projection.getSnapshot().usage;
  assert.deepEqual(usage.contextWindow, { usedTokens: 1_870, maxTokens: 131_072, autoCompactThresholdTokens: 1_000 });
  assert.equal(usage.cumulative.inputTokens, 1_850);

  // A title request does not move the meter.
  projection.applyEvent(
    event(child, SessionEventType.ModelComplete, {
      content: "Notes",
      querySource: "session_title",
      stopReason: "stop",
      contextWindow: 131_072,
      usage: { inputTokens: 90, outputTokens: 2 },
    }),
  );
  assert.equal(projection.getSnapshot().usage.contextWindow?.usedTokens, 1_870);
});

test("an older subagent event without a window keeps the meter as it was", () => {
  const child = "sess_child_old";
  const projection = new ProductProjection(child, "epoch");
  projection.applyEvent(
    event(child, SessionEventType.ModelComplete, {
      content: "",
      querySource: "subagent",
      stopReason: "stop",
      usage: { inputTokens: 500, outputTokens: 5 },
    }),
  );
  assert.equal(projection.getSnapshot().usage.contextWindow, null);
  assert.equal(projection.getSnapshot().usage.cumulative.inputTokens, 500);
});

test("the main session's meter carries its own threshold", () => {
  const main = "sess_main_meter";
  const projection = new ProductProjection(main, "epoch");
  projection.applyEvent(event(main, SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }));
  projection.applyEvent(
    event(main, SessionEventType.ModelComplete, {
      content: "hi",
      querySource: "main_turn",
      stopReason: "stop",
      toolCallCount: 0,
      contextWindow: 131_072,
      autoCompactThresholdTokens: 97_000,
      usage: { inputTokens: 4_000, outputTokens: 10 },
    }),
  );
  assert.equal(projection.getSnapshot().usage.contextWindow?.autoCompactThresholdTokens, 97_000);
  assert.equal(projection.getSnapshot().usage.contextWindow?.usedTokens, 4_010);
});
