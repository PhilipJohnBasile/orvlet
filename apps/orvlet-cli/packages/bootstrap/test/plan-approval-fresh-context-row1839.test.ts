// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plan-approval-fresh-context-row1839.test.ts
// specs/plan-approval.md "Implement in a fresh context" (row 1839): the second approval option, how
// the broker turns it into a decision, that the model cannot claim it, and the model's instruction.
import assert from "node:assert/strict";
import test from "node:test";
import { createExitPlanModeApprovalQuestion } from "../src/orvlet-protocol-v4/product-projection-leaf-interaction-helpers.ts";
import { planApprovalResponseToBrokerResult } from "../src/orvlet-protocol/plan-approval-response.ts";
import { exitPlanModeToolEntry } from "../../core/src/tool/handlers/plan-mode.ts";

const INPUT = { plan: "- [ ] Parse\n- [ ] Test" };

test("the approval question offers Approve and Approve and implement in a fresh context", () => {
  const options = createExitPlanModeApprovalQuestion("Review this implementation plan.").options;
  assert.deepEqual(options.map((option) => option.value), ["approve", "implement_fresh_context"]);
  assert.match(options[1]!.label, /fresh context/u);
});

test("choosing the fresh context approves the plan and tells the tool, keeping edits and comments", () => {
  const plain = planApprovalResponseToBrokerResult(INPUT, { action: "accept", content: { answer: "implement_fresh_context" } });
  assert.equal(plain.decision, "modify");
  assert.deepEqual(plain.modifiedInput, { ...INPUT, implementInFreshContext: true });
  const edited = planApprovalResponseToBrokerResult(INPUT, {
    action: "accept",
    content: { answers: { "Review this implementation plan.": "implement_fresh_context" }, editedPlan: "- [ ] Parse first", planComments: [{ blockIndex: 0, blockExcerpt: "Parse", comment: "Fallback." }] },
  });
  assert.equal(edited.decision, "modify");
  assert.deepEqual(edited.modifiedInput, {
    plan: "- [ ] Parse first",
    planEditedByUser: true,
    approvalComments: [{ blockIndex: 0, blockExcerpt: "Parse", comment: "Fallback." }],
    implementInFreshContext: true,
  });
});

test("only the broker can say a fresh context was chosen: an ordinary approval strips the model's claim", () => {
  const claimed = planApprovalResponseToBrokerResult({ ...INPUT, implementInFreshContext: true }, { action: "accept", content: { answer: "approve" } });
  assert.equal(claimed.decision, "modify");
  assert.deepEqual(claimed.modifiedInput, INPUT);
  assert.equal(planApprovalResponseToBrokerResult(INPUT, { action: "decline" }).decision, "deny");
});

test("the tool leaves this task's todos alone and tells the model not to implement here", async () => {
  const todoWrites: unknown[] = [];
  const context = {
    toolCallId: "call_1",
    traceId: "t",
    abortSignal: new AbortController().signal,
    sessionId: "sess_a",
    sessionModePort: {
      getMode: () => "plan",
      isPlanEnabled: () => true,
      exitPlanMode: async () => ({ mode: "build", previousMode: "plan", planEnabled: false, previousPlanEnabled: true }),
    },
    sessionStore: { updateTodos: async (value: unknown) => void todoWrites.push(value) },
  };
  const output = await exitPlanModeToolEntry.handler({ ...INPUT, implementInFreshContext: true } as never, context as never);
  assert.equal((output as { implementInFreshContext?: boolean }).implementInFreshContext, true);
  assert.equal((output as { todos?: unknown }).todos, undefined);
  assert.deepEqual(todoWrites, [], "the plan's steps are not written into this task");
  const text = exitPlanModeToolEntry.formatModelContent!(output) as string;
  assert.match(text, /fresh context/u);
  assert.match(text, /Do not implement the plan in this task/u);
  assert.doesNotMatch(text, /Approved Plan/u);
  const ordinary = await exitPlanModeToolEntry.handler(INPUT as never, context as never);
  assert.match(exitPlanModeToolEntry.formatModelContent!(ordinary) as string, /You can now start coding/u);
  assert.equal(todoWrites.length, 1, "an ordinary approval still seeds the todo list");
});
