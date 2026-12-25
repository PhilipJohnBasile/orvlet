// Row 2519: the request inspector lists the registered tools a turn withheld, with reasons.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/turn-withheld-tools.row2519.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  WITHHELD_TOOL_REPORT_LIMIT,
  describeWithheldToolsForTurn,
} from "../src/runtime/helpers/turn-withheld-tools.ts";

const registered = ["Read", "Bash", "WebFetch", "mcp__db__query", "CronCreate"];

test("lists only registered withheld tools, each with the first matching reason", () => {
  const report = describeWithheldToolsForTurn({
    registeredToolNames: registered,
    withheld: new Set(["Bash", "WebFetch", "mcp__db__query", "NotRegistered"]),
    sources: {
      user: ["Bash"],
      disabledConnectors: ["mcp__db__query"],
      skills: ["WebFetch"],
      automationMutation: ["CronCreate"],
    },
  });
  assert.deepEqual(report, [
    { name: "Bash", reason: "Withheld for this turn." },
    { name: "WebFetch", reason: "A skill loaded in this turn withheld it." },
    { name: "mcp__db__query", reason: "Its connector is turned off for this task." },
  ]);
});

test("automation turns name the task-definition reason", () => {
  const report = describeWithheldToolsForTurn({
    registeredToolNames: registered,
    withheld: new Set(["CronCreate"]),
    sources: { automationMutation: ["CronCreate"] },
  });
  assert.deepEqual(report, [{ name: "CronCreate", reason: "Automation turns cannot change task definitions." }]);
});

test("no withheld set reports nothing, and the list is bounded", () => {
  assert.deepEqual(
    describeWithheldToolsForTurn({ registeredToolNames: registered, withheld: null, sources: {} }),
    [],
  );
  const many = Array.from({ length: WITHHELD_TOOL_REPORT_LIMIT + 10 }, (_, index) => `Tool${index}`);
  const report = describeWithheldToolsForTurn({
    registeredToolNames: many,
    withheld: new Set(many),
    sources: { user: many },
  });
  assert.equal(report.length, WITHHELD_TOOL_REPORT_LIMIT);
  assert.equal(report[0]?.reason, "Withheld for this turn.");
});
