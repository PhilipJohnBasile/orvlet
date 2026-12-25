// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalTabShortcuts.row2561.test.ts
// Row 2561: terminal tab shortcuts and drag reorder (pure rules).
import assert from "node:assert/strict";
import test from "node:test";
import {
  reorderTerminalSessions,
  terminalTabShortcutFor,
  terminalTabShortcutTarget,
  type TerminalPanelState,
} from "../src/terminal/terminalPanelState.js";

const key = (k: string, mods: Partial<Record<"ctrlKey" | "shiftKey" | "altKey" | "metaKey", boolean>> = {}) =>
  terminalTabShortcutFor({ key: k, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });

test("which key presses are tab shortcuts", () => {
  assert.deepEqual(key("Tab", { ctrlKey: true }), { kind: "next" });
  assert.deepEqual(key("Tab", { ctrlKey: true, shiftKey: true }), { kind: "previous" });
  assert.deepEqual(key("3", { ctrlKey: true }), { kind: "index", index: 3 });
  assert.deepEqual(key("T", { ctrlKey: true, shiftKey: true }), { kind: "open" });
  assert.deepEqual(key("w", { ctrlKey: true, shiftKey: true }), { kind: "close" });
  for (const none of [key("Tab"), key("3"), key("c", { ctrlKey: true }), key("3", { ctrlKey: true, altKey: true }), key("Tab", { ctrlKey: true, metaKey: true }), key("0", { ctrlKey: true })]) {
    assert.equal(none, null);
  }
});

test("next and previous wrap; a number jumps; 9 is the last tab; a missing tab is null", () => {
  const ids = ["a", "b", "c"];
  assert.equal(terminalTabShortcutTarget(ids, "c", { kind: "next" }), "a");
  assert.equal(terminalTabShortcutTarget(ids, "a", { kind: "previous" }), "c");
  assert.equal(terminalTabShortcutTarget(ids, "a", { kind: "index", index: 2 }), "b");
  assert.equal(terminalTabShortcutTarget(ids, "a", { kind: "index", index: 9 }), "c");
  assert.equal(terminalTabShortcutTarget(ids, "a", { kind: "index", index: 5 }), null);
  assert.equal(terminalTabShortcutTarget([], "a", { kind: "next" }), null);
});

test("dragging a tab onto another moves it there and leaves other workspaces alone", () => {
  const state = {
    sessions: {},
    workspaces: { w1: { sessionIds: ["a", "b", "c"], activeSessionId: "a" }, w2: { sessionIds: ["x", "y"], activeSessionId: "x" } },
  } as unknown as TerminalPanelState;
  assert.deepEqual(reorderTerminalSessions(state, "w1", "a", "c").workspaces.w1?.sessionIds, ["b", "c", "a"]);
  assert.deepEqual(reorderTerminalSessions(state, "w1", "c", "a").workspaces.w1?.sessionIds, ["c", "a", "b"]);
  assert.equal(reorderTerminalSessions(state, "w1", "a", "a"), state);
  assert.equal(reorderTerminalSessions(state, "w1", "a", "x"), state, "a tab of another workspace is not a target");
  assert.deepEqual(reorderTerminalSessions(state, "w1", "a", "c").workspaces.w2, state.workspaces.w2);
  assert.equal(reorderTerminalSessions(state, "w1", "a", "c").workspaces.w1?.activeSessionId, "a", "the active tab is unchanged");
});

test("imported tab bindings (row 2387) take precedence over the defaults", () => {
  const imported = { newTab: "Cmd+Shift+T", closeTab: "Cmd+W", nextTab: "Alt+]", previousTab: "Alt+[" };
  assert.deepEqual(
    terminalTabShortcutFor({ key: "t", ctrlKey: false, shiftKey: true, altKey: false, metaKey: true }, imported),
    { kind: "open" },
  );
  assert.deepEqual(
    terminalTabShortcutFor({ key: "w", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true }, imported),
    { kind: "close" },
  );
  assert.deepEqual(
    terminalTabShortcutFor({ key: "]", ctrlKey: false, shiftKey: false, altKey: true, metaKey: false }, imported),
    { kind: "next" },
  );
  assert.equal(
    terminalTabShortcutFor({ key: "t", ctrlKey: false, shiftKey: true, altKey: false, metaKey: false }, imported),
    null,
    "the exact modifiers are required",
  );
  assert.deepEqual(key("Tab", { ctrlKey: true }), { kind: "next" }, "defaults still work");
});
