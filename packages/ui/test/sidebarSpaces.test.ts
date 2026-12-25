import assert from "node:assert/strict";
import test from "node:test";
import {
  filterGroupedViewBySpace,
  filterProjectTabsBySpace,
  mergePinnedTaskEntries,
  moveSpaceEntry,
  normalizeSidebarSpaces,
  persistSidebarSpaces,
  pickNewTaskProjectInSpace,
  readSidebarSpaces,
  type SidebarSpace,
} from "@/sidebar-tasks/spaces.js";

const space: SidebarSpace = { id: "s1", name: "Work", projects: ["/b", "/a"], collections: ["c1"] };
const tabs = [{ workspacePath: "/a" }, { workspacePath: "/b" }, { workspacePath: "/c" }];

test("a Space shows only its projects, in its own order", () => {
  assert.deepEqual(filterProjectTabsBySpace(tabs, space).map((t) => t.workspacePath), ["/b", "/a"]);
  assert.equal(filterProjectTabsBySpace(tabs, null).length, 3);
});

test("project identity wins over path for remote projects", () => {
  const remote = [{ workspacePath: "/a", workspaceIdentity: "ssh://h/a" }, { workspacePath: "/a" }];
  const scoped = { ...space, projects: ["ssh://h/a"] };
  assert.deepEqual(filterProjectTabsBySpace(remote, scoped), [remote[0]]);
});

test("collections view keeps the Space's collections and its projects' loose tasks only", () => {
  const task = (taskId: string, workspacePath: string) => ({ taskId, workspacePath }) as never;
  const view = {
    nodes: [
      { type: "group", group: { id: "c1" }, tasks: [task("t1", "/c")] },
      { type: "group", group: { id: "c2" }, tasks: [task("t2", "/a")] },
      { type: "task", task: task("t3", "/a") },
      { type: "task", task: task("t4", "/c") },
    ],
  } as never;
  const filtered = filterGroupedViewBySpace(view, space) as { nodes: Array<{ type: string; group?: { id: string }; task?: { taskId: string } }> };
  assert.deepEqual(filtered.nodes.map((n) => n.group?.id ?? n.task?.taskId), ["c1", "t3"]);
  assert.equal(filterGroupedViewBySpace(view, null), view);
});

test("New task keeps a remembered project inside the Space, else the Space's first", () => {
  const withNull = tabs.map((t) => ({ ...t, workspaceIdentity: null }));
  assert.equal(pickNewTaskProjectInSpace(withNull, space, withNull[0])?.workspacePath, "/a");
  assert.equal(pickNewTaskProjectInSpace(withNull, space, withNull[2])?.workspacePath, "/b");
  assert.equal(pickNewTaskProjectInSpace(withNull, null, undefined)?.workspacePath, "/a");
  assert.equal(pickNewTaskProjectInSpace(withNull, { ...space, projects: [] }, withNull[0]), undefined);
});

test("stored spaces are normalized and round-trip", () => {
  const state = normalizeSidebarSpaces({
    spaces: [space, { id: "s1", name: "dup" }, { id: "", name: "x" }, { id: "s2", name: "  " }, 5],
    activeSpaceId: "missing",
  });
  assert.equal(state.spaces.length, 1);
  assert.equal(state.activeSpaceId, null);
  const data = new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
  persistSidebarSpaces({ spaces: [space], activeSpaceId: "s1" }, storage as never);
  assert.deepEqual(readSidebarSpaces(storage as never), { spaces: [space], activeSpaceId: "s1" });
});

test("a Space moves an entry one position and ignores out-of-range moves", () => {
  assert.deepEqual(moveSpaceEntry(["/a", "/b", "/c"], "/b", -1), ["/b", "/a", "/c"]);
  assert.deepEqual(moveSpaceEntry(["/a", "/b", "/c"], "/b", 1), ["/a", "/c", "/b"]);
  const same = ["/a", "/b"];
  assert.equal(moveSpaceEntry(same, "/a", -1), same);
  assert.equal(moveSpaceEntry(same, "/b", 1), same);
});

test("pinned-task order keeps existing keys, appends new ones and drops removed ones", () => {
  const merged = mergePinnedTaskEntries(
    ["/a:t2", "/a:t1"],
    [
      { key: "/a:t1", title: " First " },
      { key: "/a:t2", title: "Second" },
      { key: "/b:t3", title: "Third" },
    ],
  );
  assert.deepEqual(merged.keys, ["/a:t2", "/a:t1", "/b:t3"]);
  assert.deepEqual(merged.titles, { "/a:t1": "First", "/a:t2": "Second", "/b:t3": "Third" });
  assert.deepEqual(mergePinnedTaskEntries(merged.keys, merged.keys.filter((key) => key !== "/a:t2").map((key) => ({ key, title: merged.titles[key]! }))).keys, [
    "/a:t1",
    "/b:t3",
  ]);
});
