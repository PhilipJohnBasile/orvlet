import assert from "node:assert/strict";
import test from "node:test";
import * as regions from "../src/lib/sidePaneRegions.js";
import {
  getVisibleSidePaneTabs,
  closeSidePaneTab,
  normalizeWorkspaceSidePaneState,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "../src/lib/workspaceSidePane.js";
import { sidePaneGroupRegions } from "../src/lib/sidePaneGroupTree.js";

const scope = { workspaceKey: "remote:one:/w", ownerTaskId: "owner" };
const noKinds = new Set<string>();
const tab = (
  id: string,
  owner = "owner",
  workspace = scope.workspaceKey,
): WorkspaceSidePaneTab => ({
  id,
  type: "terminal",
  title: id,
  ownerTaskId: owner,
  workspaceKey: workspace,
});
const initial = (): WorkspaceSidePaneState => ({
  tabs: [tab("one"), tab("two")],
  activeTabId: "one",
});
const view = (state: WorkspaceSidePaneState, selectedScope = scope) =>
  regions.resolveSidePaneRegionView(
    state,
    getVisibleSidePaneTabs(state.tabs, selectedScope),
    selectedScope,
  );
const reconcile = (prev: WorkspaceSidePaneState, next: WorkspaceSidePaneState | null) =>
  regions.reconcileSidePaneRegions(prev, next, { scope, lowerKinds: noKinds })!;

test("clicked groups produce a two-by-two tree and splitting at four is a referential no-op", () => {
  const original = initial();
  let state = regions.openSidePaneSplit(original, scope, "horizontal", "upper");
  state = regions.openSidePaneSplit(state, scope, "vertical", "upper");
  state = regions.openSidePaneSplit(state, scope, "vertical", "lower");
  const root = state.regionSplit!.root!;
  assert.equal(root.type, "split");
  assert.ok(root.type === "split" && root.direction === "horizontal");
  assert.ok(root.first.type === "split" && root.first.direction === "vertical");
  assert.ok(root.second.type === "split" && root.second.direction === "vertical");
  assert.deepEqual(sidePaneGroupRegions(root), ["upper", "third", "lower", "fourth"]);
  assert.equal(state.tabs, original.tabs);
  assert.equal(regions.openSidePaneSplit(state, scope, "horizontal", "third"), state);
});

test("repeated same-axis splits create three then four groups without rotating prior dividers", () => {
  let state = regions.openSidePaneSplit(initial(), scope, "horizontal");
  state = regions.openSidePaneSplit(state, scope, "horizontal", "lower");
  state = regions.openSidePaneSplit(state, scope, "horizontal", "third");
  assert.equal(view(state).groups.length, 4);
  assert.equal(state.regionSplit!.root!.type, "split");
  assert.ok(
    state.regionSplit!.root!.type === "split" &&
      state.regionSplit!.root!.direction === "horizontal",
  );
});

test("legacy divider direction and lower ratio survive materialization", () => {
  const state = { ...initial(), lowerTabIds: ["two"], lowerActiveTabId: "two" };
  const next = regions.openSidePaneSplit(state, scope, "vertical", "upper", 0.35, "horizontal");
  const root = next.regionSplit!.root!;
  assert.ok(root.type === "split");
  assert.equal(root.direction, "horizontal");
  assert.equal(root.ratio, 0.65);
  assert.equal(root.second.type, "leaf");
  assert.equal(regions.getSidePaneTabRegion(next, "two"), "lower");
  assert.equal(view(next).groups.length, 3);
});

test("each group remembers its own selection and explicit opens use the focused third group", () => {
  let state = regions.openSidePaneSplit(initial(), scope, "horizontal");
  state = regions.openSidePaneSplit(state, scope, "vertical", "upper");
  state = regions.reconcileSidePaneRegions(
    state,
    { tabs: [...state.tabs, tab("new")], activeTabId: "new" },
    { scope, lowerKinds: noKinds, opened: true },
  )!;
  assert.equal(regions.getSidePaneTabRegion(state, "new"), "third");
  assert.equal(view(state).groups.find((group) => group.region === "upper")!.activeTabId, "one");
  assert.equal(view(state).groups.find((group) => group.region === "third")!.activeTabId, "new");
  const focused = regions.focusSidePaneRegion(state, scope, "upper")!;
  const reopened = regions.reconcileSidePaneRegions(
    focused,
    { ...focused, activeTabId: "new" },
    { scope, lowerKinds: noKinds, opened: true },
  )!;
  assert.equal(regions.getSidePaneTabRegion(reopened, "new"), "upper");
});

test("closed active tab falls back in the same third group, preserving other group selections", () => {
  let state = regions.openSidePaneSplit(initial(), scope);
  state = regions.openSidePaneSplit(state, scope, "horizontal", "upper");
  for (const id of ["a", "b"])
    state = regions.reconcileSidePaneRegions(
      state,
      { tabs: [...state.tabs, tab(id)], activeTabId: id },
      { scope, lowerKinds: noKinds, opened: true },
    )!;
  state = reconcile(state, { ...state, activeTabId: "a" });
  const next = reconcile(state, closeSidePaneTab(state, "a"));
  assert.equal(next.activeTabId, "b");
  assert.equal(next.regionSplit!.tabRegions!.a, undefined);
  assert.equal(view(next).groups.find((group) => group.region === "upper")!.activeTabId, "one");
  assert.equal(view(next).groups.find((group) => group.region === "third")!.activeTabId, "b");
});

test("closing upper merges tabs without destroying resources and final close restores legacy moves", () => {
  const foreign = tab("foreign", "other");
  const original = { ...initial(), tabs: [...initial().tabs, foreign], lowerTabIds: [foreign.id] };
  let state = regions.openSidePaneSplit(original, scope, "horizontal");
  state = regions.openSidePaneSplit(state, scope, "vertical", "lower");
  const ids = new Set(["one", "two", "foreign"]);
  state = regions.mergeSidePaneRegion(state, ids, scope, "upper")!;
  assert.equal(state.tabs, original.tabs);
  assert.equal(state.tabs[2], foreign);
  assert.equal(view(state).upperTabs.length, 2, "legacy upper alias follows first surviving group");
  assert.equal(state.lowerTabIds?.includes(foreign.id), true);
  state = regions.mergeSidePaneRegion(state, ids, scope, "third")!;
  assert.equal(state.regionSplit, null);
  assert.deepEqual(state.lowerTabIds, ["foreign"]);
  const moved = regions.moveSidePaneTabToRegion(state, "two", "lower", {
    visibleTabIds: new Set(["one", "two"]),
  });
  assert.ok(moved.moved);
  assert.equal(regions.getSidePaneTabRegion(moved.state, "two"), "lower");
  const splitAgain = regions.openSidePaneSplit(moved.state, scope, "horizontal", "upper");
  assert.equal(view(splitAgain).groups.length, 3, "existing populated legacy split is preserved");
});

test("legacy populated group close works for either group and leaves other owners untouched", () => {
  const original = {
    ...initial(),
    tabs: [...initial().tabs, tab("foreign", "other")],
    lowerTabIds: ["two", "foreign"],
  };
  for (const region of ["upper", "lower"] as const) {
    const merged = regions.mergeSidePaneRegion(
      original,
      new Set(original.tabs.map((t) => t.id)),
      scope,
      region,
    )!;
    assert.equal(merged.tabs, original.tabs);
    assert.deepEqual(merged.lowerTabIds, ["foreign"]);
    assert.equal(view(merged).isSplit, false);
  }
});

test("resize clamps only the selected subtree and invalid/foreign focus is a no-op", () => {
  let state = regions.openSidePaneSplit(initial(), scope, "horizontal");
  state = regions.openSidePaneSplit(state, scope, "vertical", "lower");
  const root = state.regionSplit!.root!;
  assert.ok(root.type === "split" && root.second.type === "split");
  const childId = root.second.id;
  const resized = regions.resizeSidePaneSplit(state, scope, childId, 2)!;
  assert.ok(
    resized.regionSplit!.root!.type === "split" &&
      resized.regionSplit!.root!.second.type === "split",
  );
  assert.equal(resized.regionSplit!.root!.ratio, root.ratio);
  assert.equal(resized.regionSplit!.root!.second.ratio, 0.8);
  assert.equal(regions.resizeSidePaneSplit(state, scope, "absent", 0.3), state);
  assert.equal(
    regions.focusSidePaneRegion(state, { ...scope, workspaceKey: "remote:two:/w" }, "upper"),
    state,
  );
  assert.equal(regions.focusSidePaneRegion(state, scope, "fourth"), state);
});

test("foreign owner updates follow legacy admission and never select hidden group tabs", () => {
  let state = regions.openSidePaneSplit(initial(), scope);
  state = {
    ...state,
    tabs: [...state.tabs, tab("b1", "other"), tab("b2", "other")],
    activeTabId: "b1",
  };
  const foreignScope = { ...scope, ownerTaskId: "other" };
  const next = regions.reconcileSidePaneRegions(state, closeSidePaneTab(state, "b1"), {
    scope: foreignScope,
    lowerKinds: noKinds,
  })!;
  assert.equal(next.activeTabId, "b2");
  assert.equal(next.regionSplit, state.regionSplit);
  const opened = regions.reconcileSidePaneRegions(
    next,
    { tabs: [...next.tabs, tab("b3", "other")], activeTabId: "b3" },
    { scope: foreignScope, lowerKinds: new Set(["terminal"]), opened: true },
  )!;
  assert.equal(opened.regionSplit, state.regionSplit);
  assert.equal(regions.getSidePaneTabRegion(opened, "b3"), "lower");
  assert.equal(view(opened).groups[0]!.activeTabId, "one");
});

test("background foreign tab arrival does not create membership in the retained owner's tree", () => {
  const opened = regions.openSidePaneSplit(initial(), scope);
  const state = reconcile(opened, opened);
  const next = regions.reconcileSidePaneRegions(
    state,
    { ...state, tabs: [...state.tabs, tab("foreign", "other")] },
    { lowerKinds: noKinds },
  )!;
  assert.deepEqual(next.regionSplit!.tabRegions, state.regionSplit!.tabRegions);
  assert.equal(next.regionSplit!.tabRegions!.foreign, undefined);
  assert.equal(next.regionSplit!.root, state.regionSplit!.root);
  assert.equal(regions.reconcileSidePaneRegions(next, next, { lowerKinds: noKinds }), next);
});

test("special root/parent tab visibility and remote identities reuse the existing admission", () => {
  const background: WorkspaceSidePaneTab = {
    id: "bg",
    type: "background-tasks",
    workspacePath: "/w",
    workspaceKey: scope.workspaceKey,
    ownerTaskId: "child",
    rootSessionId: scope.ownerTaskId,
  };
  let state = regions.openSidePaneSplit(
    { tabs: [background, tab("remote", "owner", "remote:two:/w")], activeTabId: "bg" },
    scope,
  );
  state = regions.reconcileSidePaneRegions(
    state,
    { ...state, activeTabId: "bg" },
    { scope, lowerKinds: noKinds, opened: true },
  )!;
  assert.equal(regions.getSidePaneTabRegion(state, "bg"), "lower");
  assert.deepEqual(
    view(state).groups.flatMap((group) => group.tabs.map((t) => t.id)),
    ["bg"],
  );
  assert.equal(view(state, { ...scope, workspaceKey: "remote:two:/w" }).isSplit, false);
});

test("reconcile, current focus and equal resize are referential no-ops after normalization", () => {
  const opened = regions.openSidePaneSplit(initial(), scope);
  const state = reconcile(opened, opened);
  assert.equal(reconcile(state, state), state);
  assert.equal(regions.focusSidePaneRegion(state, scope, state.regionSplit!.target), state);
  const root = state.regionSplit!.root!;
  assert.ok(root.type === "split");
  assert.equal(regions.resizeSidePaneSplit(state, scope, root.id, root.ratio), state);
  assert.equal(normalizeWorkspaceSidePaneState(state), state);
});

test("moving to missing group is refused and third group reorder preserves tab objects", () => {
  let state = regions.openSidePaneSplit(initial(), scope);
  assert.equal(regions.moveSidePaneTabToRegion(state, "one", "third").moved, false);
  state = regions.openSidePaneSplit(state, scope, "horizontal", "lower");
  for (const id of ["one", "two"]) {
    const moved = regions.moveSidePaneTabToRegion(state, id, "third");
    assert.ok(moved.moved);
    state = reconcile(state, moved.state);
  }
  const first = state.tabs.find((t) => t.id === "one")!;
  const moved = regions.moveSidePaneTabToRegion(state, "two", "third", { beforeTabId: "one" });
  assert.ok(moved.moved);
  assert.deepEqual(
    moved.state.tabs.map((t) => t.id),
    ["two", "one"],
  );
  assert.equal(moved.state.tabs[1], first);
});
