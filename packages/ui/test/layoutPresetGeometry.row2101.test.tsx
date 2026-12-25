// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/layoutPresetGeometry.row2101.test.tsx
// Layout presets capture and re-apply group-tree geometry, and Apply / Reset ask one confirmation.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  applySidePaneGroupGeometry,
  groupGeometryMatches,
  liveGroupGeometry,
  sanitizeGroupGeometry,
  useSidePaneGroupGeometryBridge,
} from "../src/lib/sidePaneGroupGeometry.js";
import {
  appliedLayoutPresetId,
  sanitizeUserLayoutPresets,
  saveUserLayoutPreset,
} from "../src/lib/layoutPresets.js";
import { DEFAULT_SIDE_PANE_REGION_LAYOUT, useSidePaneRegionLayoutStore } from "../src/lib/sidePaneRegionLayoutStore.js";
import { LayoutPresetsGroup } from "../src/settings/LayoutPresetsGroup.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import type { SidePaneGroupNode } from "../src/lib/sidePaneGroupTree.js";
import type { WorkspaceSidePaneState } from "../src/lib/workspaceSidePane.js";

const scope = { workspaceKey: "/w", ownerTaskId: "t1" };
const leaf = (region: "upper" | "lower" | "third" | "fourth"): SidePaneGroupNode => ({ type: "leaf", region });
const split = (id: string, direction: "horizontal" | "vertical", ratio: number, first: SidePaneGroupNode, second: SidePaneGroupNode): SidePaneGroupNode => ({
  type: "split", id, direction, ratio, first, second,
});
const tab = (id: string) =>
  ({ id, type: "code-viewer", title: id, workspaceKey: "/w", ownerTaskId: "t1", sourceKey: id, source: { type: "file", title: id, path: id, workspacePath: "/w" } }) as never;
const base = (): WorkspaceSidePaneState => ({ tabs: [tab("a"), tab("b"), tab("c")], activeTabId: "a" });

test("applying a four-group shape keeps every tab and reading it back gives the same shape", () => {
  const root = split("s1", "horizontal", 0.5, split("s2", "vertical", 0.6, leaf("upper"), leaf("third")), split("s3", "vertical", 0.4, leaf("lower"), leaf("fourth")));
  const applied = applySidePaneGroupGeometry(base(), scope, root)!;
  assert.equal(applied.tabs.length, 3);
  assert.ok(groupGeometryMatches(liveGroupGeometry(applied, scope), root));
  assert.equal(applied.regionSplit!.target, "upper");
  // Re-applying a smaller shape moves tabs of the removed groups to the first group, closing none.
  const two = split("s9", "vertical", 0.5, leaf("upper"), leaf("lower"));
  const moved = { ...applied, regionSplit: { ...applied.regionSplit!, tabRegions: { a: "upper", b: "third", c: "fourth" } as never } } as WorkspaceSidePaneState;
  const smaller = applySidePaneGroupGeometry(moved, scope, two)!;
  assert.equal(smaller.tabs.length, 3);
  assert.deepEqual(smaller.regionSplit!.tabRegions, { a: "upper", b: "upper", c: "upper" });
  // null collapses to one group.
  const single = applySidePaneGroupGeometry(smaller, scope, null)!;
  assert.equal(single.regionSplit, null);
  assert.equal(liveGroupGeometry(single, scope), null);
});

test("saved presets carry the geometry, sanitize it, and the applied mark compares it", () => {
  const root = split("s1", "horizontal", 0.5, leaf("upper"), leaf("lower"));
  const saved = saveUserLayoutPreset([], "Two groups", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "u1", root);
  assert.ok(saved.ok);
  const [restored] = sanitizeUserLayoutPresets(JSON.parse(JSON.stringify(saved.presets)));
  assert.ok(groupGeometryMatches(restored!.frame.groups ?? null, root));
  assert.equal(appliedLayoutPresetId(DEFAULT_SIDE_PANE_REGION_LAYOUT, saved.presets, root), "balanced");
  // Built-ins ignore geometry; the saved preset is the exact match only while the shape is live.
  assert.equal(appliedLayoutPresetId(DEFAULT_SIDE_PANE_REGION_LAYOUT, [], null), "balanced");
  assert.equal(sanitizeGroupGeometry({ type: "split", id: "x", direction: "sideways" }), undefined);
  assert.equal(sanitizeGroupGeometry(null), null);
});

test("Apply asks one confirmation, then replaces the layout and requests the saved geometry", async () => {
  const root = split("s1", "horizontal", 0.4, leaf("upper"), leaf("lower"));
  const saved = saveUserLayoutPreset([], "Mine", { ...DEFAULT_SIDE_PANE_REGION_LAYOUT, dock: "left" }, () => "u1", root);
  assert.ok(saved.ok);
  const memory = new Map<string, string>([["orvlet-layout-presets:v1", JSON.stringify(saved.presets)]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    },
  });
  useSidePaneRegionLayoutStore.getState().applyFrame({ ...DEFAULT_SIDE_PANE_REGION_LAYOUT });
  useSidePaneGroupGeometryBridge.setState({ live: null, pending: null });
  const container = testDom.window.document.getElementById("root")!;
  const reactRoot = createRoot(container);
  await act(async () => reactRoot.render(<LayoutPresetsGroup />));
  const card = container.querySelector('[data-layout-preset="u1"]')!;
  assert.ok(card);
  const applyButton = [...card.querySelectorAll("button")].find((button) => button.textContent === "Apply")!;
  await act(async () => applyButton.click());
  // One confirmation is pending, and nothing changed yet.
  const pending = useConfirmDialogStore.getState().pendingRequest;
  assert.ok(pending, "a confirmation is requested");
  assert.match(pending.title, /Apply the Mine layout/u);
  assert.equal(useSidePaneRegionLayoutStore.getState().dock, "right");
  assert.equal(useSidePaneGroupGeometryBridge.getState().pending, null);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
  assert.equal(useSidePaneRegionLayoutStore.getState().dock, "right");
  // Apply again and confirm.
  await act(async () => applyButton.click());
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.equal(useSidePaneRegionLayoutStore.getState().dock, "left");
  const request = useSidePaneGroupGeometryBridge.getState().pending;
  assert.ok(request && groupGeometryMatches(request.root, root));
  // Reset layout asks too, then applies Balanced.
  const reset = [...container.querySelectorAll("button")].find((button) => button.textContent === "Reset layout")!;
  await act(async () => reset.click());
  assert.match(useConfirmDialogStore.getState().pendingRequest!.title, /Reset layout/u);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.equal(useSidePaneRegionLayoutStore.getState().dock, "right");
  await act(async () => reactRoot.unmount());
});
