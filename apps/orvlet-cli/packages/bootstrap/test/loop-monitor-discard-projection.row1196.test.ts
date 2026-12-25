// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/loop-monitor-discard-projection.row1196.test.ts
// Row 1196 (specs/loop-monitor.md, "Detection and actions"): when the loop monitor stops a step,
// the stop notice carries the discarded assistant message id and the projection retracts the
// step's provisional streamed tool rows instead of closing them as tool errors at turn end.
// These tests drive the projection directly with the event sequence the runtime emits, then
// rewind the discarded-then-retried turn to prove the retraction left the row indexes intact.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_loop_discard";
const BASE_TIME = 1_790_000_000_000;

function harness() {
  const projection = new ProductProjection(SESSION, "epoch");
  let sequence = 0;
  const apply = (type: SessionEventType, payload: Record<string, unknown>) => {
    sequence += 1;
    projection.applyEvent({
      id: `evt_${sequence}`,
      sessionId: SESSION,
      turnId: "turn_1",
      type,
      timestamp: new Date(BASE_TIME + sequence * 1_000),
      traceId: "trace",
      sequenceNumber: sequence,
      payload,
    } as unknown as SessionEvent);
  };
  const rows = () => projection.getSnapshot().rows.window;
  const toolRows = () => rows().filter((row): row is ToolCallRow => row.kind === "toolCall");
  const proposeRead = (assistantMessageId: string) =>
    apply(SessionEventType.ModelStreaming, {
      kind: "tool_input_start",
      delta: "",
      done: false,
      assistantMessageId,
      toolCallId: "call_discarded",
      toolName: "Read",
    });
  const loopStopNotice = (assistantMessageId: string) =>
    apply(SessionEventType.ReviewLoopResult, {
      kind: "loop",
      outcome: "concern",
      summary: "Stopped a loop in fixture-model: the text repeats. Asking again once.",
      discardedAssistantMessageId: assistantMessageId,
    });
  apply(SessionEventType.TurnStarted, { turnNumber: 1, input: "Create the file and explain", messageId: "msg_user" });
  return { projection, apply, rows, toolRows, proposeRead, loopStopNotice };
}

test("loop stop retracts the discarded step's provisional tool row and keeps the retry answer", () => {
  const { apply, rows, toolRows, proposeRead, loopStopNotice } = harness();
  proposeRead("msg_discarded");
  assert.equal(toolRows().length, 1);
  assert.equal(toolRows()[0]?.status, "inputStreaming");

  loopStopNotice("msg_discarded");
  assert.deepEqual(toolRows(), [], "the provisional row is removed with the discarded step");
  assert.ok(rows().some((row) => row.kind === "timelineMarker"), "the stop notice row is kept");

  apply(SessionEventType.ModelStreaming, { kind: "text_start", delta: "", done: false, assistantMessageId: "msg_retry", partId: "part_retry" });
  apply(SessionEventType.ModelStreaming, { kind: "text_delta", delta: "A short, direct answer.", done: false, assistantMessageId: "msg_retry", partId: "part_retry" });
  apply(SessionEventType.ModelStreaming, { kind: "text_end", delta: "", done: false, assistantMessageId: "msg_retry", partId: "part_retry" });
  apply(SessionEventType.TurnComplete, { response: "A short, direct answer.", tokenCount: 1, toolCallCount: 0, duration: 100, resultType: "success" });

  assert.deepEqual(toolRows(), [], "no error row is synthesized for the discarded proposal at turn end");
  const texts = rows().filter((row) => row.kind === "assistantText").map((row) => row.text);
  assert.deepEqual(texts, ["A short, direct answer."]);
});

test("rewind of a discarded-then-retried turn still truncates the turn", () => {
  const { apply, rows, toolRows, proposeRead, loopStopNotice } = harness();
  proposeRead("msg_discarded");
  loopStopNotice("msg_discarded");
  apply(SessionEventType.ModelStreaming, { kind: "text_start", delta: "", done: false, assistantMessageId: "msg_retry", partId: "part_retry" });
  apply(SessionEventType.ModelStreaming, { kind: "text_delta", delta: "A short, direct answer.", done: false, assistantMessageId: "msg_retry", partId: "part_retry" });
  apply(SessionEventType.TurnComplete, { response: "A short, direct answer.", tokenCount: 1, toolCallCount: 0, duration: 100, resultType: "success" });
  assert.ok(rows().length > 0);

  apply(SessionEventType.RewindTriggered, {
    scope: "conversation",
    targetMessageId: "msg_user",
    branchGeneration: 1,
    branchCutAfterMessageId: "msg_user",
  });
  assert.deepEqual(toolRows(), []);
  assert.ok(
    !rows().some((row) => row.kind === "assistantText"),
    `the rewound turn's rows are gone: ${JSON.stringify(rows().map((row) => row.kind))}`,
  );
});

test("a kept row interleaved after the proposal keeps truncation off: the proposal closes as cancelled", () => {
  const { apply, rows, toolRows, proposeRead, loopStopNotice } = harness();
  proposeRead("msg_discarded");
  // A kept row from another response lands after the provisional tool row before the notice.
  apply(SessionEventType.ModelStreaming, { kind: "text_start", delta: "", done: false, assistantMessageId: "msg_kept", partId: "part_kept" });
  apply(SessionEventType.ModelStreaming, { kind: "text_delta", delta: "Kept text.", done: false, assistantMessageId: "msg_kept", partId: "part_kept" });

  loopStopNotice("msg_discarded");
  assert.equal(toolRows().length, 1, "no truncation across the kept row");
  assert.equal(toolRows()[0]?.status, "cancelled");
  assert.equal(toolRows()[0]?.error, undefined);
  const texts = rows().filter((row) => row.kind === "assistantText").map((row) => row.text);
  assert.deepEqual(texts, ["Kept text."]);
});
