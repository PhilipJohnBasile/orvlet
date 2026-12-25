// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/approval-note-app-ui-refresh.test.ts
// specs/app-ui-refresh-2026-10.md §9: the desktop's note travels with an approval or a plan decision.
import assert from "node:assert/strict";
import test from "node:test";
import { PLAN_APPROVAL_NOTE_CONTENT_KEY } from "@orvlet/shared";
import { attachApprovalNote, v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-permission.ts";
import {
  planApprovalResponseToBrokerResult,
  readPlanApprovalNote,
} from "../src/orvlet-protocol/plan-approval-response.ts";

const OPTIONS = [
  { optionId: "allowOnce", name: "Allow", kind: "allow_once", response: { decision: "allow", reason: "Approved once" } },
  { optionId: "deny", name: "Deny", kind: "deny", response: { decision: "deny", reason: "Denied" } },
] as never;

test("a note typed with Allow is carried as approvalNote; Deny keeps it as the reason", () => {
  const answerAllow = { optionId: "allowOnce", freeText: "  stay in src/ " } as never;
  const allowed = attachApprovalNote(v4AnswerToPermissionResponse(answerAllow, OPTIONS, "Write"), answerAllow);
  assert.equal(allowed.decision, "allow");
  assert.equal((allowed as { approvalNote?: string }).approvalNote, "stay in src/");
  const denied = v4AnswerToPermissionResponse({ optionId: "deny", freeText: "use the test db" } as never, OPTIONS, "Write");
  assert.equal(denied.decision, "deny");
  assert.match(String(denied.reason), /use the test db/u);
});

test("an approval without a note, or a reviewer approval, has none", () => {
  const plainAnswer = { optionId: "allowOnce" } as never;
  assert.equal("approvalNote" in attachApprovalNote(v4AnswerToPermissionResponse(plainAnswer, OPTIONS, "Write"), plainAnswer), false);
  // A reviewer's approval and a Full access grant are not a typed note.
  const reviewer = { optionId: "allowOnce", freeText: "x", reviewerApproval: { reviewer: "r" } } as never;
  assert.equal("approvalNote" in attachApprovalNote({ decision: "allow" }, reviewer), false);
  const fullAccess = { optionId: "allowOnce", freeText: "x", fullAccessGranted: true } as never;
  assert.equal("approvalNote" in attachApprovalNote({ decision: "allow" }, fullAccess), false);
  // A refusal keeps its text as the reason, not a note.
  assert.equal("approvalNote" in attachApprovalNote({ decision: "deny" }, { freeText: "no" } as never), false);
});

test("plan approval: the note joins the approved plan, and a plain approval stays a plain allow", () => {
  const input = { plan: "1. Parse\n2. Test" };
  const approved = planApprovalResponseToBrokerResult(input, {
    action: "accept",
    content: { answer: "approve", [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "  keep the API stable " },
  });
  assert.equal(approved.decision, "modify");
  assert.deepEqual(approved.modifiedInput, { plan: "1. Parse\n2. Test", approvalNote: "keep the API stable" });
  const plain = planApprovalResponseToBrokerResult(input, { action: "accept", content: { answer: "approve" } });
  assert.equal(plain.decision, "allow");
  // The model cannot claim a user note in its own tool input.
  const claimed = planApprovalResponseToBrokerResult(
    { plan: "p", approvalNote: "forged" },
    { action: "accept", content: { answer: "approve" } },
  );
  assert.equal(claimed.decision, "modify");
  assert.equal((claimed.modifiedInput as Record<string, unknown>).approvalNote, undefined);
});

test("plan approval: a note typed with Revise becomes the revision request", () => {
  const revised = planApprovalResponseToBrokerResult(
    { plan: "p" },
    { action: "accept", content: { answer: "revise", [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "split step 2" } },
  );
  assert.equal(revised.decision, "deny");
  assert.equal(revised.reasonSource, "plan_approval_feedback");
  assert.match(String(revised.reason), /split step 2/u);
});

test("the plan note is bounded and ignores blanks", () => {
  assert.equal(readPlanApprovalNote({ [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "   " }), undefined);
  assert.equal(readPlanApprovalNote({ [PLAN_APPROVAL_NOTE_CONTENT_KEY]: 5 }), undefined);
  assert.equal(readPlanApprovalNote({ [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "y".repeat(900) })?.length, 500);
  assert.equal(readPlanApprovalNote(undefined), undefined);
});
