// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskNesting.test.ts
// Nested tasks in the task list (specs/nested-sessions-hierarchy.md): children follow their parent,
// indented, in the list's own order; collapsing hides descendants; nothing is ever dropped.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_NESTED_TASK_DEPTH, nestTaskRows, planTaskTreeMove } from "../src/sidebar-tasks/taskNesting.js";

const task = (taskId: string, parentTaskId?: string, siblingOrder?: number) => ({
  taskId,
  ...(parentTaskId ? { parentTaskId } : {}),
  ...(siblingOrder === undefined ? {} : { siblingOrder }),
});
const shape = (rows: ReturnType<typeof nestTaskRows>) =>
  rows.map((row) => `${"  ".repeat(row.depth)}${row.task.taskId}${row.childCount ? `(${row.childCount})` : ""}`);

test("children follow their parent in list order, indented, with descendant counts", () => {
  // The list order (e.g. most recently updated first) puts a child above its parent.
  const arranged = [task("c1", "p"), task("x"), task("p"), task("g", "c1"), task("c2", "p")];
  assert.deepEqual(shape(nestTaskRows(arranged, () => false)), ["x", "p(3)", "  c1(1)", "    g", "  c2"]);
});

test("collapsing a parent hides all its descendants but keeps its count", () => {
  const arranged = [task("p"), task("c", "p"), task("g", "c"), task("y")];
  const rows = nestTaskRows(arranged, (id) => id === "p");
  assert.deepEqual(shape(rows), ["p(2)", "y"]);
  assert.equal(rows[0]?.expanded, false);
  // Collapsing a middle level hides only below it.
  assert.deepEqual(shape(nestTaskRows(arranged, (id) => id === "c")), ["p(2)", "  c(1)", "y"]);
});

test("a task whose parent is not in the list, or a parent cycle, is shown at the top level", () => {
  const orphan = nestTaskRows([task("a", "archived-parent"), task("b")], () => false);
  assert.deepEqual(shape(orphan), ["a", "b"]);
  const cycle = nestTaskRows([task("a", "b"), task("b", "a"), task("self", "self")], () => false);
  assert.deepEqual(new Set(cycle.map((row) => row.task.taskId)), new Set(["a", "b", "self"]));
  assert.equal(cycle.length, 3, "every task appears exactly once");
});

test("indentation stops at the maximum depth", () => {
  const chain = Array.from({ length: 8 }, (_, index) => task(`t${index}`, index ? `t${index - 1}` : undefined));
  const rows = nestTaskRows(chain, () => false);
  assert.equal(rows.length, 8);
  assert.equal(Math.max(...rows.map((row) => row.depth)), MAX_NESTED_TASK_DEPTH);
});

test("children the user ordered come first by that order; the rest keep list order", () => {
  const arranged = [task("p"), task("a", "p"), task("b", "p", 1), task("c", "p", 0), task("d", "p")];
  assert.deepEqual(shape(nestTaskRows(arranged, () => false)), ["p(4)", "  c", "  b", "  a", "  d"]);
});

test("dropping into a task nests it last; before/after place it among the target's siblings", () => {
  const arranged = [task("p"), task("a", "p", 0), task("b", "p", 1), task("x")];
  assert.deepEqual(planTaskTreeMove(arranged, "x", "p", "into"), {
    topLevel: false,
    updates: [{ taskId: "x", parentTaskId: "p", siblingOrder: 2 }],
  });
  assert.deepEqual(planTaskTreeMove(arranged, "x", "a", "before")?.updates, [
    { taskId: "x", parentTaskId: "p", siblingOrder: 0 },
    { taskId: "a", parentTaskId: "p", siblingOrder: 1 },
    { taskId: "b", parentTaskId: "p", siblingOrder: 2 },
  ]);
  assert.deepEqual(planTaskTreeMove(arranged, "a", "b", "after")?.updates, [
    { taskId: "b", parentTaskId: "p", siblingOrder: 0 },
    { taskId: "a", parentTaskId: "p", siblingOrder: 1 },
  ]);
});

test("moving a nested task next to a top-level task takes it out of its parent; top-level moves are not tree moves", () => {
  const arranged = [task("p"), task("a", "p", 0), task("x"), task("y")];
  assert.deepEqual(planTaskTreeMove(arranged, "a", "x", "after"), {
    topLevel: true,
    updates: [{ taskId: "a", parentTaskId: null, siblingOrder: 0 }],
  });
  assert.equal(planTaskTreeMove(arranged, "x", "y", "before"), null);
});

test("a task cannot be dropped onto itself or onto its own nested task", () => {
  const arranged = [task("p"), task("a", "p", 0), task("g", "a", 0)];
  assert.equal(planTaskTreeMove(arranged, "p", "p", "into"), null);
  assert.equal(planTaskTreeMove(arranged, "p", "g", "into"), null);
  assert.equal(planTaskTreeMove(arranged, "p", "a", "before"), null);
});

test("an older optimistic copy never undoes the user's nesting held by the other side", async () => {
  const { mergeTaskWithOptimisticMeta } = await import("../src/lib/orvletTaskMetaMerge.js");
  const base = { traceId: "t", title: "x", workspacePath: "/w", createdAt: 1, mode: "build" as const, provider: "orvlet" as const };
  const nested = { ...base, taskId: "b", updatedAt: 5, parentTaskId: "a", siblingOrder: 0 };
  const stale = { ...base, taskId: "b", updatedAt: 9 };
  assert.equal(mergeTaskWithOptimisticMeta(nested, stale).parentTaskId, "a");
  assert.equal(mergeTaskWithOptimisticMeta(stale, nested).parentTaskId, "a");
  const unnested = { ...base, taskId: "b", updatedAt: 5, siblingOrder: 0 };
  assert.equal(mergeTaskWithOptimisticMeta(unnested, { ...nested, updatedAt: 9 }).parentTaskId, undefined);
});
