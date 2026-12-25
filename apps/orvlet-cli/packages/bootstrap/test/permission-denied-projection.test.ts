// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/permission-denied-projection.test.ts
// specs/approval-reviewer.md, "Shell policy": a blocked command never runs, and the timeline shows
// the call as denied with the reason. The executor emits only `permission_denied` for such a call
// (no tool result event), so the projected row must carry the reason itself.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_permission_denied";
const REASON = "Blocked by your shell policy: Rule 1 forbids reading the forbidden marker.";

function harness() {
  const projection = new ProductProjection(SESSION, "epoch");
  let sequence = 0;
  const apply = (type: string, payload: Record<string, unknown>) => {
    sequence += 1;
    projection.applyEvent({
      id: `evt_${sequence}`,
      sessionId: SESSION,
      turnId: "turn_1",
      type,
      timestamp: new Date(1_790_000_000_000 + sequence),
      traceId: "trace",
      sequenceNumber: sequence,
      payload,
    } as unknown as SessionEvent);
  };
  apply(SessionEventType.TurnStarted, { turnNumber: 1, input: "show both files", messageId: "msg_1" });
  apply(SessionEventType.ToolCallScheduled, {
    toolCallId: "call_forbidden",
    toolName: "Bash",
    input: { command: "cat marker-forbidden.txt", description: "Show the forbidden file" },
  });
  const row = () =>
    projection
      .getSnapshot()
      .rows.window.find(
        (candidate): candidate is ToolCallRow =>
          candidate.kind === "toolCall" && candidate.toolCallId === "call_forbidden",
      );
  return { projection, apply, row };
}

test("a call the shell policy blocked is projected as denied with the reason", () => {
  const { apply, row } = harness();
  assert.equal(row()?.status, "inputStreaming");
  apply(SessionEventType.PermissionDenied, {
    toolCallId: "call_forbidden",
    toolName: "Bash",
    reason: REASON,
    inputSummary: "cat marker-forbidden.txt",
  });
  const denied = row();
  assert.equal(denied?.status, "error");
  assert.deepEqual(denied?.error, { code: "permission_denied", message: REASON });
  assert.equal(typeof denied?.endedAt, "number");
});

test("a denial without a reason still names the tool, and clears a pending approval", () => {
  const { projection, apply, row } = harness();
  apply(SessionEventType.PermissionRequested, {
    requestId: "perm_1",
    toolCallId: "call_forbidden",
    toolName: "Bash",
    reason: "Tool has side effects and requires approval",
    input: { command: "cat marker-forbidden.txt" },
  });
  assert.equal(row()?.status, "pendingApproval");
  assert.equal(projection.getSnapshot().pendingInteractions.length, 1);
  apply(SessionEventType.PermissionDenied, { toolCallId: "call_forbidden", toolName: "Bash", reason: "  " });
  const denied = row();
  assert.equal(denied?.status, "error");
  assert.deepEqual(denied?.error, { code: "permission_denied", message: "Permission denied for Bash." });
  assert.equal(denied?.approvalInteractionId, undefined);
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0);
});

test("the user's own Deny answer still stops the call without an error", () => {
  const { apply, row } = harness();
  apply(SessionEventType.PermissionRequested, {
    requestId: "perm_2",
    toolCallId: "call_forbidden",
    toolName: "Bash",
    reason: "Tool has side effects and requires approval",
    input: { command: "cat marker-forbidden.txt" },
  });
  apply(SessionEventType.PermissionResolved, {
    requestId: "perm_2",
    toolCallId: "call_forbidden",
    decision: "deny",
    reason: "Denied",
  });
  assert.equal(row()?.status, "cancelled");
  assert.equal(row()?.error, undefined);
});

test("Auto-review refusal receipts survive permission settlement and tool-row replay", () => {
  const { projection, apply, row } = harness();
  apply(SessionEventType.PermissionRequested, { requestId: "auto_1", toolCallId: "call_forbidden", toolName: "Bash", input: { command: "cat marker-forbidden.txt" } });
  const reviewerDenial = { risk: "high", reason: "Read the permitted marker instead.", paused: true };
  apply(SessionEventType.PermissionResolved, { requestId: "auto_1", toolCallId: "call_forbidden", decision: "deny", reviewerDenial });
  assert.deepEqual(row()?.reviewerDenial, { ...reviewerDenial, interactionId: "auto_1" });
  assert.equal(row()?.status, "cancelled");
  assert.equal(row()?.userDenied, undefined);
  assert.equal(row()?.reviewerApproval, undefined);
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0);
});
