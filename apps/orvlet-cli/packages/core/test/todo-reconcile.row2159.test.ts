// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/todo-reconcile.row2159.test.ts
// specs/plan-step-identity.md: step identity, kept progress, pausing and the reminder.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeStepKey, reconcileTodoWrite, stepIdFor } from "../src/tool/handlers/todo-reconcile.ts";

const todo = (content: string, status: "pending" | "in_progress" | "completed", extra: Record<string, string> = {}) => ({ content, status, priority: "medium" as const, ...extra });

test("a first write assigns stable ids from the step text", () => {
  const { todos } = reconcileTodoWrite([], [todo("Write the parser", "in_progress"), todo("Add tests", "pending")]);
  assert.equal(todos[0]?.id, stepIdFor("Write the parser"));
  assert.equal(todos[1]?.id, stepIdFor("add   TESTS"), "the key ignores case and spacing");
  assert.notEqual(todos[0]?.id, todos[1]?.id);
  assert.equal(normalizeStepKey("  A  b "), "a b");
});

test("a re-plan keeps id, finished status, summary and verification", () => {
  const first = reconcileTodoWrite([], [todo("A", "in_progress"), todo("B", "pending")]).todos;
  const second = reconcileTodoWrite(first, [todo("A", "completed", { summary: "did A", verification: "ran the tests" }), todo("B", "in_progress")]).todos;
  const third = reconcileTodoWrite(second, [todo("A", "pending"), todo("B", "pending"), todo("C", "pending")]);
  assert.equal(third.todos[0]?.status, "completed", "finished work survives a pending re-send");
  assert.equal(third.todos[0]?.summary, "did A");
  assert.equal(third.todos[0]?.verification, "ran the tests");
  assert.equal(third.todos[0]?.id, first[0]?.id);
  assert.equal(third.todos[1]?.status, "in_progress", "a started step survives too");
  assert.equal(third.todos[2]?.status, "pending");
  assert.equal(third.reminder, undefined, "one step is in progress");
});

test("starting a step pauses the one that was in progress, with a note", () => {
  const before = reconcileTodoWrite([], [todo("A", "in_progress"), todo("B", "pending")]).todos;
  const after = reconcileTodoWrite(before, [todo("A", "in_progress"), todo("B", "in_progress")]);
  assert.deepEqual(after.paused, ["A"]);
  assert.equal(after.todos[0]?.status, "pending");
  assert.match(after.todos[0]?.note ?? "", /Paused when "B" was started/u);
  assert.equal(after.todos[1]?.status, "in_progress");
});

test("two steps already in progress are left alone when none is newly started", () => {
  const before = [todo("A", "in_progress", { id: "a" }), todo("B", "in_progress", { id: "b" })];
  const after = reconcileTodoWrite(before, before);
  assert.deepEqual(after.paused, []);
  assert.deepEqual(after.todos.map((item) => item.status), ["in_progress", "in_progress"]);
});

test("a reminder appears when open steps exist but none is in progress", () => {
  const before = reconcileTodoWrite([], [todo("A", "in_progress"), todo("B", "pending")]).todos;
  const after = reconcileTodoWrite(before, [todo("A", "completed"), todo("B", "pending")]);
  assert.match(after.reminder ?? "", /1 step is still open but none is in progress/u);
  const done = reconcileTodoWrite(after.todos, [todo("A", "completed"), todo("B", "completed")]);
  assert.equal(done.reminder, undefined, "nothing is open");
});

test("a repeated step text keeps two distinct ids", () => {
  const { todos } = reconcileTodoWrite([], [todo("Run tests", "pending"), todo("Run tests", "pending")]);
  assert.notEqual(todos[0]?.id, todos[1]?.id);
  const again = reconcileTodoWrite(todos, [todo("Run tests", "completed"), todo("Run tests", "pending")]);
  assert.equal(again.todos[0]?.id, todos[0]?.id);
  assert.equal(again.todos[1]?.id, todos[1]?.id);
});
