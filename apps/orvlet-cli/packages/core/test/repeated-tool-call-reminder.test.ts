// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/repeated-tool-call-reminder.test.ts
// The repeated tool call reminder (specs/local-model-agent-aids.md, "Repeated tool calls"):
// streaks by tool and input (key order ignored), reset by another call, reminders at every
// multiple of the threshold within the per-turn budget, threshold 0 turns it off.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelToolCall } from "@orvlet/contracts";
import {
  buildRepeatedToolCallReminderBody,
  detectRepeatedToolCallWarnings,
} from "../src/runtime/helpers/model-anomaly.ts";

const call = (id: string, name: string, input: unknown) => ({ id, name, input }) as unknown as ModelToolCall;
const state = () => ({ anomalyWarningsInjected: 0, repeatedToolCallSignature: undefined as string | undefined, repeatedToolCallStreakCount: 0 });

test("a third identical call warns once; key order does not matter", () => {
  const current = state();
  const config = { repeatedToolCallWarningThreshold: 3, maxBudgetWarningsPerTurn: 3 };
  assert.deepEqual(detectRepeatedToolCallWarnings([call("1", "Read", { file_path: "a", limit: 5 })], current, config), []);
  assert.deepEqual(detectRepeatedToolCallWarnings([call("2", "Read", { limit: 5, file_path: "a" })], current, config), []);
  const warnings = detectRepeatedToolCallWarnings([call("3", "Read", { file_path: "a", limit: 5 })], current, config);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], { observedCount: 3, threshold: 3, toolCallId: "3", toolName: "Read", warningInjected: true });
  assert.equal(detectRepeatedToolCallWarnings([call("4", "Read", { file_path: "a", limit: 5 })], current, config).length, 0);
});

test("a different call or a different input ends the streak", () => {
  const current = state();
  const config = { repeatedToolCallWarningThreshold: 3, maxBudgetWarningsPerTurn: 3 };
  const warnings = detectRepeatedToolCallWarnings(
    [
      call("1", "Bash", { command: "ls" }),
      call("2", "Bash", { command: "ls" }),
      call("3", "Bash", { command: "ls -a" }),
      call("4", "Bash", { command: "ls" }),
      call("5", "Read", { file_path: "x" }),
      call("6", "Bash", { command: "ls" }),
    ],
    current,
    config,
  );
  assert.deepEqual(warnings, []);
});

test("the reminder repeats at every multiple of the threshold until the per-turn budget is spent", () => {
  const current = state();
  const config = { repeatedToolCallWarningThreshold: 2, maxBudgetWarningsPerTurn: 2 };
  const calls = Array.from({ length: 7 }, (_, index) => call(String(index + 1), "Grep", { pattern: "x" }));
  const warnings = detectRepeatedToolCallWarnings(calls, current, config);
  assert.deepEqual(
    warnings.map((warning) => [warning.observedCount, warning.warningInjected]),
    [
      [2, true],
      [4, true],
      [6, false],
    ],
  );
});

test("threshold 0 turns the reminder off; the text names the tool and the count", () => {
  const current = state();
  const calls = Array.from({ length: 5 }, (_, index) => call(String(index), "Read", {}));
  assert.deepEqual(detectRepeatedToolCallWarnings(calls, current, { repeatedToolCallWarningThreshold: 0, maxBudgetWarningsPerTurn: 3 }), []);
  const body = buildRepeatedToolCallReminderBody("Read", 3);
  assert.match(body, /^You have called Read with the same input 3 times in a row\./u);
  assert.match(body, /Do not repeat the exact same tool call again/u);
});
