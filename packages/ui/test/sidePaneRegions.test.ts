// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneRegions.test.ts
// specs/side-pane-layout.md: region model, placement, move, close, restore and stored layout.
import assert from "node:assert/strict";
import test from "node:test";

// The stored layout is read when the store module loads: install a task-window location and a
// storage first, so the module is exercised the way a task window loads it.
const storage = new Map<string, string>();
const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: () => null,
  length: 0,
};
Object.defineProperty(globalThis, "localStorage", { value: fakeLocalStorage, configurable: true });
Object.defineProperty(globalThis, "location", {
  value: { search: "?windowRole=task" },
  configurable: true,
});
storage.set(
  "orvlet-side-pane-regions:v1",
  JSON.stringify({
    version: 1,
    lowerKinds: ["background-tasks"],
    lowerRatio: 0.4,
    suggestionOffered: false,
  }),
);

const regions = await import("../src/lib/sidePaneRegions.js");
const layoutStore = await import("../src/lib/sidePaneRegionLayoutStore.js");
const sidePane = await import("../src/lib/workspaceSidePane.js");
type State = import("../src/lib/workspaceSidePane.js").WorkspaceSidePaneState;
type Tab = import("../src/lib/workspaceSidePane.js").WorkspaceSidePaneTab;

function browser(id: string, ownerTaskId: string | null = "task-1"): Tab {
  return { id, type: "browser", ownerTaskId, workspaceKey: "/w", title: null, faviconUrl: null };
}
function terminal(id: string, ownerTaskId: string | null = "task-1"): Tab {
  return { id, type: "terminal", ownerTaskId, workspaceKey: "/w", title: id };
}
function tasksTab(rootSessionId = "task-1"): Tab {
  return {
    id: `background-tasks:%2Fw:${rootSessionId}`,
    type: "background-tasks",
    ownerTaskId: rootSessionId,
    workspaceKey: "/w",
    workspacePath: "/w",
    rootSessionId,
  };
}
const NO_KINDS = new Set<string>();

test("explicit split opens an empty group scoped to workspace identity and owner without adding a tab", () => {
  const scope = { workspaceKey: "/w", ownerTaskId: "task-1" };
  const original: State = { tabs: [browser("b")], activeTabId: "b" };
  const split = regions.openSidePaneSplit(original, scope);
  assert.equal(split.tabs, original.tabs);
  assert.equal(regions.resolveSidePaneRegionView(split, split.tabs, scope).isSplit, true);
  assert.equal(
    regions.resolveSidePaneRegionView(split, [], { ...scope, ownerTaskId: "task-2" }).isSplit,
    false,
  );
  assert.equal(
    regions.resolveSidePaneRegionView(split, [], { ...scope, workspaceKey: "remote:/w" }).isSplit,
    false,
  );
  const empty = regions.openSidePaneSplit(null, scope);
  assert.deepEqual(sidePane.normalizeWorkspaceSidePaneState(empty), empty);
  assert.equal(sidePane.resolveSidePaneScopeState(empty, scope).isSidePaneCollapsed, false);
  assert.equal(empty.tabs.length, 0);
});

test("explicit file opens use the selected group while background opens retain their placement", () => {
  const scope = { workspaceKey: "/w", ownerTaskId: "task-1" };
  const file = (name: string): Tab => ({
    id: name,
    type: "code-viewer",
    source: { type: "file", path: `/w/${name}`, title: name },
    sourceKey: name,
    workspaceKey: "/w",
    ownerTaskId: "task-1",
  });
  const first = file("first.ts"),
    second = file("second.ts"),
    third = file("third.ts");
  const original: State = { tabs: [first], activeTabId: first.id };
  const split = regions.openSidePaneSplit(original, scope);
  const opened = regions.reconcileSidePaneRegions(
    split,
    { tabs: [...split.tabs, second], activeTabId: second.id },
    { lowerKinds: NO_KINDS, scope, opened: true },
  )!;
  assert.deepEqual(opened.lowerTabIds, [second.id]);
  assert.equal(
    regions.resolveSidePaneRegionView(opened, opened.tabs, scope).upperActiveTabId,
    first.id,
  );
  const focused = regions.focusSidePaneRegion(opened, scope, "upper")!;
  const again = regions.reconcileSidePaneRegions(
    focused,
    { tabs: [...focused.tabs, third], activeTabId: third.id },
    { lowerKinds: new Set(["code-viewer"]), scope, opened: true },
  )!;
  assert.deepEqual(
    again.lowerTabIds,
    [second.id],
    "explicit upper choice overrides kind preference",
  );
  const background = regions.reconcileSidePaneRegions(
    split,
    { tabs: [...split.tabs, second], activeTabId: second.id },
    { lowerKinds: NO_KINDS, scope },
  )!;
  assert.equal(
    background.lowerTabIds,
    undefined,
    "background updates do not consume selected destination",
  );
});

test("closing a group moves its visible kinds to primary so the next file does not reopen the split", () => {
  const scope = { workspaceKey: "/w", ownerTaskId: "task-1" };
  const file = (name: string): Tab => ({
    id: name,
    type: "code-viewer",
    source: { type: "file", path: `/w/${name}`, title: name },
    sourceKey: name,
    workspaceKey: "/w",
    ownerTaskId: "task-1",
  });
  const first = file("one.ts"),
    second = file("two.ts"),
    third = file("three.ts");
  const split: State = {
    tabs: [first, second],
    activeTabId: second.id,
    lowerTabIds: [second.id],
    regionSplit: { ...scope, target: "lower" },
  };
  const merged = regions.mergeSidePaneLowerRegion(
    split,
    new Set(split.tabs.map((tab) => tab.id)),
    scope,
  )!;
  let lowerKinds = [
    "code-viewer",
    "terminal",
  ] as import("../src/lib/sidePaneRegions.js").SidePaneTabKind[];
  for (const tab of split.tabs)
    lowerKinds = layoutStore.applyKindRegion(lowerKinds, tab.type, "upper");
  assert.deepEqual(
    lowerKinds,
    ["terminal"],
    "only visible tab kinds change their next-open placement",
  );
  const reopened = regions.reconcileSidePaneRegions(
    merged,
    { tabs: [...merged.tabs, third], activeTabId: third.id },
    {
      scope,
      opened: true,
      lowerKinds: new Set(lowerKinds),
    },
  )!;
  assert.equal(regions.resolveSidePaneRegionView(reopened, reopened.tabs, scope).isSplit, false);
  assert.equal(reopened.activeTabId, third.id);
  assert.equal(reopened.tabs[0], first);
  assert.equal(reopened.tabs[1], second);
});

test("closing a split group merges tabs unchanged, preserves other owners and removes only explicit group state", () => {
  const scope = { workspaceKey: "/w", ownerTaskId: "task-1" };
  const tabs = [browser("b"), terminal("t"), browser("foreign", "task-2")];
  const original: State = {
    tabs,
    activeTabId: "t",
    lowerTabIds: ["t", "foreign"],
    regionSplit: { ...scope, target: "lower" },
  };
  const merged = regions.mergeSidePaneLowerRegion(original, new Set(["b", "t"]), scope)!;
  const result = regions.reconcileSidePaneRegions(original, merged, {
    lowerKinds: NO_KINDS,
    scope,
  })!;
  assert.equal(result.tabs, tabs, "no tab or session is destroyed or recreated");
  assert.equal(result.activeTabId, "t");
  assert.deepEqual(result.lowerTabIds, ["foreign"]);
  assert.equal(result.regionSplit, null);
  assert.equal(regions.resolveSidePaneRegionView(result, tabs.slice(0, 2), scope).isSplit, false);
});

test("explicit groups retain empty primary/secondary and follow draft promotion without sharing another task's scope", () => {
  const scope = { workspaceKey: "/w", ownerTaskId: null };
  const split = regions.openSidePaneSplit({ tabs: [browser("b", null)], activeTabId: "b" }, scope);
  const moved = regions.moveSidePaneTabToRegion(split, "b", "lower", { allowEmptyUpper: true });
  assert.equal(moved.moved, true);
  const state = regions.reconcileSidePaneRegions(split, moved.state, {
    lowerKinds: NO_KINDS,
    scope,
  })!;
  const view = regions.resolveSidePaneRegionView(state, state.tabs, scope);
  assert.equal(view.isSplit, true);
  assert.equal(view.upperTabs.length, 0);
  const promoted = sidePane.adoptDraftSidePaneTabs(state, {
    workspaceKey: "/w",
    sessionId: "task-1",
  })!;
  assert.equal(promoted.regionSplit?.ownerTaskId, "task-1");
  const cleared = regions.reconcileSidePaneRegions(state, null, { lowerKinds: NO_KINDS, scope })!;
  assert.equal(cleared.tabs.length, 0);
  assert.equal(regions.resolveSidePaneRegionView(cleared, [], scope).isSplit, true);
});

test("admitted final tab close retains the empty split for its owner, including an inactive workspace", async () => {
  const { removeClosedSidePaneTabs } = await import("../src/lib/closedSidePaneTabs.js");
  const scope = { workspaceKey: "/w", ownerTaskId: "task-1" };
  const tab = terminal("t");
  const split = regions.openSidePaneSplit({ tabs: [tab], activeTabId: tab.id }, scope);
  const removed = removeClosedSidePaneTabs(split, [tab]);
  assert.deepEqual(removed?.tabs, []);
  assert.deepEqual(
    removed?.regionSplit,
    split.regionSplit,
    "stored inactive workspace retains its explicit group",
  );
  assert.equal(sidePane.resolveSidePaneScopeState(removed, scope).isSidePaneCollapsed, false);
  assert.equal(
    sidePane.resolveSidePaneScopeState(removed, { ...scope, ownerTaskId: "task-2" })
      .isSidePaneCollapsed,
    true,
  );
  const reconciled = regions.reconcileSidePaneRegions(split, removed, {
    lowerKinds: NO_KINDS,
    scope,
  });
  assert.equal(sidePane.resolveSidePaneScopeState(reconciled, scope).isSidePaneCollapsed, false);
  assert.equal(
    removeClosedSidePaneTabs({ tabs: [tab], activeTabId: tab.id }, [tab]),
    null,
    "ordinary unsplit panes still close when empty",
  );
});

test("a state without region fields is one region (migration from a single region)", () => {
  const state: State = { tabs: [browser("b"), terminal("t")], activeTabId: "t" };
  const view = regions.resolveSidePaneRegionView(state, state.tabs);
  assert.equal(view.isSplit, false);
  assert.deepEqual(
    view.upperTabs.map((tab) => tab.id),
    ["b", "t"],
  );
  assert.equal(view.upperActiveTabId, "t");
  assert.equal(view.lowerActiveTabId, "");
  assert.equal(regions.reconcileSidePaneRegions(null, state, { lowerKinds: NO_KINDS }), state);
});

test("each region shows its own tab; the remembered tab is used when the active one is elsewhere", () => {
  const state: State = {
    tabs: [browser("b"), terminal("t"), tasksTab()],
    activeTabId: tasksTab().id,
    lowerTabIds: [tasksTab().id],
    upperActiveTabId: "b",
  };
  const view = regions.resolveSidePaneRegionView(state, state.tabs);
  assert.equal(view.isSplit, true);
  assert.equal(view.upperActiveTabId, "b");
  assert.equal(view.lowerActiveTabId, tasksTab().id);
});

test("an empty upper region is never shown: the lower tabs take its place", () => {
  const state: State = {
    tabs: [browser("b", "other-task"), tasksTab()],
    activeTabId: tasksTab().id,
    lowerTabIds: [tasksTab().id],
  };
  const visible = state.tabs.filter((tab) => tab.ownerTaskId === "task-1");
  const view = regions.resolveSidePaneRegionView(state, visible);
  assert.equal(view.isSplit, false);
  assert.deepEqual(
    view.upperTabs.map((tab) => tab.id),
    [tasksTab().id],
  );
});

test("move to bottom and back to top", () => {
  const start: State = { tabs: [browser("b"), tasksTab()], activeTabId: "b" };
  const down = regions.moveSidePaneTabToRegion(start, tasksTab().id, "lower");
  assert.equal(down.moved, true);
  assert.ok(down.moved);
  assert.deepEqual(down.state.lowerTabIds, [tasksTab().id]);
  assert.equal(down.state.activeTabId, tasksTab().id);
  assert.equal(down.kind, "background-tasks");
  const up = regions.moveSidePaneTabToRegion(down.state, tasksTab().id, "upper");
  assert.ok(up.moved);
  assert.equal(up.state.lowerTabIds, undefined);
  assert.equal(regions.resolveSidePaneRegionView(up.state, up.state.tabs).isSplit, false);
});

test("the only visible upper tab cannot move down", () => {
  const start: State = { tabs: [browser("b"), browser("x", "other")], activeTabId: "b" };
  const result = regions.moveSidePaneTabToRegion(start, "b", "lower", {
    visibleTabIds: new Set(["b"]),
  });
  assert.equal(result.moved, false);
  assert.ok(!result.moved && result.reason === "last-upper-tab");
  assert.equal(regions.moveSidePaneTabToRegion(start, "missing", "lower").moved, false);
});

test("move before another tab of the target region reorders it there", () => {
  const start: State = {
    tabs: [browser("b"), terminal("t1"), terminal("t2"), tasksTab()],
    activeTabId: "b",
    lowerTabIds: [tasksTab().id],
  };
  const result = regions.moveSidePaneTabToRegion(start, "t2", "lower", {
    beforeTabId: tasksTab().id,
  });
  assert.ok(result.moved);
  assert.deepEqual(result.state.lowerTabIds, ["t2", tasksTab().id]);
  assert.deepEqual(
    result.state.tabs.map((tab) => tab.id),
    ["b", "t1", "t2", tasksTab().id],
  );
});

test("new tabs open in the lower region when their kind is stored there; existing tabs never move", () => {
  const prev: State = { tabs: [browser("b")], activeTabId: "b" };
  const opened = sidePane.openBackgroundTasksSidePane(prev, {
    workspacePath: "/w",
    rootSessionId: "task-1",
  });
  const next = regions.reconcileSidePaneRegions(prev, opened, {
    lowerKinds: new Set(["background-tasks"]),
  });
  assert.deepEqual(next?.lowerTabIds, [tasksTab().id]);
  assert.equal(next?.lowerActiveTabId, tasksTab().id);
  // Re-activating the browser keeps both placements.
  const again = regions.reconcileSidePaneRegions(
    next,
    { ...next!, activeTabId: "b" },
    {
      lowerKinds: new Set(["browser"]),
    },
  );
  assert.deepEqual(again?.lowerTabIds, [tasksTab().id]);
  assert.equal(again?.upperActiveTabId, "b");
});

test("an updater that drops the region fields keeps the placement", () => {
  const prev: State = {
    tabs: [browser("b"), tasksTab()],
    activeTabId: "b",
    lowerTabIds: [tasksTab().id],
  };
  const fresh: State = { tabs: [...prev.tabs, terminal("t")], activeTabId: "t" };
  const next = regions.reconcileSidePaneRegions(prev, fresh, { lowerKinds: NO_KINDS });
  assert.deepEqual(next?.lowerTabIds, [tasksTab().id]);
  assert.equal(next?.upperActiveTabId, "t");
});

test("closing a region's tab selects its neighbour in the same region", () => {
  const prev: State = {
    tabs: [browser("b"), terminal("l1"), terminal("l2")],
    activeTabId: "l1",
    lowerTabIds: ["l1", "l2"],
    upperActiveTabId: "b",
  };
  const closed = sidePane.closeSidePaneTab(prev, "l1");
  const next = regions.reconcileSidePaneRegions(prev, closed, { lowerKinds: NO_KINDS });
  assert.equal(next?.activeTabId, "l2");
  assert.deepEqual(next?.lowerTabIds, ["l2"]);
  assert.equal(next?.upperActiveTabId, "b");
});

test("closing a region's last tab collapses it and selects the other region's tab", () => {
  const prev: State = {
    tabs: [browser("b"), terminal("t"), tasksTab()],
    activeTabId: tasksTab().id,
    lowerTabIds: [tasksTab().id],
    upperActiveTabId: "b",
  };
  const closed = sidePane.closeSidePaneTab(prev, tasksTab().id);
  const next = regions.reconcileSidePaneRegions(prev, closed, { lowerKinds: NO_KINDS });
  assert.equal(next?.activeTabId, "b");
  assert.equal(next?.lowerTabIds, undefined);
  assert.equal(regions.resolveSidePaneRegionView(next, next!.tabs).isSplit, false);
});

test("when every remaining tab is in the lower region they become the upper region", () => {
  const prev: State = {
    tabs: [browser("b"), tasksTab()],
    activeTabId: "b",
    lowerTabIds: [tasksTab().id],
  };
  const closed = sidePane.closeSidePaneTab(prev, "b");
  const next = regions.reconcileSidePaneRegions(prev, closed, { lowerKinds: NO_KINDS });
  assert.equal(next?.lowerTabIds, undefined);
  assert.equal(next?.activeTabId, tasksTab().id);
});

test("a workspace restore takes the restored placement and places nothing by kind", () => {
  const other: State = { tabs: [browser("x")], activeTabId: "x", lowerTabIds: [] };
  const restored: State = { tabs: [browser("b"), tasksTab()], activeTabId: "b" };
  const next = regions.reconcileSidePaneRegions(other, restored, {
    lowerKinds: new Set(["background-tasks"]),
    restore: true,
  });
  assert.equal(next?.lowerTabIds, undefined);
  const restoredSplit: State = { ...restored, lowerTabIds: [tasksTab().id, "gone"] };
  const pruned = regions.reconcileSidePaneRegions(other, restoredSplit, {
    lowerKinds: NO_KINDS,
    restore: true,
  });
  assert.deepEqual(pruned?.lowerTabIds, [tasksTab().id]);
});

test("normalizing the side pane state keeps the region fields", () => {
  const state: State = {
    tabs: [browser("b"), { id: "tm", type: "treemapping" }, tasksTab()],
    activeTabId: "b",
    lowerTabIds: [tasksTab().id],
  };
  const normalized = sidePane.normalizeWorkspaceSidePaneState(state);
  assert.deepEqual(normalized?.lowerTabIds, [tasksTab().id]);
});

test("the Background tasks tab is scoped to its task and re-applies a focus request", () => {
  const opened = sidePane.openBackgroundTasksSidePane(null, {
    workspacePath: "/w",
    rootSessionId: "task-1",
    focusWorkId: "w1",
  });
  const tab = opened.tabs[0]!;
  assert.equal(tab.type, "background-tasks");
  assert.equal(sidePane.isSidePaneTabVisibleForParent(tab, "task-1"), true);
  assert.equal(sidePane.isSidePaneTabVisibleForParent(tab, "task-2"), false);
  const again = sidePane.openBackgroundTasksSidePane(opened, {
    workspacePath: "/w",
    rootSessionId: "task-1",
    focusWorkId: "w1",
  });
  assert.equal(again.tabs.length, 1);
  const focused = again.tabs[0]!;
  assert.ok(focused.type === "background-tasks" && focused.focusRequest === 2);
});

test("stored layout: default, sanitizing and ratio clamping", () => {
  assert.deepEqual(
    layoutStore.sanitizeSidePaneRegionLayout(null),
    layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
  );
  assert.deepEqual(
    layoutStore.sanitizeSidePaneRegionLayout({ version: 2 }),
    layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
  );
  const sanitized = layoutStore.sanitizeSidePaneRegionLayout({
    version: 1,
    lowerKinds: ["browser", "unknown-kind", 5, "browser", "background-tasks"],
    lowerRatio: 3,
    suggestionOffered: "yes",
  });
  assert.deepEqual(sanitized.lowerKinds, ["browser", "background-tasks"]);
  assert.equal(sanitized.lowerRatio, layoutStore.SIDE_PANE_LOWER_RATIO_MAX);
  assert.equal(sanitized.suggestionOffered, false);
  assert.equal(
    layoutStore.clampSidePaneLowerRatio(Number.NaN),
    layoutStore.SIDE_PANE_LOWER_RATIO_DEFAULT,
  );
  assert.equal(layoutStore.clampSidePaneLowerRatio(0.01), layoutStore.SIDE_PANE_LOWER_RATIO_MIN);
  const corrupt = { getItem: () => "{not json", setItem: () => undefined };
  assert.deepEqual(
    layoutStore.readStoredSidePaneRegionLayout(corrupt),
    layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
  );
  const empty = { getItem: () => null, setItem: () => undefined };
  assert.deepEqual(
    layoutStore.readStoredSidePaneRegionLayout(empty),
    layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
  );
});

test("stored layout: write and read back", () => {
  const map = new Map<string, string>();
  const target = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
  layoutStore.writeStoredSidePaneRegionLayout(
    {
      dock: "right",
      direction: "vertical",
      lowerKinds: ["background-tasks"],
      lowerRatio: 0.35,
      suggestionOffered: true,
    },
    target,
  );
  assert.deepEqual(layoutStore.readStoredSidePaneRegionLayout(target), {
    dock: "right",
    direction: "vertical",
    lowerKinds: ["background-tasks"],
    lowerRatio: 0.35,
    suggestionOffered: true,
  });
  const throwing = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.doesNotThrow(() =>
    layoutStore.writeStoredSidePaneRegionLayout(
      layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
      throwing,
    ),
  );
  assert.deepEqual(layoutStore.applyKindRegion(["browser"], "background-tasks", "lower"), [
    "browser",
    "background-tasks",
  ]);
  assert.deepEqual(layoutStore.applyKindRegion(["browser", "terminal"], "browser", "upper"), [
    "terminal",
  ]);
});

test("a task window restores the stored layout and never writes it", () => {
  const store = layoutStore.useSidePaneRegionLayoutStore;
  assert.deepEqual(store.getState().lowerKinds, ["background-tasks"]);
  assert.equal(store.getState().lowerRatio, 0.4);
  const before = storage.get("orvlet-side-pane-regions:v1");
  store.getState().setKindRegion("browser", "lower");
  store.getState().setLowerRatio(0.6);
  assert.deepEqual(store.getState().lowerKinds, ["background-tasks", "browser"]);
  assert.equal(storage.get("orvlet-side-pane-regions:v1"), before);
});

test("every tab kind is accepted by the stored layout", () => {
  for (const kind of regions.SIDE_PANE_TAB_KINDS)
    assert.equal(regions.isSidePaneTabKind(kind), true);
  assert.equal(regions.isSidePaneTabKind("nope"), false);
});
