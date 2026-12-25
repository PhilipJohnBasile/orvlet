// specs/side-pane-layout.md "Dock side". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneDock.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDE_PANE_REGION_LAYOUT_STORAGE_KEY,
  readStoredSidePaneRegionLayout,
  sanitizeSidePaneRegionLayout,
  writeStoredSidePaneRegionLayout,
} from "../src/lib/sidePaneRegionLayoutStore.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

test("window controls: the leftmost bar takes the inset (side pane when docked left and open)", async () => {
  const { windowControlsInsetTarget, windowControlsPaddingClass } = await import("../src/lib/windowControlsInset.js");
  assert.equal(windowControlsInsetTarget({ isSidebarVisible: true, sidePaneDock: "left", isSidePaneVisible: true }), "none");
  assert.equal(windowControlsInsetTarget({ isSidebarVisible: false, sidePaneDock: "left", isSidePaneVisible: true }), "side-pane");
  assert.equal(windowControlsInsetTarget({ isSidebarVisible: false, sidePaneDock: "left", isSidePaneVisible: false }), "header");
  assert.equal(windowControlsInsetTarget({ isSidebarVisible: false, sidePaneDock: "right", isSidePaneVisible: true }), "header");
  assert.equal(windowControlsPaddingClass({ isMacDesktop: true }), "pl-[var(--desktop-top-overlay-inset,18.5rem)]");
  assert.equal(windowControlsPaddingClass({ isMacDesktop: true, isMacFullscreen: true }), "pl-[var(--desktop-top-overlay-inset,13.5rem)]");
  assert.equal(windowControlsPaddingClass({}), "pl-[var(--desktop-top-overlay-inset,13.5rem)]");
});

test("layouts written before docking keep the side pane on the right; left is kept", () => {
  assert.equal(sanitizeSidePaneRegionLayout({ version: 1, lowerKinds: [], lowerRatio: 0.5 }).dock, "right");
  assert.equal(sanitizeSidePaneRegionLayout({ version: 1, dock: "left" }).dock, "left");
  assert.equal(sanitizeSidePaneRegionLayout({ version: 1, dock: "top" }).dock, "right");
  assert.equal(sanitizeSidePaneRegionLayout(null).dock, "right");
});

test("the dock side is stored with the layout and read back", () => {
  const storage = memoryStorage();
  writeStoredSidePaneRegionLayout({ dock: "left", lowerKinds: ["background-tasks"], lowerRatio: 0.4, suggestionOffered: true }, storage);
  const stored = JSON.parse(storage.values.get(SIDE_PANE_REGION_LAYOUT_STORAGE_KEY)!) as { dock: string };
  assert.equal(stored.dock, "left");
  const read = readStoredSidePaneRegionLayout(storage);
  assert.equal(read.dock, "left");
  assert.deepEqual(read.lowerKinds, ["background-tasks"]);
});
