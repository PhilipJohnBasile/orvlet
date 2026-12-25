// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/passiveTaskReopen.row2117.test.ts
// Bounded passive reopen of live tasks on workspace open (specs/session-tab-strip.md, ledger row 2117).
import assert from "node:assert/strict";
import test from "node:test";
import { addPassiveTaskTabs, openTaskTab, type OpenTaskTabsState } from "../src/lib/openTaskTabs.js";
import { PASSIVE_REOPEN_LIMIT, selectPassiveReopen, type PassiveReopenCandidate } from "../src/lib/passiveTaskReopen.js";

import { countOpenTodos, readTaskOpenTodos, recordTaskOpenTodos } from "../src/lib/taskOpenTodos.js";
const task = (id: string, updatedAt: number, extra: Partial<PassiveReopenCandidate> = {}): PassiveReopenCandidate => ({
  taskId: id,
  workspacePath: "/w",
  updatedAt,
  live: false,
  ...extra,
});

test("up to four live tasks, newest first", () => {
  const picked = selectPassiveReopen([
    task("a", 1, { live: true }),
    task("b", 5, { live: true }),
    task("c", 3, { openTodos: 2 }),
    task("d", 9),
    task("e", 4, { live: true }),
    task("f", 2, { live: true }),
  ]);
  assert.equal(PASSIVE_REOPEN_LIMIT, 4);
  assert.deepEqual(picked.map((entry) => entry.taskId), ["b", "e", "c", "f"]);
});

test("when none is live the most recent task opens; archived tasks never do; empty stays empty", () => {
  assert.deepEqual(selectPassiveReopen([task("a", 1), task("b", 7), task("c", 3)]).map((entry) => entry.taskId), ["b"]);
  assert.deepEqual(selectPassiveReopen([task("a", 9, { archived: true, live: true }), task("b", 2)]).map((entry) => entry.taskId), ["b"]);
  assert.deepEqual(selectPassiveReopen([]), []);
  assert.deepEqual(selectPassiveReopen([task("a", 1, { archived: true })]), []);
});

test("passive tabs are added without selecting, moving or duplicating", () => {
  let state: OpenTaskTabsState = { tabs: [], selectedKey: null };
  state = openTaskTab(state, { taskId: "open", workspacePath: "/w" }, 100);
  const before = state.selectedKey;
  const next = addPassiveTaskTabs(state, [
    { taskId: "open", workspacePath: "/w" },
    { taskId: "x", workspacePath: "/w" },
    { taskId: "x", workspacePath: "/w" },
    { taskId: "y", workspacePath: "/w", workspaceIdentity: "ssh://host/w" },
  ], 200);
  assert.equal(next.selectedKey, before);
  assert.deepEqual(next.tabs.map((tab) => tab.taskId), ["open", "x", "y"]);
  // The same path on another host is a different task entity.
  assert.notEqual(next.tabs[2]!.key, next.tabs[1]!.key);
  assert.equal(addPassiveTaskTabs(next, [{ taskId: "x", workspacePath: "/w" }], 300), next);
});

test("passive tabs never trim existing tabs and are the first to go on a later open", () => {
  let state: OpenTaskTabsState = { tabs: [], selectedKey: null };
  for (let index = 0; index < 3; index += 1) state = openTaskTab(state, { taskId: `t${index}`, workspacePath: "/w" }, 100 + index, 5);
  const full = addPassiveTaskTabs(state, [1, 2, 3, 4].map((n) => ({ taskId: `p${n}`, workspacePath: "/w" })), 500, 5);
  assert.equal(full.tabs.length, 5, "stops at the limit instead of trimming");
  assert.deepEqual(full.tabs.slice(0, 3).map((tab) => tab.taskId), ["t0", "t1", "t2"]);
  const after = openTaskTab(full, { taskId: "fresh", workspacePath: "/w" }, 600, 5);
  assert.ok(!after.tabs.some((tab) => tab.taskId === "p1" || tab.taskId === "p2") || after.tabs.length === 5);
  assert.equal(after.selectedKey?.endsWith("::fresh"), true);
  assert.equal(after.tabs.some((tab) => tab.taskId === "t0"), true, "user-used tabs outlive passive ones");
});


function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

test("open to-do counts are recorded per task and workspace identity, then feed the selection", () => {
  const storage = memoryStorage();
  assert.equal(countOpenTodos([{ status: "completed" }, { status: "pending" }, { status: "inProgress" }]), 2);
  recordTaskOpenTodos({ workspacePath: "/w", taskId: "t1", plan: [{ status: "pending" }] }, storage);
  recordTaskOpenTodos({ workspacePath: "/w", workspaceIdentity: "ssh://h/w", taskId: "t1", plan: [{ status: "pending" }, { status: "pending" }] }, storage);
  recordTaskOpenTodos({ workspacePath: "/w", taskId: "t2", plan: [{ status: "completed" }] }, storage);
  const read = readTaskOpenTodos(storage);
  assert.equal(read("/w", "t1"), 1);
  assert.equal(read("ssh://h/w", "t1"), 2, "a remote identity never merges with the local path");
  assert.equal(read("/w", "t2"), 0, "a finished plan records nothing");
  // A plan that finishes later clears the count.
  recordTaskOpenTodos({ workspacePath: "/w", taskId: "t1", plan: [{ status: "completed" }] }, storage);
  assert.equal(readTaskOpenTodos(storage)("/w", "t1"), 0);
  // Counts make an otherwise idle, older task live.
  const live = selectPassiveReopen([
    { taskId: "new", workspacePath: "/w", updatedAt: 10, live: false },
    { taskId: "old-with-todos", workspacePath: "/w", updatedAt: 1, live: false, openTodos: read("/w", "t1") },
  ]);
  assert.deepEqual(live.map((entry) => entry.taskId), ["old-with-todos"]);
});

test("a corrupt or unavailable store reads as no to-dos and never throws", () => {
  const broken = { getItem: () => "{not json", setItem: () => { throw new Error("full"); } };
  assert.equal(readTaskOpenTodos(broken)("/w", "t"), 0);
  recordTaskOpenTodos({ workspacePath: "/w", taskId: "t", plan: [{ status: "pending" }] }, broken);
  assert.equal(readTaskOpenTodos(null)("/w", "t"), 0);
});

import { isWorkspaceTaskListSettled } from "../src/lib/passiveTaskReopen.js";

test("the one-shot choice waits until a query covering the workspace is complete", () => {
  const result = (over: Partial<{ partial: boolean; loadingShardKeys: string[]; keys: string[] }> = {}) => ({
    descriptor: { workspaceKeys: over.keys ?? ["/w"] },
    partial: over.partial ?? false,
    loadingShardKeys: over.loadingShardKeys ?? [],
  });
  assert.equal(isWorkspaceTaskListSettled({}, "/w"), false);
  assert.equal(isWorkspaceTaskListSettled({ a: result({ partial: true }) }, "/w"), false);
  assert.equal(isWorkspaceTaskListSettled({ a: result({ loadingShardKeys: ["s"] }) }, "/w"), false);
  assert.equal(isWorkspaceTaskListSettled({ a: result({ keys: ["/other"] }) }, "/w"), false);
  assert.equal(isWorkspaceTaskListSettled({ a: result({ partial: true }), b: result() }, "/w"), true);
});
