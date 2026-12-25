// Pure hierarchy helpers of packages/shared/src/taskHierarchy.ts. The archive cascade itself runs in
// the task service (packages/services/test/nestedTasks.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta } from "../packages/shared/src/orvlet-task-types-core.js";
import {
  buildTaskHierarchy,
  flattenTaskHierarchy,
  collectTaskFamilyIds,
  isDescendantTask,
} from "../packages/shared/src/taskHierarchy.js";

function makeTask(id: string, parentTaskId?: string): OrvletTaskMeta {
  return {
    taskId: id,
    traceId: `trace-${id}` as any,
    title: `Task ${id}`,
    workspacePath: "/test/workspace",
    createdAt: 1000,
    updatedAt: 1000,
    mode: "agent",
    parentTaskId,
  };
}

test("buildTaskHierarchy: nests child sessions under parent tasks", () => {
  const parent = makeTask("parent-1");
  const child1 = makeTask("child-1", "parent-1");
  const child2 = makeTask("child-2", "parent-1");
  const grandChild = makeTask("grandchild-1", "child-1");
  const standalone = makeTask("standalone-1");

  const hierarchy = buildTaskHierarchy([parent, child1, child2, grandChild, standalone]);

  assert.equal(hierarchy.length, 2); // parent-1 and standalone-1
  assert.equal(hierarchy[0].task.taskId, "parent-1");
  assert.equal(hierarchy[0].children.length, 2);
  assert.equal(hierarchy[0].children[0].task.taskId, "child-1");
  assert.equal(hierarchy[0].children[0].children.length, 1);
  assert.equal(hierarchy[0].children[0].children[0].task.taskId, "grandchild-1");
  assert.equal(hierarchy[0].children[1].task.taskId, "child-2");
  assert.equal(hierarchy[1].task.taskId, "standalone-1");
  assert.equal(hierarchy[1].children.length, 0);
});

test("buildTaskHierarchy: treats task with unknown parent as root", () => {
  const orphan = makeTask("orphan-1", "non-existent-parent");
  const hierarchy = buildTaskHierarchy([orphan]);

  assert.equal(hierarchy.length, 1);
  assert.equal(hierarchy[0].task.taskId, "orphan-1");
  assert.equal(hierarchy[0].depth, 0);
});

test("flattenTaskHierarchy: flattens tree with depth and expansion state", () => {
  const parent = makeTask("p1");
  const child = makeTask("c1", "p1");
  const grandChild = makeTask("gc1", "c1");

  const hierarchy = buildTaskHierarchy([parent, child, grandChild]);

  // When all expanded
  const expandedList = flattenTaskHierarchy(hierarchy, () => true);
  assert.equal(expandedList.length, 3);
  assert.deepEqual(
    expandedList.map((i) => ({ id: i.task.taskId, depth: i.depth, hasChildren: i.hasChildren })),
    [
      { id: "p1", depth: 0, hasChildren: true },
      { id: "c1", depth: 1, hasChildren: true },
      { id: "gc1", depth: 2, hasChildren: false },
    ],
  );

  // When parent is collapsed
  const collapsedList = flattenTaskHierarchy(hierarchy, (id) => id !== "p1");
  assert.equal(collapsedList.length, 1);
  assert.equal(collapsedList[0].task.taskId, "p1");
  assert.equal(collapsedList[0].isExpanded, false);
});

test("collectTaskFamilyIds and isDescendantTask: identifies all descendants", () => {
  const parent = makeTask("p1");
  const child1 = makeTask("c1", "p1");
  const child2 = makeTask("c2", "p1");
  const grandChild = makeTask("gc1", "c1");
  const other = makeTask("other");

  const all = [parent, child1, child2, grandChild, other];

  const familyIds = collectTaskFamilyIds("p1", all);
  assert.deepEqual(familyIds.sort(), ["c1", "c2", "gc1", "p1"].sort());

  assert.equal(isDescendantTask("gc1", "p1", all), true);
  assert.equal(isDescendantTask("gc1", "c1", all), true);
  assert.equal(isDescendantTask("c2", "p1", all), true);
  assert.equal(isDescendantTask("other", "p1", all), false);
  assert.equal(isDescendantTask("p1", "gc1", all), false);
});
