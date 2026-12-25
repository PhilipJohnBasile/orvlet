// Run with: pnpm exec tsx --test packages/shared/test/turn-navigator.row2512.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildTurnNavigator, stepTurn } from "../src/turn-navigator.js";

const turns = [
  { id: "a", userText: "Fix the login bug\n\nsee logs", toolCallCount: 4 },
  { id: "b", userText: "x".repeat(200), toolCallCount: 0 },
  { id: "c", userText: "   ", toolCallCount: 1 },
  { id: "d", userText: "Now add tests for login", toolCallCount: 2 },
];

test("entries carry ordinal, collapsed label and tool-call count", () => {
  const entries = buildTurnNavigator(turns);
  assert.equal(entries.length, 4);
  assert.deepEqual(entries[0], { id: "a", ordinal: 1, label: "Fix the login bug see logs", toolCallCount: 4 });
  assert.equal(entries[1]!.label.length, 72);
  assert.ok(entries[1]!.label.endsWith("…"));
  assert.equal(entries[2]!.label, "(no text)");
});

test("filtering keeps the original ordinals and stepping clamps at the ends", () => {
  const entries = buildTurnNavigator(turns, "LOGIN");
  assert.deepEqual(entries.map((entry) => [entry.id, entry.ordinal]), [["a", 1], ["d", 4]]);
  assert.equal(stepTurn(entries, "a", 1), "d");
  assert.equal(stepTurn(entries, "d", 1), "d");
  assert.equal(stepTurn(entries, undefined, -1), "d");
  assert.equal(stepTurn([], "a", 1), undefined);
});
