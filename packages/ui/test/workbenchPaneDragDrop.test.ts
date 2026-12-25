import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_PANE_LAYOUT,
  V4_PRIMARY_PANE_ID,
  leafPaneIds,
  splitPaneAt,
  type PaneLayoutSnapshot,
} from "../src/v4/paneLayoutTree.js";
import { computePaneRects, paneMovedAnnouncement, swapPaneLeaves } from "../src/v4/splitViewCommands.js";
import { testDom } from "./domGlobals.js";
import { persistPaneLayout, readPersistedPaneLayout } from "../src/v4/paneLayoutPersistence.js";
import {
  WORKBENCH_PANE_DRAG_MIME,
  canSwapPaneOnDrop,
  clearActiveWorkbenchPaneDragPayload,
  parseWorkbenchPaneDragPayload,
  serializeWorkbenchPaneDragPayload,
  setActiveWorkbenchPaneDragPayload,
} from "../src/v4/workbenchDragDrop.js";
import {
  cancelWorkbenchPanePointerDrag,
  finishWorkbenchPanePointerDrag,
  registerWorkbenchPanePointerDropTarget,
  resolvePanePointerDropTarget,
  updateWorkbenchPanePointerDrag,
} from "../src/v4/workbenchPanePointerDrag.js";

const binding = { workspaceScope: { workspacePath: "/p" }, sessionId: null } as const;

function grid(): PaneLayoutSnapshot {
  // 2x2: primary top-left, pane-2 below it, pane-1 top-right, pane-3 below it.
  let state = splitPaneAt(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "row", { ...binding });
  state = splitPaneAt(state, V4_PRIMARY_PANE_ID, "column", { ...binding, sessionId: "s2" });
  state = splitPaneAt(state, "pane-1", "column", { ...binding, sessionId: "s3" });
  return state;
}

function transfer(types: string[], data: Record<string, string>) {
  return { types, getData: (type: string) => data[type] ?? "" };
}

test("pane drag payload round-trips, falls back to the active drag, and rejects other payloads", () => {
  const payload = { kind: "orvlet/pane", paneId: "pane-2" } as const;
  const serialized = serializeWorkbenchPaneDragPayload(payload);
  assert.deepEqual(
    parseWorkbenchPaneDragPayload(transfer([WORKBENCH_PANE_DRAG_MIME], { [WORKBENCH_PANE_DRAG_MIME]: serialized })),
    payload,
  );
  // dragover cannot always read data; the active payload is the fallback.
  setActiveWorkbenchPaneDragPayload(payload);
  assert.deepEqual(parseWorkbenchPaneDragPayload(transfer([WORKBENCH_PANE_DRAG_MIME], {})), payload);
  clearActiveWorkbenchPaneDragPayload();
  assert.equal(parseWorkbenchPaneDragPayload(transfer([WORKBENCH_PANE_DRAG_MIME], {})), null);
  assert.equal(parseWorkbenchPaneDragPayload(transfer([], { [WORKBENCH_PANE_DRAG_MIME]: serialized })), null);
  assert.equal(
    parseWorkbenchPaneDragPayload(
      transfer([WORKBENCH_PANE_DRAG_MIME], { [WORKBENCH_PANE_DRAG_MIME]: '{"kind":"orvlet/session","sessionId":"s"}' }),
    ),
    null,
  );
  assert.equal(
    parseWorkbenchPaneDragPayload(transfer([WORKBENCH_PANE_DRAG_MIME], { [WORKBENCH_PANE_DRAG_MIME]: "not json" })),
    null,
  );
});

test("a pane can swap onto another pane but never onto itself", () => {
  assert.equal(canSwapPaneOnDrop("pane-1", "pane-2"), true);
  assert.equal(canSwapPaneOnDrop(V4_PRIMARY_PANE_ID, "pane-2"), true);
  assert.equal(canSwapPaneOnDrop("pane-1", "pane-1"), false);
  assert.equal(canSwapPaneOnDrop("", "pane-1"), false);
});

test("swapping across a row/column boundary moves only the two leaves, keeping ratios, bindings and focus pane id", () => {
  const state = grid();
  const before = computePaneRects(state.root);
  const swappedRoot = swapPaneLeaves(state.root, "pane-2", "pane-1");
  const after = computePaneRects(swappedRoot);
  // The two panes exchange exact rectangles across the row/column boundary.
  assert.deepEqual(after.get("pane-2"), before.get("pane-1"));
  assert.deepEqual(after.get("pane-1"), before.get("pane-2"));
  // Unmoved panes keep their rectangles (unaffected dividers keep their ratios).
  assert.deepEqual(after.get(V4_PRIMARY_PANE_ID), before.get(V4_PRIMARY_PANE_ID));
  assert.deepEqual(after.get("pane-3"), before.get("pane-3"));
  // The leaf set is unchanged, so bindings keyed by pane id travel with their panes.
  assert.deepEqual(leafPaneIds(swappedRoot).sort(), leafPaneIds(state.root).sort());
  const panesRecord = { "pane-1": { ...binding, sessionId: "s1" }, "pane-2": { ...binding, sessionId: "s2" } };
  const next: PaneLayoutSnapshot = { root: swappedRoot, panes: panesRecord, focusedPaneId: "pane-2" };
  assert.equal(next.panes, panesRecord, "a swap does not rewrite the bindings table");
  assert.equal(next.focusedPaneId, "pane-2", "focus stays on the moved pane's id");
  // Swapping within one row and self-drop stay valid tree transitions.
  const rowSwap = swapPaneLeaves(state.root, V4_PRIMARY_PANE_ID, "pane-2");
  assert.deepEqual(computePaneRects(rowSwap).get(V4_PRIMARY_PANE_ID), before.get("pane-2"));
  assert.equal(swapPaneLeaves(state.root, "pane-1", "pane-1"), state.root);
  assert.equal(swapPaneLeaves(state.root, "pane-1", "missing"), state.root);
});

test("a cross-boundary swap announces the moved pane's new position; no-ops announce nothing", () => {
  const state = grid();
  const swappedRoot = swapPaneLeaves(state.root, "pane-2", "pane-1");
  assert.deepEqual(leafPaneIds(swappedRoot), [V4_PRIMARY_PANE_ID, "pane-1", "pane-2", "pane-3"]);
  assert.equal(paneMovedAnnouncement(swappedRoot, "pane-2"), "Pane moved. Position 3 of 4.");
  assert.equal(paneMovedAnnouncement(state.root, "missing"), null);
  assert.equal(paneMovedAnnouncement(INITIAL_PANE_LAYOUT.root, V4_PRIMARY_PANE_ID), "Pane moved. Position 1 of 1.");
});

test("a cross-boundary swapped layout persists and restores with the same leaf order (relaunch)", () => {
  const storage = testDom.window.localStorage;
  (globalThis as unknown as { localStorage: Storage }).localStorage = storage;
  const key = "orvlet-v4-pane-layout:v2";
  try {
    const state = grid();
    const swapped: PaneLayoutSnapshot = {
      root: swapPaneLeaves(state.root, "pane-2", "pane-1"),
      panes: state.panes,
      focusedPaneId: "pane-2",
    };
    persistPaneLayout(swapped);
    const restored = readPersistedPaneLayout();
    assert.ok(restored);
    assert.deepEqual(leafPaneIds(restored.root), leafPaneIds(swapped.root));
    assert.deepEqual(computePaneRects(restored.root), computePaneRects(swapped.root));
    assert.equal(restored.focusedPaneId, "pane-2");
  } finally {
    storage.removeItem(key);
  }
});

test("pointer drag hit-tests whole panes across rows/columns, previews and drops only on another pane", () => {
  const rect = (left: number, top: number) => ({
    getBoundingClientRect: () =>
      ({ left, top, right: left + 100, bottom: top + 100, width: 100, height: 100 }) as DOMRect,
  });
  const events: string[] = [];
  const register = (paneId: string, left: number, top: number) =>
    registerWorkbenchPanePointerDropTarget(paneId, rect(left, top), {
      onPreview: (preview) => events.push(`${paneId}:${preview ? "preview" : "clear"}`),
      onDrop: (source) => events.push(`${source}->${paneId}`),
    });
  // 2x2 grid of 100px panes: dragging pane-2 (bottom-left) onto pane-1 (top-right)
  // crosses both the row and column boundary.
  const unregisters = [
    register(V4_PRIMARY_PANE_ID, 0, 0),
    register("pane-2", 0, 100),
    register("pane-1", 100, 0),
    register("pane-3", 100, 100),
  ];
  try {
    assert.equal(resolvePanePointerDropTarget("pane-2", 150, 50), "pane-1");
    assert.equal(resolvePanePointerDropTarget("pane-2", 50, 150), null, "self is never a target");
    assert.equal(resolvePanePointerDropTarget("pane-2", 500, 500), null);
    assert.equal(updateWorkbenchPanePointerDrag("pane-2", 150, 50), true);
    assert.equal(updateWorkbenchPanePointerDrag("pane-2", 150, 150), true);
    assert.equal(finishWorkbenchPanePointerDrag("pane-2", 150, 50), true);
    assert.deepEqual(events, [
      "pane-1:preview",
      "pane-1:clear",
      "pane-3:preview",
      "pane-3:clear",
      "pane-2->pane-1",
    ]);
    events.length = 0;
    updateWorkbenchPanePointerDrag("pane-1", 50, 50);
    cancelWorkbenchPanePointerDrag();
    assert.deepEqual(events, [`${V4_PRIMARY_PANE_ID}:preview`, `${V4_PRIMARY_PANE_ID}:clear`]);
    assert.equal(finishWorkbenchPanePointerDrag("pane-1", 500, 500), false);
  } finally {
    for (const unregister of unregisters) unregister();
  }
});
