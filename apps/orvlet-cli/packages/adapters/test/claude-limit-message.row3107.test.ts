// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/claude-limit-message.row3107.test.ts
// Row 3107: the external Claude limit notice names the limit and the reset time the tool reports.
import assert from "node:assert/strict";
import test from "node:test";
import { describeClaudeLimit, formatResetTime, isSubscriptionLimit } from "../src/external-agent/claude-limit-message.ts";

test("free text keeps the tool's own words (which limit, reset time)", () => {
  const text = "5-hour limit reached ∙ resets 5pm (America/New_York)";
  assert.equal(describeClaudeLimit(text), text);
  const weekly = "Weekly limit reached for Opus ∙ resets Mon 9am";
  assert.equal(describeClaudeLimit(weekly), weekly);
});

test("a Unix reset time after a bar becomes a readable reset time in the given zone", () => {
  assert.equal(describeClaudeLimit("Claude AI usage limit reached|1767225600", "UTC"), "Claude AI usage limit reached. Resets Jan 1, 12:00 AM UTC.");
  assert.equal(formatResetTime(1767225600, "America/New_York"), "Dec 31, 7:00 PM EST");
  assert.equal(describeClaudeLimit("|1767225600", "UTC"), "Usage limit reached. Resets Jan 1, 12:00 AM UTC.");
});

test("only limit messages are treated as limits; other failures are untouched", () => {
  assert.equal(isSubscriptionLimit("You have hit your usage limit. It resets at 5pm."), true);
  assert.equal(isSubscriptionLimit("quota exceeded"), true);
  assert.equal(isSubscriptionLimit("The turn failed."), false);
  assert.equal(describeClaudeLimit("The turn failed|1767225600x"), "The turn failed|1767225600x");
});
