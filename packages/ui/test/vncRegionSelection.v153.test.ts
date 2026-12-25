// VNC framebuffer preview: replacing a device list keeps the viewer in the tab's current region.
import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceScreenSidePaneTabId,
  getVisibleSidePaneTabs,
  openDeviceScreenSidePane,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "../src/lib/workspaceSidePane.ts";
import {
  deviceScreenReplacementRegionOverride,
  focusSidePaneRegion,
  getSidePaneTabRegion,
  moveSidePaneTabToRegion,
  openSidePaneSplit,
  reconcileSidePaneRegions,
  resolveSidePaneRegionView,
  type SidePaneRegion,
} from "../src/lib/sidePaneRegions.ts";

const base = { workspacePath: "/work/app", workspaceIdentity: "ws-1", rootSessionId: "task-1" };
const device = { platform: "vnc" as const, id: "127.0.0.1:5900", name: "Guest desktop" };

test("replacing a device list inherits its current region over the saved kind preference", () => {
  const list = openDeviceScreenSidePane(null, base);
  const listTab = list.tabs[0]!;
  const neighbor = { id: "neighbor", type: "browser" as const, ownerTaskId: "task-1", workspaceKey: "ws-1" };
  const previous = {
    tabs: [neighbor, listTab],
    activeTabId: listTab.id,
    upperActiveTabId: listTab.id,
    lowerTabIds: [],
  };
  const request = { ...base, device, replaceTabId: listTab.id };
  const viewerTabId = deviceScreenSidePaneTabId(request);
  const opened = openDeviceScreenSidePane(previous, request);
  const regionOverrides = deviceScreenReplacementRegionOverride(previous, request);
  assert.ok(regionOverrides);
  const result = reconcileSidePaneRegions(previous, opened, {
    lowerKinds: new Set(["device-screen"]),
    regionOverrides,
  });

  assert.ok(result);
  const view = resolveSidePaneRegionView(result, result.tabs);
  assert.equal(result.activeTabId, viewerTabId);
  assert.equal(view.isSplit, false, "the replacement preserves the list tab's current upper placement");
  assert.equal(view.upperActiveTabId, viewerTabId, "the viewer replaces the list in the selected region");
  assert.equal(result.lowerTabIds, undefined, "the kind-level lower preference is not rewritten into this tab state");

  assert.equal(
    deviceScreenReplacementRegionOverride(previous, {
      ...request,
      workspaceIdentity: "another-workspace",
    }),
    undefined,
    "a list from another workspace cannot supply a replacement region",
  );
  assert.equal(
    deviceScreenReplacementRegionOverride(previous, {
      ...request,
      rootSessionId: "another-task",
    }),
    undefined,
    "a list from another task cannot supply a replacement region",
  );
});

test("a lower-region VNC replacement stays selected below while the upper tab stays selected above", () => {
  const list = openDeviceScreenSidePane(null, base);
  const listTab = list.tabs[0]!;
  const neighbor = { id: "neighbor", type: "browser" as const, ownerTaskId: "task-1", workspaceKey: "ws-1" };
  const previous = {
    tabs: [neighbor, listTab],
    activeTabId: listTab.id,
    upperActiveTabId: neighbor.id,
    lowerActiveTabId: listTab.id,
    lowerTabIds: [listTab.id],
  };
  const request = { ...base, device, replaceTabId: listTab.id };
  const viewerTabId = deviceScreenSidePaneTabId(request);
  const opened = openDeviceScreenSidePane(previous, request);
  const regionOverrides = deviceScreenReplacementRegionOverride(previous, request);
  assert.ok(regionOverrides);
  const result = reconcileSidePaneRegions(previous, opened, {
    lowerKinds: new Set(),
    regionOverrides,
  });

  assert.ok(result);
  const view = resolveSidePaneRegionView(result, result.tabs);
  assert.equal(result.activeTabId, viewerTabId);
  assert.equal(view.upperActiveTabId, neighbor.id, "the other region keeps its active tab");
  assert.equal(view.lowerActiveTabId, viewerTabId, "the viewer is selected in the region it replaced");
  assert.deepEqual(result.lowerTabIds, [viewerTabId], "the user's current region placement is retained");
});

// Explicit splits (specs/side-pane-layout.md): up to four groups. The list's group decides, also the
// third and fourth groups, which have no legacy upper/lower field.
const scope = { workspaceKey: "ws-1", ownerTaskId: "task-1" };
const terminal = (id: string): WorkspaceSidePaneTab =>
  ({ id, type: "terminal", title: id, ownerTaskId: "task-1", workspaceKey: "ws-1" }) as WorkspaceSidePaneTab;
function moved(state: WorkspaceSidePaneState, tabId: string, region: SidePaneRegion): WorkspaceSidePaneState {
  const result = moveSidePaneTabToRegion(state, tabId, region, { allowEmptyUpper: true });
  assert.ok(result.moved, `moved ${tabId} to ${region}`);
  // As in useAppPanels, every change is reconciled before the next one.
  return reconcileSidePaneRegions(state, result.state, { scope, lowerKinds: new Set() })!;
}
function fourGroupsWithListIn(region: SidePaneRegion) {
  const listTab = openDeviceScreenSidePane(null, base).tabs[0]!;
  let state: WorkspaceSidePaneState = {
    tabs: [terminal("upper-tab"), terminal("lower-tab"), terminal("third-tab"), terminal("fourth-tab"), listTab],
    activeTabId: "upper-tab",
  };
  state = openSidePaneSplit(state, scope, "horizontal", "upper");
  state = openSidePaneSplit(state, scope, "vertical", "upper");
  state = openSidePaneSplit(state, scope, "vertical", "lower");
  for (const [tabId, destination] of [["lower-tab", "lower"], ["third-tab", "third"], ["fourth-tab", "fourth"]] as const) {
    state = moved(state, tabId, destination);
  }
  state = moved(state, listTab.id, region);
  return { state, listTab };
}

for (const region of ["third", "fourth", "lower", "upper"] as const) {
  test(`in a four-group split the VNC viewer replaces a list in the ${region} group and is selected there`, () => {
    const { state, listTab } = fourGroupsWithListIn(region);
    // The destination of explicit opens points at another group: the list's group still decides.
    const previous = focusSidePaneRegion(state, scope, region === "upper" ? "fourth" : "upper")!;
    const before = resolveSidePaneRegionView(previous, getVisibleSidePaneTabs(previous.tabs, scope), scope);
    assert.equal(getSidePaneTabRegion(previous, listTab.id), region);
    const request = { ...base, device, replaceTabId: listTab.id };
    const viewerTabId = deviceScreenSidePaneTabId(request);
    const regionOverrides = deviceScreenReplacementRegionOverride(previous, request);
    assert.deepEqual(regionOverrides && [...regionOverrides], [[viewerTabId, region]]);
    const result = reconcileSidePaneRegions(previous, openDeviceScreenSidePane(previous, request), {
      scope,
      opened: true,
      lowerKinds: new Set(["device-screen"]),
      ...(regionOverrides ? { regionOverrides } : {}),
    })!;
    const view = resolveSidePaneRegionView(result, getVisibleSidePaneTabs(result.tabs, scope), scope);
    assert.equal(getSidePaneTabRegion(result, viewerTabId), region, "the viewer sits in the list's group");
    assert.ok(!result.tabs.some((tab) => tab.id === listTab.id), "the list tab was replaced");
    for (const group of view.groups) {
      const was = before.groups.find((candidate) => candidate.region === group.region)!;
      assert.equal(
        group.activeTabId,
        group.region === region ? viewerTabId : was.activeTabId,
        `group ${group.region} shows ${group.region === region ? "the new viewer" : "its own selected tab"}`,
      );
    }
  });
}

test("an explicit split of another task supplies no group; the list's own legacy region decides", () => {
  const listTab = openDeviceScreenSidePane(null, base).tabs[0]!;
  let other: WorkspaceSidePaneState = { tabs: [terminal("upper-tab"), listTab], activeTabId: listTab.id };
  other = openSidePaneSplit(other, { workspaceKey: "ws-1", ownerTaskId: "another-task" }, "horizontal");
  const previous = { ...other, lowerTabIds: [listTab.id] };
  const request = { ...base, device, replaceTabId: listTab.id };
  const regionOverrides = deviceScreenReplacementRegionOverride(previous, request);
  assert.deepEqual(regionOverrides && [...regionOverrides], [[deviceScreenSidePaneTabId(request), "lower"]]);
});
