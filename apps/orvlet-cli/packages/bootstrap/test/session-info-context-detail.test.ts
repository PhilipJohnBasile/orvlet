// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-info-context-detail.test.ts
// The v4 projection carries the runtime's context detail and auto-compact threshold
// (specs/session-info-panel.md "Runtime measurement").
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { conversationSnapshotSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_session_info";
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

const detail = {
  autoCompactThresholdTokens: 154_000,
  mcpTools: [{ name: "search_issues", serverName: "github", tokens: 812 }],
  deferredTools: [{ name: "list_issues", serverName: "linear", tokens: 300 }],
  memoryFiles: [{ name: "AGENTS.md", path: "/repo/AGENTS.md", tokens: 420 }],
};

test("a main-session reply sets the threshold and detail; older events keep the threshold", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }));
  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "hi",
      querySource: "main_turn",
      stopReason: "stop",
      toolCallCount: 0,
      contextWindow: 200_000,
      usage: { inputTokens: 12_000, outputTokens: 20 },
      contextUsageBreakdown: [{ source: "messages", chars: 900 }],
      contextUsageDetail: detail,
    }),
  );
  const first = projection.getSnapshot();
  assert.equal(first.usage.contextWindow?.autoCompactThresholdTokens, 154_000);
  assert.deepEqual(first.usage.contextWindow?.detail, detail);
  assert.ok(conversationSnapshotSchema.safeParse(first).success, "the snapshot still validates");

  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "again",
      querySource: "main_turn",
      stopReason: "stop",
      toolCallCount: 0,
      contextWindow: 200_000,
      usage: { inputTokens: 13_000, outputTokens: 20 },
    }),
  );
  const second = projection.getSnapshot();
  assert.equal(second.usage.contextWindow?.autoCompactThresholdTokens, 154_000);
  assert.equal(second.usage.contextWindow?.detail, undefined, "a request without detail reports none");

  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "off",
      querySource: "main_turn",
      stopReason: "stop",
      toolCallCount: 0,
      contextWindow: 200_000,
      usage: { inputTokens: 13_500, outputTokens: 20 },
      contextUsageDetail: { ...detail, autoCompactThresholdTokens: null },
    }),
  );
  assert.equal(projection.getSnapshot().usage.contextWindow?.autoCompactThresholdTokens, null);
});

test("a subagent reply does not touch the task's context detail", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }));
  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "child",
      querySource: "subagent",
      stopReason: "stop",
      toolCallCount: 0,
      usage: { inputTokens: 500, outputTokens: 5 },
      contextUsageDetail: detail,
    }),
  );
  assert.equal(projection.getSnapshot().usage.contextWindow?.detail, undefined);
});
