// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/planFreshContext.test.ts
// Row 1839 (specs/plan-approval.md "Implement in a fresh context"): the usage shown next to the
// option, and the new task's first message built from the plan the user approved.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletElicitationRequest } from "@orvlet/shared";
import { freshContextStartPrompt, freshContextUsageFigures, withFreshContextUsage } from "../src/v4/planFreshContext.js";

const request = {
  type: "elicitation_request",
  taskId: "sess_a",
  requestId: "i1",
  message: "Review this implementation plan.",
  options: [
    { value: "approve", label: "Approve", description: "Exit plan mode and start implementation." },
    { value: "implement_fresh_context", label: "Approve and implement in a fresh context", description: "x" },
  ],
  questions: [
    {
      question: "Review this implementation plan.",
      header: "Plan",
      options: [
        { value: "approve", label: "Approve", description: "Exit plan mode and start implementation." },
        { value: "implement_fresh_context", label: "Approve and implement in a fresh context", description: "x" },
      ],
    },
  ],
} as unknown as OrvletElicitationRequest;

test("the fresh-context option shows the current context usage; the other option is untouched", () => {
  const figures = freshContextUsageFigures(
    { usedTokens: 124_000, maxTokens: 200_000, autoCompactThresholdTokens: null },
    { percent: (value) => `${Math.round(value * 100)}%`, tokens: (value) => `${Math.round(value / 1000)}k` },
  );
  assert.deepEqual(figures, { used: "124k", total: "200k", percent: "62%" });
  const patched = withFreshContextUsage(request, { base: "Start a new task with only the plan.", usage: "This task has used 62% of its context." });
  const fresh = patched.questions![0]!.options!.find((option) => option.value === "implement_fresh_context")!;
  assert.equal(fresh.description, "Start a new task with only the plan. This task has used 62% of its context.");
  assert.equal(patched.options!.find((option) => option.value === "implement_fresh_context")!.description, fresh.description);
  assert.equal(patched.questions![0]!.options!.find((option) => option.value === "approve")!.description, "Exit plan mode and start implementation.");
  assert.equal(freshContextUsageFigures(undefined, { percent: String, tokens: String }), undefined);
  assert.equal(freshContextUsageFigures({ usedTokens: 0, maxTokens: 10, autoCompactThresholdTokens: null }, { percent: String, tokens: String }), undefined);
  assert.equal(withFreshContextUsage(request, { base: "Only this." }).questions![0]!.options![1]!.description, "Only this.");
});

test("the new task carries only the approved plan, the user's edited version when there is one", () => {
  const fresh = { answers: { "Review this implementation plan.": "implement_fresh_context" } };
  const prompt = freshContextStartPrompt(fresh, { pending: { plan: "- [ ] Parse\n- [ ] Test" } });
  assert.match(prompt ?? "", /^Implement the following plan\./u);
  assert.match(prompt ?? "", /## Approved plan\n\n- \[ \] Parse\n- \[ \] Test$/u);
  assert.match(freshContextStartPrompt({ answer: "implement_fresh_context" }, { pending: { plan: "old" }, edited: "- [ ] Edited" }) ?? "", /- \[ \] Edited$/u);
  assert.equal(freshContextStartPrompt({ answer: "approve" }, { pending: { plan: "p" } }), undefined, "an ordinary approval starts nothing");
  assert.equal(freshContextStartPrompt({ answer: "implement_fresh_context" }, { pending: {} }), undefined, "no plan text, no task");
  assert.equal(freshContextStartPrompt(undefined, { pending: { plan: "p" } }), undefined);
});
