// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/taskParentTree.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { clearTaskParent, reorderChild, setTaskParent, type TaskTreeNode } from "../taskParentTree.js";
import { resolveTaskDropIntent } from "../workspaceSidebarDrag.js";

const n = (id: string, extra: Partial<TaskTreeNode> = {}): TaskTreeNode => ({ id, projectIdentity: "P", ...extra });
const base = [n("a"), n("b"), n("c", { parentId: "a" }), n("d", { parentId: "a" })];

test("reparent appends to child order", () => {
  const r = setTaskParent({ tasks: base, childOrder: { a: ["d", "c"] }, taskId: "b", parentId: "a" });
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.childOrder.a, ["d", "c", "b"]);
});
test("refusals", () => {
  const f = (o: Partial<Parameters<typeof setTaskParent>[0]>) =>
    setTaskParent({ tasks: base, childOrder: {}, taskId: "b", parentId: "a", ...o });
  assert.deepEqual(f({ parentId: "b" }), { ok: false, reason: "self" });
  assert.deepEqual(f({ taskId: "a", parentId: "c" }), { ok: false, reason: "cycle" });
  assert.deepEqual(f({ parentId: "zz" }), { ok: false, reason: "unknownParent" });
  assert.deepEqual(f({ tasks: [n("a"), n("b", { projectIdentity: "Q" })] }), { ok: false, reason: "differentProject" });
  assert.deepEqual(f({ tasks: [n("a", { leaseOwner: "o1" }), n("b")], requesterOwner: "o2" }), { ok: false, reason: "leasedByOther" });
  assert.ok(f({ tasks: [n("a", { leaseOwner: "o1" }), n("b")], requesterOwner: "o1" }).ok);
});
test("promote and reorder", () => {
  const p = clearTaskParent({ tasks: base, childOrder: { a: ["c", "d"] }, taskId: "c" });
  assert.ok(p.ok);
  if (p.ok) assert.deepEqual(p.childOrder.a, ["d"]);
  assert.deepEqual(clearTaskParent({ tasks: base, childOrder: {}, taskId: "a" }), { ok: false, reason: "noParent" });
  const r = reorderChild({ tasks: base, childOrder: { a: ["c", "d"] }, taskId: "d", beforeId: "c" });
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.childOrder.a, ["d", "c"]);
});
test("drop intents", () => {
  const t = (target: Parameters<typeof resolveTaskDropIntent>[0]["target"], activeId = "b") =>
    resolveTaskDropIntent({ tasks: base, childOrder: { a: ["c", "d"] }, activeId, target });
  assert.deepEqual(t({ kind: "task", id: "a", zone: "middle" }), { kind: "reparent", parentId: "a" });
  assert.deepEqual(t({ kind: "task", id: "c", zone: "before" }, "d"), { kind: "reorder", beforeId: "c" });
  assert.deepEqual(t({ kind: "task", id: "c", zone: "after" }, "d"), { kind: "reorder", beforeId: null });
  assert.deepEqual(t({ kind: "projectHeader" }, "c"), { kind: "promote" });
  assert.deepEqual(t({ kind: "projectHeader" }, "b"), { kind: "none" });
  assert.deepEqual(t({ kind: "task", id: "a", zone: "middle" }, "a"), { kind: "none" });
});
