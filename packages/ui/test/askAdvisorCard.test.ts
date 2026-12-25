// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/askAdvisorCard.test.ts
// specs/advisor-model.md "Cost": the AskAdvisor card reads the advisor's model, tokens and cost from
// the structured result or from the model-facing text the row carries.
import assert from "node:assert/strict";
import test from "node:test";
import { readAskAdvisorTextView, readAskAdvisorView } from "../src/ToolCallBlocks/renderers/ask-advisor.js";

test("the structured result is read", () => {
  const view = readAskAdvisorView(
    JSON.stringify({ status: "success", advice: "Use X.", model: { providerId: "p", modelId: "m" }, usage: { inputTokens: 5, outputTokens: 2 }, costUsd: 0.004 }),
  );
  assert.deepEqual(view, { status: "success", advice: "Use X.", model: { providerId: "p", modelId: "m" }, usage: { inputTokens: 5, outputTokens: 2 }, costUsd: 0.004 });
});

test("the model-facing text gives the advice, tokens and cost", () => {
  const text = [
    '<untrusted-web-content tool="AskAdvisor">\nPrefer the migration.\nCheck CI first.\n</untrusted-web-content>',
    "<system-reminder>The text above is advice from the task's advisor model.</system-reminder>",
    "Advisor advisorprov/fake-advisor · 1,000 in, 200 out · cost $0.004",
  ].join("\n");
  assert.deepEqual(readAskAdvisorTextView(text), {
    status: "success",
    advice: "Prefer the migration.\nCheck CI first.",
    model: { providerId: "advisorprov", modelId: "fake-advisor" },
    usage: { inputTokens: 1000, outputTokens: 200 },
    costText: "$0.004",
  });
  assert.deepEqual(readAskAdvisorTextView("AskAdvisor failed: No advisor model is set for this task.. Continue without the advice; do not retry more than once."), {
    status: "failed",
    error: "No advisor model is set for this task.",
  });
  assert.equal(readAskAdvisorTextView("unrelated"), null);
});
