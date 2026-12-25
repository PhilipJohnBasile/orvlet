// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/nestCollectionNodes.test.ts
// specs/nested-collections.md: child collections are displayed right after their parent, indented.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletGroupedTaskViewNode } from "@orvlet/services";
import { nestCollectionNodes } from "../src/workspace-grouped-tasks/nesting.js";

const group = (id: string): OrvletGroupedTaskViewNode => ({ type: "group", group: { id, title: id, color: "blue", createdAt: 1, updatedAt: 1 } as never, tasks: [] });
const task = (id: string): OrvletGroupedTaskViewNode => ({ type: "task", task: { taskId: id } as never });
const shape = (rows: ReturnType<typeof nestCollectionNodes>) => rows.map((row) => `${row.depth ? "-" : ""}${row.node.type === "group" ? row.node.group.id : (row.node.task as { taskId: string }).taskId}`);

test("a child collection moves right after its parent, indented; everything else keeps its order", () => {
  const nodes = [group("a"), task("t1"), group("b"), group("c"), task("t2")];
  assert.deepEqual(shape(nestCollectionNodes(nodes, { c: "a" })), ["a", "-c", "t1", "b", "t2"]);
  assert.deepEqual(shape(nestCollectionNodes(nodes, {})), ["a", "t1", "b", "c", "t2"]);
});

test("several children keep their relative order; a missing parent leaves the child at the top level", () => {
  const nodes = [group("x"), group("a"), group("b"), group("p")];
  assert.deepEqual(shape(nestCollectionNodes(nodes, { a: "p", b: "p" })), ["x", "p", "-a", "-b"]);
  assert.deepEqual(shape(nestCollectionNodes([group("a"), group("b")], { a: "gone" })), ["a", "b"]);
});

test("one level only: a chain or a cycle in the data never hides a collection", () => {
  const nodes = [group("a"), group("b"), group("c")];
  assert.equal(nestCollectionNodes(nodes, { b: "a", c: "b" }).length, 3);
  assert.deepEqual(shape(nestCollectionNodes(nodes, { a: "b", b: "a" })), ["a", "b", "c"]);
  assert.equal(nestCollectionNodes(nodes, { a: "a" }).length, 3);
});
