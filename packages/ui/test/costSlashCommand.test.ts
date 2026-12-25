import assert from "node:assert/strict";
import test from "node:test";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import { parseAutomationBudgetDraft } from "../src/settings/AutomationBudgetFields.js";

// specs/model-cost-and-budgets.md "/cost".
test("/cost is a local command without arguments", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/cost"), { kind: "cost", displayText: "/cost" });
  assert.deepEqual(parseV4VisibleSlashCommand("  /COST  "), { kind: "cost", displayText: "/COST" });
  // With arguments or attachments it is ordinary text for the model.
  assert.equal(parseV4VisibleSlashCommand("/cost of living"), null);
  assert.equal(parseV4VisibleSlashCommand("/cost", [{}]), null);
});

test("goal budget flags travel with the objective to the runtime", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/goal --tokens 50k Fix it"), {
    kind: "sendGoalCommand",
    objective: "--tokens 50k Fix it",
    displayText: "/goal --tokens 50k Fix it",
  });
});

// specs/model-cost-and-budgets.md "Automation budget".
test("automation budget inputs: empty is unlimited, invalid blocks saving", () => {
  assert.equal(parseAutomationBudgetDraft({ tokens: "", cost: " " }), undefined);
  assert.deepEqual(parseAutomationBudgetDraft({ tokens: "200k", cost: "" }), { tokenBudget: 200_000 });
  assert.deepEqual(parseAutomationBudgetDraft({ tokens: "", cost: "$1.50" }), { costBudgetUsd: 1.5 });
  assert.equal(parseAutomationBudgetDraft({ tokens: "0", cost: "" }), null);
  assert.equal(parseAutomationBudgetDraft({ tokens: "", cost: "free" }), null);
});
