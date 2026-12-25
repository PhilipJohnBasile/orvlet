// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/bottomAlignment.row2123.test.ts
// Bottom pane alignment modes (specs/side-pane-layout.md "Bottom alignment", ledger row 2123).
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOTTOM_ALIGNMENTS,
  bottomGridAreas,
  describeBottomAlignment,
  normalizeBottomAlignment,
  resolveBottomSpan,
} from "../src/lib/bottomAlignment.js";

const both = { left: true, right: true };

test("each mode spans the named columns and the excluded side owns its lower corner", () => {
  assert.deepEqual(resolveBottomSpan("center", both), { spans: ["center"], sideOwnsLowerCorner: { left: true, right: true } });
  assert.deepEqual(resolveBottomSpan("center-left", both), { spans: ["left", "center"], sideOwnsLowerCorner: { left: false, right: true } });
  assert.deepEqual(resolveBottomSpan("center-right", both), { spans: ["center", "right"], sideOwnsLowerCorner: { left: true, right: false } });
  assert.deepEqual(resolveBottomSpan("full", both), { spans: ["left", "center", "right"], sideOwnsLowerCorner: { left: false, right: false } });
});

test("a hidden side column contributes nothing", () => {
  assert.deepEqual(resolveBottomSpan("full", { left: false, right: true }), { spans: ["center", "right"], sideOwnsLowerCorner: { left: false, right: false } });
  assert.deepEqual(resolveBottomSpan("center-left", { left: false, right: false }), { spans: ["center"], sideOwnsLowerCorner: { left: false, right: false } });
});

test("grid areas put the bottom pane under the spanned columns only", () => {
  assert.deepEqual(bottomGridAreas("center-right", both), {
    columns: ["left", "center", "right"],
    rows: [["left", "center", "right"], ["left", "bottom", "bottom"]],
  });
  assert.deepEqual(bottomGridAreas("full", both).rows[1], ["bottom", "bottom", "bottom"]);
  assert.deepEqual(bottomGridAreas("center", { left: false, right: true }).rows, [["center", "right"], ["bottom", "right"]]);
});

test("stored values are validated and every mode has a name", () => {
  assert.equal(normalizeBottomAlignment("full"), "full");
  assert.equal(normalizeBottomAlignment("wide"), "center");
  assert.equal(normalizeBottomAlignment(undefined), "center");
  assert.deepEqual(BOTTOM_ALIGNMENTS.map(describeBottomAlignment), ["Centre only", "Centre and left", "Centre and right", "Full width"]);
});

import {
  BOTTOM_ALIGNMENT_STORAGE_KEY,
  BOTTOM_DOCK_DEFAULT_HEIGHT_PX,
  BOTTOM_DOCK_MIN_HEIGHT_PX,
  clampBottomDockHeight,
  resolveBottomDockTargets,
  unionDockRect,
  useBottomAlignmentStore,
} from "../src/lib/bottomAlignment.js";

test("dock targets: Centre only stays in the conversation column; other modes name the spanned shell columns", () => {
  const shell = { sidebarVisible: true, sidePaneVisible: true, sidePaneDock: "right" as const };
  assert.equal(resolveBottomDockTargets("center", shell), null);
  assert.deepEqual(resolveBottomDockTargets("center-left", shell), ["sidebar", "conversation"]);
  assert.deepEqual(resolveBottomDockTargets("center-right", shell), ["conversation", "side-pane"]);
  assert.deepEqual(resolveBottomDockTargets("full", shell), ["sidebar", "conversation", "side-pane"]);
  // A left-docked side pane is part of the left; there is nothing on the right.
  const dockedLeft = { ...shell, sidePaneDock: "left" as const };
  assert.deepEqual(resolveBottomDockTargets("center-left", dockedLeft), ["sidebar", "side-pane", "conversation"]);
  assert.equal(resolveBottomDockTargets("center-right", dockedLeft), null);
  assert.deepEqual(resolveBottomDockTargets("full", dockedLeft), ["sidebar", "side-pane", "conversation"]);
});

test("hidden columns contribute nothing, so a mode that names them behaves as the narrower one", () => {
  assert.equal(resolveBottomDockTargets("center-left", { sidebarVisible: false, sidePaneVisible: true, sidePaneDock: "right" }), null);
  assert.equal(resolveBottomDockTargets("center-right", { sidebarVisible: true, sidePaneVisible: false, sidePaneDock: "right" }), null);
  assert.deepEqual(resolveBottomDockTargets("full", { sidebarVisible: true, sidePaneVisible: false, sidePaneDock: "right" }), ["sidebar", "conversation"]);
  assert.equal(resolveBottomDockTargets("full", { sidebarVisible: false, sidePaneVisible: false, sidePaneDock: "right" }), null);
});

test("Code-only mode (conversation hidden) docks the terminal under the side pane so Terminal always opens visibly", () => {
  const codeOnly = {
    sidebarVisible: true,
    sidePaneVisible: true,
    sidePaneDock: "left" as const,
    conversationHidden: true,
  };
  assert.deepEqual(resolveBottomDockTargets("center", codeOnly), ["side-pane"]);
  assert.deepEqual(resolveBottomDockTargets("center-right", codeOnly), ["side-pane"]);
  assert.deepEqual(resolveBottomDockTargets("center-left", codeOnly), ["sidebar", "side-pane"]);
  assert.deepEqual(resolveBottomDockTargets("full", codeOnly), ["sidebar", "side-pane"]);
  assert.deepEqual(
    resolveBottomDockTargets("full", { ...codeOnly, sidebarVisible: false }),
    ["side-pane"],
  );
  assert.equal(
    resolveBottomDockTargets("center", { ...codeOnly, sidePaneVisible: false }),
    null,
  );
});

test("the dock covers the union of the spanned columns and ends at the lowest one", () => {
  const shell = { left: 10, bottom: 800 };
  const rect = unionDockRect(shell, [
    { left: 10, right: 270, bottom: 800 },
    { left: 270, right: 900, bottom: 796 },
  ]);
  assert.deepEqual(rect, { left: 0, width: 890, bottom: 0 });
  assert.equal(unionDockRect(shell, []), null);
});

test("the stored mode and height are validated, bounded and persisted", () => {
  const memory = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => void memory.set(key, value) },
  });
  useBottomAlignmentStore.getState().setAlignment("full");
  assert.equal(memory.get(BOTTOM_ALIGNMENT_STORAGE_KEY), "full");
  useBottomAlignmentStore.getState().setAlignment("sideways" as never);
  assert.equal(useBottomAlignmentStore.getState().alignment, "center", "an unknown mode falls back to Centre only");
  assert.equal(clampBottomDockHeight(10), BOTTOM_DOCK_MIN_HEIGHT_PX);
  assert.equal(clampBottomDockHeight(Number.NaN), BOTTOM_DOCK_DEFAULT_HEIGHT_PX);
  assert.equal(clampBottomDockHeight(900, 400), 400);
  useBottomAlignmentStore.getState().setHeight(333);
  assert.equal(useBottomAlignmentStore.getState().height, 333);
  useBottomAlignmentStore.getState().setAlignment("center");
});
