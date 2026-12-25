// Run with: pnpm exec tsx --test packages/shared/test/spec-graph-view.test.ts
// The Specs tree rows (specs/spec-graph.md, "Specs tree"): parent tree, roots, cycles, filter.
import assert from "node:assert/strict";
import test from "node:test";
import { buildSpecTreeRows, type SpecGraphNodeView } from "../src/spec-graph/view.js";

const node = (id: string, parent?: string, title = id): SpecGraphNodeView => ({
  id,
  type: "spec",
  title,
  path: `${id}.md`,
  implicit: false,
  problems: [],
  ...(parent ? { parent } : {}),
});

test("rows follow the parent tree, open only expanded nodes and sort by title", () => {
  const view = { nodes: [node("c2", "root", "Beta"), node("c1", "root", "Alpha"), node("root", undefined, "Root"), node("g", "c1")] };
  assert.deepEqual(buildSpecTreeRows(view, new Set()).map((r) => [r.node.id, r.depth, r.hasChildren, r.expanded]), [["root", 0, true, false]]);
  const open = buildSpecTreeRows(view, new Set(["root", "c1"]));
  assert.deepEqual(open.map((r) => `${r.depth}:${r.node.id}`), ["0:root", "1:c1", "2:g", "1:c2"]);
});

test("a missing parent makes a root, a parent cycle is still shown and a self parent does not loop", () => {
  const view = { nodes: [node("orphan", "nowhere"), node("a", "b"), node("b", "a"), node("self", "self")] };
  const rows = buildSpecTreeRows(view, new Set(["a", "b"]));
  assert.deepEqual(rows.map((r) => r.node.id).sort(), ["a", "b", "orphan", "self"]);
  assert.equal(rows.filter((r) => r.node.id === "a").length, 1);
});

test("a filter lists the matching specs flat", () => {
  const view = { nodes: [node("root"), node("child", "root", "Needle page")] };
  const rows = buildSpecTreeRows(view, new Set(), "needle");
  assert.deepEqual(rows.map((r) => [r.node.id, r.depth]), [["child", 0]]);
});
