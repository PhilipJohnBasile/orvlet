import assert from "node:assert/strict";
import test from "node:test";
import { goalStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationGoalIterationSummaries,
  formatConversationGoalBudget,
  getConversationGoalTitle,
  stripGoalBudgetFlags,
} from "../src/v4/conversationGoalSummaryModel.js";

// specs/model-cost-and-budgets.md "Goal budget": the goal chip shows the objective without the
// budget flags the user typed, and the budgets as separate metadata.
function goal(overrides: Record<string, unknown>) {
  return goalStateSchema.parse({
    objective: "Name one color",
    status: "active",
    iteration: 0,
    verifications: [],
    ...overrides,
  });
}

test("budget flags are stripped from the goal title", () => {
  assert.equal(stripGoalBudgetFlags("--cost $0.001 Name one color"), "Name one color");
  assert.equal(stripGoalBudgetFlags("--tokens 200k --cost=2.50 Fix it"), "Fix it");
  assert.equal(stripGoalBudgetFlags("Reduce --cost of the build"), "Reduce --cost of the build");
  // A title from an earlier build that repeated the flags.
  assert.equal(
    getConversationGoalTitle(goal({ summaryTitle: "--cost $0.001 Name one color" })),
    "Name one color",
  );
  assert.equal(getConversationGoalTitle(goal({ summaryTitle: null })), "Name one color");
  assert.equal(getConversationGoalTitle(goal({ summaryTitle: "Pick a color" })), "Pick a color");
  assert.equal(
    buildConversationGoalIterationSummaries(goal({ summaryTitle: "--tokens 5k Name one color" }))[0]
      ?.title,
    "Name one color",
  );
});

test("goal budgets are chip metadata", () => {
  assert.equal(formatConversationGoalBudget(goal({})), null);
  assert.equal(formatConversationGoalBudget(goal({ tokenBudget: null, costBudgetUsd: null })), null);
  assert.equal(formatConversationGoalBudget(goal({ costBudgetUsd: 0.001 })), "$0.001");
  assert.equal(
    formatConversationGoalBudget(goal({ tokenBudget: 200_000, costBudgetUsd: 2.5 })),
    "200K tokens · $2.50",
  );
});

test("goal snapshots from earlier agents without budgets still parse", () => {
  const parsed = goal({});
  assert.equal(parsed.tokenBudget, undefined);
  assert.equal(parsed.costBudgetUsd, undefined);
});
