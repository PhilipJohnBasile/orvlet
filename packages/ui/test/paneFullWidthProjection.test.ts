import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_PANE_LAYOUT,
  V4_PRIMARY_PANE_ID,
  findBottomSplitForPane,
  leafPaneIds,
  setPaneLayoutSplitSpan,
  splitPaneAt,
  splitPaneAtSide,
  withPaneBottomSpan,
  type PaneLayoutSnapshot,
} from "../src/v4/paneLayoutTree.js";
import {
  collectNumericDividers,
  projectBodyRects,
  resolveFullWidthBottom,
} from "../src/v4/paneFullWidthProjection.js";
import { computePaneRects, type PaneRect } from "../src/v4/splitViewCommands.js";
import {
  persistPaneLayout,
  readPersistedPaneLayout,
} from "../src/v4/paneLayoutPersistence.js";

const binding = { workspaceScope: { workspacePath: "/p" }, sessionId: null } as const;

function splitDownFull(): PaneLayoutSnapshot {
  return splitPaneAt(
    INITIAL_PANE_LAYOUT,
    V4_PRIMARY_PANE_ID,
    "column",
    { ...binding },
    { spanFull: true },
  );
}

function assertDisjoint(rects: PaneRect[], label: string) {
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]!;
      const b = rects[j]!;
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      assert.ok(
        overlapX <= 1e-9 || overlapY <= 1e-9,
        `${label}: rects ${i} and ${j} overlap (${JSON.stringify(a)} vs ${JSON.stringify(b)})`,
      );
    }
  }
}

test("split down with spanFull marks only the new column split; row splits ignore it", () => {
  const full = splitDownFull();
  assert.equal(full.root.type, "split");
  assert.equal((full.root as { span?: string }).span, "full");
  const row = splitPaneAt(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "row", { ...binding }, {
    spanFull: true,
  });
  assert.equal((row.root as { span?: string }).span, undefined);
  const sideDown = splitPaneAtSide(
    INITIAL_PANE_LAYOUT,
    V4_PRIMARY_PANE_ID,
    "down",
    { ...binding },
    { spanFull: true },
  );
  assert.equal((sideDown.root as { span?: string }).span, "full");
  const sideUp = splitPaneAtSide(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "up", { ...binding }, {
    spanFull: true,
  });
  assert.equal((sideUp.root as { span?: string }).span, undefined);
});

test("toggling an open bottom pane flips only its split span, keeping ratios, bindings and focus", () => {
  const local = splitPaneAt(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "column", { ...binding });
  const bottom = findBottomSplitForPane(local.root, "pane-1");
  assert.deepEqual(bottom, { splitId: "n1", spanFull: false });
  const full = setPaneLayoutSplitSpan(local, "n1", true);
  assert.notEqual(full, local);
  assert.equal(full.panes, local.panes);
  assert.equal(full.focusedPaneId, local.focusedPaneId);
  assert.deepEqual(computePaneRects(full.root), computePaneRects(local.root));
  assert.equal(setPaneLayoutSplitSpan(full, "n1", true), full, "unchanged span is a no-op");
  assert.equal(setPaneLayoutSplitSpan(full, "missing", false), full);
  const back = withPaneBottomSpan(full.root, "pane-1", false);
  assert.equal((back as { span?: string }).span, undefined);
  assert.equal(findBottomSplitForPane(full.root, V4_PRIMARY_PANE_ID), null);
  assert.equal(withPaneBottomSpan(full.root, V4_PRIMARY_PANE_ID, true), full.root);
});

test("body projection is disjoint for dock right, dock left, closed and narrow widths", () => {
  const state = splitDownFull();
  for (const input of [
    { sidePaneOpen: true, dock: "right" as const, sidePaneWidthFraction: 0.4 },
    { sidePaneOpen: true, dock: "left" as const, sidePaneWidthFraction: 0.4 },
    { sidePaneOpen: true, dock: "right" as const, sidePaneWidthFraction: 0.65 },
    { sidePaneOpen: false, dock: "right" as const, sidePaneWidthFraction: 0.4 },
  ]) {
    const projected = projectBodyRects(state.root, input);
    const bottom = projected.panes.get("pane-1")!;
    const top = projected.panes.get(V4_PRIMARY_PANE_ID)!;
    assert.equal(bottom.x, 0, "bottom pane starts at the body edge");
    assert.equal(bottom.width, 1, "bottom pane spans the full body width");
    assert.equal(bottom.y, 0.5);
    assert.equal(top.y + top.height, 0.5, "top pane ends at the boundary");
    const rects = [...projected.panes.values()];
    if (projected.sidePane) {
      assert.equal(projected.sidePane.height, 0.5, "side pane ends at the boundary");
      assert.equal(
        projected.sidePane.x,
        input.dock === "left" ? 0 : 1 - input.sidePaneWidthFraction,
      );
      rects.push(projected.sidePane);
    } else {
      assert.equal(top.width, 1, "with no side pane the widths coincide");
    }
    assertDisjoint(rects, JSON.stringify(input));
  }
});

test("a nested split-down full-width bottom still projects disjointly in a 2x2 grid", () => {
  let state = splitPaneAt(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "row", { ...binding });
  state = splitPaneAt(state, V4_PRIMARY_PANE_ID, "column", { ...binding }, { spanFull: true });
  const full = resolveFullWidthBottom(state.root);
  assert.ok(full);
  assert.deepEqual(full.bottomPaneIds, ["pane-2"]);
  const projected = projectBodyRects(state.root, {
    sidePaneOpen: true,
    dock: "left",
    sidePaneWidthFraction: 0.3,
  });
  const bottom = projected.panes.get("pane-2")!;
  assert.equal(bottom.x, 0);
  assert.equal(bottom.width, 1);
  assertDisjoint(
    [...projected.panes.values(), projected.sidePane!],
    "nested full-width bottom",
  );
  // Stored geometry is untouched by projection.
  assert.deepEqual(leafPaneIds(state.root), [V4_PRIMARY_PANE_ID, "pane-2", "pane-1"]);
  const dividers = collectNumericDividers(state.root);
  assert.equal(dividers.filter((divider) => divider.spanFull).length, 1);
});

test("a full-width layout persists and restores with its span and geometry (relaunch)", () => {
  const storage = testDom.window.localStorage;
  (globalThis as unknown as { localStorage: Storage }).localStorage = storage;
  const key = "orvlet-v4-pane-layout:v2";
  try {
    const state = splitDownFull();
    persistPaneLayout(state);
    const restored = readPersistedPaneLayout();
    assert.ok(restored);
    assert.deepEqual(resolveFullWidthBottom(restored.root), resolveFullWidthBottom(state.root));
    assert.deepEqual(
      projectBodyRects(restored.root, {
        sidePaneOpen: true,
        dock: "right",
        sidePaneWidthFraction: 0.4,
      }).panes.get("pane-1"),
      { x: 0, y: 0.5, width: 1, height: 0.5 },
    );
  } finally {
    storage.removeItem(key);
  }
});

test("two windows project their own roots independently (second-window isolation)", () => {
  const windowA = splitDownFull();
  const windowB = splitPaneAt(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "column", { ...binding });
  const a = projectBodyRects(windowA.root, {
    sidePaneOpen: true,
    dock: "right",
    sidePaneWidthFraction: 0.4,
  });
  const b = projectBodyRects(windowB.root, {
    sidePaneOpen: true,
    dock: "right",
    sidePaneWidthFraction: 0.4,
  });
  assert.equal(a.panes.get("pane-1")!.width, 1);
  assert.equal(b.panes.get("pane-1")!.width, 0.6, "pane-local bottom stays in its column");
  assert.equal(b.sidePane!.height, 1, "pane-local layout keeps a full-height side pane");
});
