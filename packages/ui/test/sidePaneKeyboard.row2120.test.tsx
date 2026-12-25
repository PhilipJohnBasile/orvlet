// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneKeyboard.row2120.test.tsx
// Keyboard group cycling, tab reorder and unavailable reasons (specs/side-pane-layout.md, ledger row 2120).
// The window-command path (rebinding, fall-through) is tested in sidePaneKeyboardCommands.row2120.test.tsx.
import assert from "node:assert/strict";
import test from "node:test";
import {
  arrangementUnavailableReason,
  cycleGroupRegion,
  reorderTarget,
  sidePaneKeyboardAction,
} from "../src/lib/sidePaneKeyboard.js";

test("Ctrl+F6 cycles forward, Ctrl+Shift+F6 backward; other chords are not ours", () => {
  assert.deepEqual(sidePaneKeyboardAction({ key: "F6", ctrlKey: true }), { kind: "cycle-group", delta: 1 });
  assert.deepEqual(sidePaneKeyboardAction({ key: "F6", ctrlKey: true, shiftKey: true }), { kind: "cycle-group", delta: -1 });
  assert.equal(sidePaneKeyboardAction({ key: "F6" }), null);
  assert.equal(sidePaneKeyboardAction({ key: "F6", ctrlKey: true, altKey: true }), null);
  assert.equal(sidePaneKeyboardAction({ key: "F6", ctrlKey: true, metaKey: true }), null);
  assert.equal(sidePaneKeyboardAction({ key: "F6", ctrlKey: true, isComposing: true }), null);
});

test("Alt+Shift+Left/Right reorder; plain arrows and Up/Down do not", () => {
  assert.deepEqual(sidePaneKeyboardAction({ key: "ArrowLeft", altKey: true, shiftKey: true }), { kind: "reorder-tab", delta: -1 });
  assert.deepEqual(sidePaneKeyboardAction({ key: "ArrowRight", altKey: true, shiftKey: true }), { kind: "reorder-tab", delta: 1 });
  assert.equal(sidePaneKeyboardAction({ key: "ArrowLeft" }), null);
  assert.equal(sidePaneKeyboardAction({ key: "ArrowLeft", altKey: true }), null);
  assert.equal(sidePaneKeyboardAction({ key: "ArrowUp", altKey: true, shiftKey: true }), null);
  assert.equal(sidePaneKeyboardAction({ key: "ArrowLeft", altKey: true, shiftKey: true, ctrlKey: true }), null);
});

test("group cycling follows visual order and wraps; one group has nowhere to go", () => {
  const order = ["upper", "third", "lower", "fourth"];
  assert.equal(cycleGroupRegion(order, "upper", 1), "third");
  assert.equal(cycleGroupRegion(order, "fourth", 1), "upper");
  assert.equal(cycleGroupRegion(order, "upper", -1), "fourth");
  assert.equal(cycleGroupRegion(order, undefined, 1), "upper");
  assert.equal(cycleGroupRegion(order, undefined, -1), "fourth");
  assert.equal(cycleGroupRegion(["upper"], "upper", 1), null);
});

test("reorder targets and their reasons", () => {
  const tabs = ["a", "b", "c"];
  assert.deepEqual(reorderTarget(tabs, "b", -1), { overId: "a" });
  assert.deepEqual(reorderTarget(tabs, "b", 1), { overId: "c" });
  assert.deepEqual(reorderTarget(tabs, "a", -1), { reason: "This is the first tab." });
  assert.deepEqual(reorderTarget(tabs, "c", 1), { reason: "This is the last tab." });
  assert.deepEqual(reorderTarget(["a"], "a", 1), { reason: "This group has only one tab." });
  assert.ok("reason" in reorderTarget(tabs, "zz", 1));
});

test("every unavailable arrangement command says why; available ones say nothing", () => {
  assert.equal(arrangementUnavailableReason("split", { groupCount: 4 }), "Maximum of four groups");
  assert.equal(arrangementUnavailableReason("split", { groupCount: 3 }), null);
  assert.match(arrangementUnavailableReason("closeOthers", { groupCount: 1, tabCount: 1 })!, /only tab/);
  assert.equal(arrangementUnavailableReason("closeOthers", { groupCount: 1, tabCount: 2 }), null);
  assert.match(arrangementUnavailableReason("closeToRight", { groupCount: 1, tabCount: 2, tabIndex: 1 })!, /no tabs to the right/);
  assert.equal(arrangementUnavailableReason("closeToRight", { groupCount: 1, tabCount: 3, tabIndex: 1 }), null);
  assert.match(arrangementUnavailableReason("move", { groupCount: 1, tabCount: 1 })!, /another tab/);
  assert.equal(arrangementUnavailableReason("move", { groupCount: 2, tabCount: 1 }), null);
  assert.match(arrangementUnavailableReason("closeGroup", { groupCount: 1 })!, /only one group/);
});
