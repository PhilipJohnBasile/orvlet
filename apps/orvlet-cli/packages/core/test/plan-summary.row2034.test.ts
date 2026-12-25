// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plan-summary.row2034.test.ts
// Row 2034 (specs/plan-pr-summary.md): WritePlanSummary accepts a summary only for a finished plan.
import assert from "node:assert/strict";
import test from "node:test";
import { builtInTools } from "../src/tool/handlers/built-in-tool-entries.ts";
import { formatWritePlanSummaryModelContent, writePlanSummaryToolEntry } from "../src/tool/handlers/plan-summary.ts";
import { COMPACT_PROFILE_TOOL_NAMES } from "../src/tool/prompt-profile-tools.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const GOOD = "## Summary\nDoes the thing.\n\n## Changes\n- a\n\n## Testing\n- Step one: tests pass\n- Step two: lint clean";
const call = async (todos: Array<{ content: string; status: string }>, summary: string, withStore = true) =>
  (await writePlanSummaryToolEntry.handler({ summary }, {
    toolCallId: "c",
    traceId: "t",
    abortSignal: new AbortController().signal,
    workingDirectory: "/w",
    workspaceRoot: "/w",
    sessionId: "s1",
    ...(withStore ? { sessionStore: { readTodos: async () => todos } } : {}),
  } as unknown as ToolExecutionContext)) as Record<string, any>;
const done = (content: string) => ({ content, status: "completed", priority: "medium" });

test("row 2034: WritePlanSummary is a built-in read-only tool without approval, Full profile only", () => {
  assert.ok(builtInTools.includes(writePlanSummaryToolEntry));
  assert.equal(writePlanSummaryToolEntry.metadata.readOnly, true);
  assert.equal(writePlanSummaryToolEntry.metadata.needsApproval, false);
  assert.equal(writePlanSummaryToolEntry.metadata.sideEffectScope, "none");
  assert.equal(COMPACT_PROFILE_TOOL_NAMES.has("WritePlanSummary"), false);
  assert.match(writePlanSummaryToolEntry.metadata.description, /## Summary.*## Changes.*## Testing/su);
});

test("row 2034: a finished plan and a well-formed summary succeed with the step and item counts", async () => {
  const result = await call([done("Step one"), done("Step two")], GOOD);
  assert.deepEqual(result, { status: "success", steps: 2, testingItems: 2, title: "Does the thing" });
  assert.match(String(formatWritePlanSummaryModelContent(result)), /Recorded the plan summary \(2 steps, 2 verification items\)/u);
});

test("row 2034: no plan, an unfinished plan, a wrong form or a missing verification are refused with the reason", async () => {
  assert.match((await call([], GOOD)).error, /no plan in this session/u);
  const open = await call([done("Step one"), { content: "Step two", status: "in_progress" }, { content: "Step three", status: "pending" }], GOOD);
  assert.equal(open.status, "failed");
  assert.match(open.error, /The plan is not done: 2 of 3 steps remain \("Step two", "Step three"\)/u);
  assert.match((await call([done("a")], "## Summary\nx")).error, /exactly these headings/u);
  assert.match((await call([done("a"), done("b"), done("c")], GOOD)).error, /3 steps, 2 items found/u);
  assert.match((await call([done("a")], GOOD, false)).error, /SessionStorePort/u);
  assert.match(String(formatWritePlanSummaryModelContent({ status: "failed", error: "The plan is not done" })), /^WritePlanSummary failed: The plan is not done/u);
});
