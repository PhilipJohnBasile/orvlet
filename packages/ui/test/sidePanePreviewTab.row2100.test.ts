// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePanePreviewTab.row2100.test.ts
// Preview tab that browsing reuses (specs/side-pane-preview-tab.md, ledger row 2100).
import assert from "node:assert/strict";
import test from "node:test";
import {
  keepSidePanePreviewTab,
  openCodeViewerPreviewSidePane,
  openCodeViewerSidePane,
  type CodeViewerSidePaneTab,
  type WorkspaceSidePaneState,
} from "../src/lib/workspaceSidePane.js";

const file = (path: string) => ({ type: "file" as const, title: path, path, workspacePath: "/w" });
const codeTabs = (state: WorkspaceSidePaneState | null) =>
  (state?.tabs ?? []).filter((tab): tab is CodeViewerSidePaneTab => tab.type === "code-viewer");
const names = (state: WorkspaceSidePaneState | null) => codeTabs(state).map((tab) => `${tab.source.title}${tab.preview ? "*" : ""}`);

test("the next single click replaces the preview tab in place", () => {
  let state = openCodeViewerPreviewSidePane(null, file("a.ts"), "t1");
  state = openCodeViewerPreviewSidePane(state, file("b.ts"), "t1");
  state = openCodeViewerPreviewSidePane(state, file("c.ts"), "t1");
  assert.deepEqual(names(state), ["c.ts*"]);
  assert.equal(state.activeTabId, codeTabs(state)[0]!.id);
});

test("a kept tab stays and the next preview opens after it", () => {
  let state = openCodeViewerPreviewSidePane(null, file("a.ts"), "t1");
  state = keepSidePanePreviewTab(state, state.activeTabId);
  state = openCodeViewerPreviewSidePane(state, file("b.ts"), "t1");
  state = openCodeViewerPreviewSidePane(state, file("c.ts"), "t1");
  assert.deepEqual(names(state), ["a.ts", "c.ts*"]);
});

test("clicking the already-active preview keeps it", () => {
  let state = openCodeViewerPreviewSidePane(null, file("a.ts"), "t1");
  state = openCodeViewerPreviewSidePane(state, file("a.ts"), "t1");
  assert.deepEqual(names(state), ["a.ts"]);
  state = openCodeViewerPreviewSidePane(state, file("b.ts"), "t1");
  assert.deepEqual(names(state), ["a.ts", "b.ts*"]);
});

test("a source already open as a normal tab is only activated, not downgraded", () => {
  let state = openCodeViewerSidePane(null, file("a.ts"), undefined);
  state = openCodeViewerSidePane(state, file("b.ts"), undefined);
  state = openCodeViewerPreviewSidePane(state, file("a.ts"), undefined);
  assert.deepEqual(names(state), ["a.ts", "b.ts"]);
  assert.equal(codeTabs(state)[0]!.id, state.activeTabId);
});

test("preview slots are per task owner and keep never touches non-previews", () => {
  let state = openCodeViewerPreviewSidePane(null, file("a.ts"), "t1");
  state = openCodeViewerPreviewSidePane(state, file("b.ts"), "t2");
  assert.deepEqual(names(state), ["a.ts*", "b.ts*"]);
  const same = keepSidePanePreviewTab(state, "missing");
  assert.equal(same, state);
  const kept = keepSidePanePreviewTab(state, state.activeTabId);
  assert.deepEqual(names(kept), ["a.ts*", "b.ts"]);
  assert.equal(keepSidePanePreviewTab(kept, kept!.activeTabId), kept);
  assert.equal(keepSidePanePreviewTab(null, "x"), null);
});

test("one preview slot per tab group: a preview in another group is not replaced", () => {
  // The app merges the returned state over the previous one and reconciles new tabs into the target group.
  const open = (prev: WorkspaceSidePaneState, path: string): WorkspaceSidePaneState => {
    const next = openCodeViewerPreviewSidePane(prev, file(path), "t1");
    const merged = { ...prev, ...next };
    const split = merged.regionSplit!;
    const added = merged.tabs.find((tab) => !prev.tabs.some((old) => old.id === tab.id));
    if (added && !split.tabRegions?.[added.id]) {
      return { ...merged, regionSplit: { ...split, tabRegions: { ...split.tabRegions, [added.id]: split.target } } };
    }
    return merged;
  };
  let state = openCodeViewerPreviewSidePane(null, file("a.ts"), "t1");
  const aId = state.activeTabId;
  state = {
    ...state,
    regionSplit: {
      workspaceKey: "/w",
      ownerTaskId: "t1",
      target: "upper",
      root: {
        type: "split", id: "s", direction: "vertical", ratio: 0.5,
        first: { type: "leaf", region: "upper" }, second: { type: "leaf", region: "lower" },
      },
      tabRegions: { [aId]: "upper" },
      activeTabIds: { upper: aId },
    },
  };
  state = { ...state, regionSplit: { ...state.regionSplit!, target: "lower" } };
  state = open(state, "b.ts");
  assert.deepEqual(names(state), ["a.ts*", "b.ts*"]);
  const bId = state.activeTabId;
  assert.equal(state.regionSplit!.tabRegions![bId], "lower");
  state = open(state, "c.ts");
  assert.deepEqual(names(state), ["a.ts*", "c.ts*"]);
  const cId = state.activeTabId;
  assert.equal(state.regionSplit!.tabRegions![cId], "lower");
  assert.equal(state.regionSplit!.tabRegions![bId], undefined);
  assert.equal(state.regionSplit!.activeTabIds!.upper, aId);
  state = { ...state, regionSplit: { ...state.regionSplit!, target: "upper" } };
  state = open(state, "d.ts");
  assert.deepEqual(names(state), ["d.ts*", "c.ts*"]);
});
