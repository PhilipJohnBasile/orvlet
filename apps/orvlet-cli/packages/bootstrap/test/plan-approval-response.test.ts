// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plan-approval-response.test.ts
// Plan approval answers with block comments (specs/plan-approval.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPlanRevisionFeedback,
  planApprovalResponseToBrokerResult,
  readPlanApprovalComments,
} from "../src/orvlet-protocol/plan-approval-response.ts";

const INPUT = { plan: "1. Parse\n2. Test" };
const COMMENTS = [
  { blockIndex: 0, blockExcerpt: "1. Parse", comment: "Keep the old parser as a fallback." },
];

test("Approve without comments allows the tool as before", () => {
  const result = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answers: { "Review this implementation plan.": "approve" } },
  });
  assert.equal(result.decision, "allow");
  assert.equal(result.modifiedInput, undefined);
});

test("Approve with comments runs the tool with approvalComments added to its input", () => {
  const result = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answer: "approve", planComments: COMMENTS },
  });
  assert.equal(result.decision, "modify");
  assert.deepEqual(result.modifiedInput, { ...INPUT, approvalComments: COMMENTS });
});

test("Revise sends feedback and comments as the follow-up message", () => {
  const typed = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answer: "Split step 2.", planComments: COMMENTS },
  });
  assert.equal(typed.decision, "deny");
  assert.equal(typed.reasonSource, "plan_approval_feedback");
  assert.equal(
    typed.reason,
    'Split step 2.\n\nComments on parts of the plan:\n- On block 1 ("1. Parse"): Keep the old parser as a fallback.',
  );
  const commentsOnly = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answer: "revise", planComments: COMMENTS },
  });
  assert.equal(commentsOnly.reasonSource, "plan_approval_feedback");
  assert.match(String(commentsOnly.reason), /^Please revise the plan to address my comments\./);
  const feedbackOnly = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answer: "Use SQLite." },
  });
  assert.equal(feedbackOnly.reason, "Use SQLite.");
});

test("an invalid comment list is dropped as a whole and the answer still counts", () => {
  assert.deepEqual(readPlanApprovalComments({ planComments: [{ blockIndex: -1, comment: "x" }] }), []);
  assert.deepEqual(readPlanApprovalComments({ planComments: "nope" }), []);
  const result = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answer: "approve", planComments: [{ blockIndex: 0, blockExcerpt: "", comment: "" }] },
  });
  assert.equal(result.decision, "allow");
  // "revise" with no comments and no text is not feedback.
  assert.equal(buildPlanRevisionFeedback("revise", []), undefined);
});

test("declining or an empty answer is a plain deny", () => {
  assert.equal(planApprovalResponseToBrokerResult(INPUT, { action: "decline" }).decision, "deny");
  const empty = planApprovalResponseToBrokerResult(INPUT, { action: "accept", content: {} });
  assert.equal(empty.decision, "deny");
  assert.equal(empty.reasonSource, undefined);
});
