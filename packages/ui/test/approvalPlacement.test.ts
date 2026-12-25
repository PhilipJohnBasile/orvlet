import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveApprovalPlacement, approvalToolCallId } from "../src/v4/approvalPlacement.js";

const rows = [{ kind: "toolCall", rowId: 1, toolCallId: "call-1" }] as unknown as ConversationRow[];
function interaction(toolCallId?: string, kind = "permission"): PendingInteraction {
  return { interactionId: "i", payload: { kind, toolCallId } } as unknown as PendingInteraction;
}

test("inline when the owning tool call is visible", () => {
  assert.deepEqual(
    resolveApprovalPlacement({ interaction: interaction("call-1"), rows, visibleToolCallIds: new Set(["call-1"]) }),
    { mode: "inline", toolCallId: "call-1" },
  );
});
test("docked when scrolled out of view, missing row, or no tool call", () => {
  assert.deepEqual(
    resolveApprovalPlacement({ interaction: interaction("call-1"), rows, visibleToolCallIds: new Set() }),
    { mode: "docked", reason: "anchor-offscreen" },
  );
  assert.deepEqual(
    resolveApprovalPlacement({ interaction: interaction("zzz"), rows, visibleToolCallIds: new Set(["zzz"]) }),
    { mode: "docked", reason: "no-anchor" },
  );
  assert.deepEqual(
    resolveApprovalPlacement({ interaction: interaction(), rows, visibleToolCallIds: new Set() }),
    { mode: "docked", reason: "no-tool-call" },
  );
  assert.equal(approvalToolCallId(interaction("call-1", "workspaceHookReview")), undefined);
});

test("row 2508: a pending prompt never hides the composer, inline or docked", async () => {
  const { composerHiddenByPendingPrompt } = await import("../src/v4/approvalPlacement.js");
  for (const promptIsInline of [true, false])
    assert.equal(composerHiddenByPendingPrompt({ blockingRequestId: "i", promptIsInline }), false);
});
