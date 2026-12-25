// Run with: pnpm exec tsx --test packages/ui/src/sidebar-tasks/taskNameCommand.test.ts
// Row 2233 — `/name <title>` parsing: trims, collapses inner whitespace, rejects missing and
// over-long titles, and ignores everything that is not the command.
import assert from "node:assert/strict";
import test from "node:test";
import { parseTaskNameCommand, TASK_NAME_COMMAND_MAX_TITLE } from "./taskNameCommand.js";

test("parses a title with trimming and collapsed whitespace", () => {
  assert.deepEqual(parseTaskNameCommand("/name Fix the build"), { kind: "name", title: "Fix the build" });
  assert.deepEqual(parseTaskNameCommand("  /name   Fix   the\nbuild  "), {
    kind: "name",
    title: "Fix the build",
  });
  assert.deepEqual(parseTaskNameCommand("/NAME Release work"), { kind: "name", title: "Release work" });
});

test("a missing or blank title is invalid, not a rename", () => {
  assert.deepEqual(parseTaskNameCommand("/name"), { kind: "invalid", reason: "missing" });
  assert.deepEqual(parseTaskNameCommand("/name   "), { kind: "invalid", reason: "missing" });
});

test("an over-long title is invalid instead of truncated", () => {
  assert.deepEqual(parseTaskNameCommand(`/name ${"x".repeat(TASK_NAME_COMMAND_MAX_TITLE + 1)}`), {
    kind: "invalid",
    reason: "tooLong",
  });
  assert.deepEqual(parseTaskNameCommand(`/name ${"x".repeat(TASK_NAME_COMMAND_MAX_TITLE)}`), {
    kind: "name",
    title: "x".repeat(TASK_NAME_COMMAND_MAX_TITLE),
  });
});

test("other text is not the command", () => {
  assert.equal(parseTaskNameCommand("/names please"), null);
  assert.equal(parseTaskNameCommand("rename /name later"), null);
  assert.equal(parseTaskNameCommand("/name-case test"), null);
  assert.equal(parseTaskNameCommand("hello"), null);
});
