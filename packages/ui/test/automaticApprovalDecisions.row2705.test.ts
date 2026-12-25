import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAutomaticDecisions, describeAutomaticDecision } from "../src/lib/automaticApprovalDecisions.js";

test("lists approvals and refusals with their rating, skipping unreviewed calls", () => {
  const decisions = collectAutomaticDecisions([
    { kind: "toolCall", toolCallId: "a", toolName: "read_file", reviewerApproval: { risk: "low", reason: "Reads a project file." } },
    { kind: "toolCall", toolCallId: "b", toolName: "bash" },
    { kind: "toolCall", toolCallId: "c", toolName: "bash", reviewerDenial: { risk: "high", reason: "Deletes outside the project." } },
    { kind: "message" },
  ]);
  assert.deepEqual(decisions.map((d) => [d.toolCallId, d.decision, d.risk]), [["a", "approved", "low"], ["c", "refused", "high"]]);
  assert.equal(describeAutomaticDecision(decisions[1]!), "Refused bash (high risk): Deletes outside the project.");
});
