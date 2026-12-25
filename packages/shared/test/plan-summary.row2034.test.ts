// Run with: pnpm exec tsx --test packages/shared/test/plan-summary.row2034.test.ts
// Row 2034 (specs/plan-pr-summary.md): the summary form, its validation against the plan and the suggested title.
import assert from "node:assert/strict";
import test from "node:test";
import { findPlanSummary, parsePlanSummary, planSummaryTitle, validatePlanSummary } from "../src/plan-summary.ts";

const GOOD = [
  "## Summary",
  "Adds the plan summary tool. It writes the pull request body.",
  "",
  "## Changes",
  "- New tool WritePlanSummary",
  "- Create pull request prefilled",
  "",
  "## Testing",
  "- Step 1: unit tests, 9 of 9 pass",
  "- Step 2: Electron run passed",
  "1. Step 3: lint clean",
].join("\n");

test("row 2034: the three headings in order with content parse; Testing items are counted", () => {
  const parsed = parsePlanSummary(GOOD);
  assert.ok(parsed.ok);
  assert.equal(parsed.summary.sections.Summary, "Adds the plan summary tool. It writes the pull request body.");
  assert.equal(parsed.summary.testingItems.length, 3);
  assert.equal(planSummaryTitle(parsed.summary), "Adds the plan summary tool");
});

test("row 2034: a wrong form is refused with the reason", () => {
  const cases: Array<[string, RegExp]> = [
    ["", /empty/u],
    ["Intro\n## Summary\nx\n## Changes\ny\n## Testing\n- z", /nothing may come before/u],
    ["## Summary\nx\n## Testing\n- z\n## Changes\ny", /exactly these headings in this order/u],
    ["## Summary\nx\n## Changes\ny", /Found: ## Summary, ## Changes/u],
    ["## Summary\nx\n## Changes\n\n## Testing\n- z", /## Changes section is empty/u],
    [`## Summary\nx\n## Changes\ny\n## Testing\n${"- a\n".repeat(5_000)}`, /longer than 16000/u],
  ];
  for (const [text, reason] of cases) {
    const parsed = parsePlanSummary(text);
    assert.ok(!parsed.ok, text.slice(0, 30));
    assert.match(parsed.ok ? "" : parsed.error, reason);
  }
  const fenced = parsePlanSummary("## Summary\nx\n```\n## Changes\n```\n## Changes\ny\n## Testing\n- z");
  assert.ok(fenced.ok, "a heading inside a code fence is text");
});

test("row 2034: Testing must verify every plan step", () => {
  assert.ok(validatePlanSummary(GOOD, { stepCount: 3 }).ok);
  const short = validatePlanSummary(GOOD, { stepCount: 4 });
  assert.ok(!short.ok);
  assert.match(short.ok ? "" : short.error, /4 steps, 3 items found/u);
  assert.ok(validatePlanSummary(GOOD.replace(/- Step 2.*\n/u, "").replace(/1\. Step 3.*/u, ""), { stepCount: 1 }).ok, "one item is enough for a one-step plan");
});

test("row 2034: the title is the first sentence, cut at 72 characters; the newest valid summary row wins", () => {
  const long = parsePlanSummary(`## Summary\n${"word ".repeat(30)}end\n## Changes\nc\n## Testing\n- t`);
  assert.ok(long.ok);
  assert.ok(planSummaryTitle(long.summary).length <= 72);
  assert.ok(planSummaryTitle(long.summary).endsWith("…"));
  const rows = [
    { kind: "toolCall", toolName: "WritePlanSummary", status: "success", input: { summary: GOOD } },
    { kind: "toolCall", toolName: "WritePlanSummary", status: "error", input: { summary: GOOD.replace("Adds", "Changed") } },
    { kind: "toolCall", toolName: "WritePlanSummary", status: "success", input: { summary: "not valid" } },
    { kind: "toolCall", toolName: "Read", status: "success", input: { summary: GOOD } },
  ];
  assert.equal(findPlanSummary(rows)?.text, GOOD, "errors, invalid text and other tools are skipped");
  assert.equal(findPlanSummary([]), null);
});
