import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserUseSidePaneEvent,
  applyBrowserUseSidePaneVisibilityEvent,
  selectBrowserUseSidePaneOnOpen,
  type WorkspaceSidePaneState,
} from "../src/lib/workspaceSidePane.js";

import { reconcileSidePaneRegions, resolveSidePaneRegionView } from "../src/lib/sidePaneRegions.js";

const scope = { workspaceKey: "remote:project", remoteSessionId: "remote-1", ownerTaskId: "task-1" };
const ready = { workspaceKey: scope.workspaceKey, remoteSessionId: scope.remoteSessionId,
  sessionId: scope.ownerTaskId, tabId: "tab-1", browserId: "iab:agent", browserGeneration: 4,
  partition: "persist:orvlet-browser-task-task-1", intent: "human-reveal" as const };
const background = { reveal: false };
function selectedPane(type: "treemapping" | "git"): WorkspaceSidePaneState {
  return { tabs: [type === "treemapping"
    ? { id: "treemapping", type, ownerTaskId: scope.ownerTaskId, workspaceKey: scope.workspaceKey }
    : { id: "git", type, ownerTaskId: scope.ownerTaskId, workspaceKey: scope.workspaceKey }], activeTabId: type };
}

test("agent acquisition mounts its shell while Files or Changes stays selected", () => {
  for (const type of ["treemapping", "git"] as const) {
    const current = selectedPane(type);
    const result = applyBrowserUseSidePaneEvent(current, ready, scope, background);
    assert.equal(result.shouldReveal, false);
    assert.equal(result.state.activeTabId, type);
    assert.strictEqual(result.state.tabs[0], current.tabs[0]);
    assert.equal(result.state.tabs.length, 2);
    const tab = result.state.tabs[1];
    assert.equal(tab?.type, "browser-use");
    if (tab?.type === "browser-use") {
      assert.equal(tab.browserGeneration, 4);
      assert.equal(tab.partition, ready.partition);
    }
    assert.deepEqual(applyBrowserUseSidePaneEvent(result.state, ready, scope, background).state, result.state);
  }
});

test("acquisition into a closed pane leaves it unselected", () => {
  const result = applyBrowserUseSidePaneEvent(null, ready, scope, background);
  assert.equal(result.state.activeTabId, "");
  assert.equal(result.shouldReveal, false);
  assert.equal(result.state.tabs.length, 1);
});

test("explicitly opening an unselected pane selects its latest matching agent tab", () => {
  const first = applyBrowserUseSidePaneEvent(null, ready, scope, background).state;
  const current = applyBrowserUseSidePaneEvent(first, { ...ready, tabId: "tab-2" }, scope, background).state;
  assert.equal(current.activeTabId, "", "background acquisition remains unselected");
  const selected = selectBrowserUseSidePaneOnOpen(current, scope);
  assert.equal(selected?.activeTabId, "browser-use:tab-2");
  assert.strictEqual(selected?.tabs, current.tabs, "selection does not recreate tabs or guests");
  const reconciled = reconcileSidePaneRegions(current, selected, { scope });
  assert.equal(resolveSidePaneRegionView(reconciled, reconciled!.tabs, scope).upperActiveTabId, "browser-use:tab-2");
  assert.strictEqual(selectBrowserUseSidePaneOnOpen(selected, scope), selected);
});

test("explicit pane open preserves selected content and never selects another browser scope", () => {
  for (const type of ["git", "treemapping"] as const) {
    const current = applyBrowserUseSidePaneEvent(selectedPane(type), ready, scope, background).state;
    assert.strictEqual(selectBrowserUseSidePaneOnOpen(current, scope), current);
    const remembered = { ...current, activeTabId: "", upperActiveTabId: type };
    assert.strictEqual(selectBrowserUseSidePaneOnOpen(remembered, scope), remembered);
  }
  const current = applyBrowserUseSidePaneEvent(null, ready, scope, background).state;
  for (const otherScope of [
    { ...scope, workspaceKey: "/same/filesystem/path" },
    { ...scope, remoteSessionId: "remote-2" },
    { ...scope, ownerTaskId: "task-2" },
  ]) assert.strictEqual(selectBrowserUseSidePaneOnOpen(current, otherScope), current);
  assert.equal(selectBrowserUseSidePaneOnOpen(null, scope), null);
});

test("claiming an existing user tab preserves selection without a second guest", () => {
  const current = selectedPane("git");
  current.tabs.push({ id: ready.tabId, type: "browser", ownerTaskId: scope.ownerTaskId,
    workspaceKey: scope.workspaceKey, remoteSessionId: scope.remoteSessionId,
    initialUrl: "http://127.0.0.1/check" });
  const result = applyBrowserUseSidePaneEvent(current, ready, scope, background);
  assert.equal(result.shouldReveal, false);
  assert.equal(result.state.activeTabId, "git");
  assert.equal(result.state.tabs.length, 2);
  const userShell = result.state.tabs.find(tab => tab.id === ready.tabId);
  assert.equal(userShell?.type, "browser");
  const revealed = applyBrowserUseSidePaneVisibilityEvent(result.state, ready, scope);
  assert.equal(revealed.shouldReveal, true);
  assert.equal(revealed.state?.activeTabId, ready.tabId);
  assert.equal(revealed.matchedTabId, ready.tabId);
  const newer = applyBrowserUseSidePaneEvent(result.state, { ...ready, browserGeneration: 5 }, scope, background);
  assert.equal(newer.state.activeTabId, "git");
  assert.equal(applyBrowserUseSidePaneVisibilityEvent(newer.state, ready, scope).didMatch, false);
  assert.strictEqual(applyBrowserUseSidePaneEvent(newer.state, ready, scope, background).state, newer.state);
});

test("late ready cannot downgrade generation or replace an owner", () => {
  const current = applyBrowserUseSidePaneEvent(selectedPane("treemapping"), ready, scope, background).state;
  for (const event of [
    { ...ready, browserGeneration: 3 }, { ...ready, browserGeneration: undefined },
    { ...ready, workspaceKey: "/same/filesystem/path" }, { ...ready, remoteSessionId: "remote-2" },
    { ...ready, sessionId: "task-2" }, { ...ready, browserId: "iab:other" },
  ]) {
    const result = applyBrowserUseSidePaneEvent(current, event, scope, background);
    assert.strictEqual(result.state, current);
    assert.equal(result.shouldReveal, false);
  }
});

test("new generation accepts ready without revealing; old reveal is refused", () => {
  const original = applyBrowserUseSidePaneEvent(selectedPane("git"), ready, scope, background).state;
  const nextReady = { ...ready, browserGeneration: 5 };
  const next = applyBrowserUseSidePaneEvent(original, nextReady, scope, background);
  assert.equal(next.state.activeTabId, "git");
  assert.equal(next.shouldReveal, false);
  const stale = applyBrowserUseSidePaneVisibilityEvent(next.state, ready, scope);
  assert.strictEqual(stale.state, next.state);
  assert.equal(stale.didMatch, false);
  const revealed = applyBrowserUseSidePaneVisibilityEvent(next.state, nextReady, scope);
  assert.equal(revealed.didMatch, true);
  assert.equal(revealed.shouldReveal, true);
  assert.equal(revealed.state?.activeTabId, "browser-use:tab-1");
});

test("visibility checks remote/task/browser scope and does not resurrect closed tabs", () => {
  const current = applyBrowserUseSidePaneEvent(selectedPane("treemapping"), ready, scope, background).state;
  for (const event of [
    { ...ready, workspaceKey: "/same/filesystem/path" }, { ...ready, remoteSessionId: "remote-2" },
    { ...ready, sessionId: "task-2" }, { ...ready, browserId: "iab:other" }, { ...ready, browserGeneration: 3 },
  ]) {
    const result = applyBrowserUseSidePaneVisibilityEvent(current, event, scope);
    assert.strictEqual(result.state, current);
    assert.equal(result.didMatch, false);
    assert.equal(result.shouldReveal, false);
  }
  const inactiveOwner = applyBrowserUseSidePaneVisibilityEvent(current, ready, { ...scope, ownerTaskId: "task-2" });
  assert.equal(inactiveOwner.didMatch, true);
  assert.equal(inactiveOwner.shouldReveal, false);
  assert.strictEqual(inactiveOwner.state, current);
  const closed = selectedPane("treemapping");
  const result = applyBrowserUseSidePaneVisibilityEvent(closed, ready, scope);
  assert.strictEqual(result.state, closed);
  assert.equal(result.didMatch, false);
});


test("production region fallback does not select background acquisition in an empty pane", () => {
  const admitted = applyBrowserUseSidePaneEvent(null, ready, scope, background).state;
  const state = reconcileSidePaneRegions(null, admitted, { lowerKinds: new Set() });
  const view = resolveSidePaneRegionView(state, state!.tabs);
  assert.equal(view.upperActiveTabId, "");
  assert.equal(view.lowerActiveTabId, "");
  const explicit = applyBrowserUseSidePaneVisibilityEvent(state, ready, scope);
  const selected = resolveSidePaneRegionView(explicit.state, explicit.state!.tabs);
  assert.equal(selected.upperActiveTabId, "browser-use:tab-1");
});

test("production lower-region fallback preserves Files and Changes during acquisition", () => {
  for (const kind of ["treemapping", "git"] as const) {
    const original = selectedPane(kind);
    const admitted = applyBrowserUseSidePaneEvent(original, ready, scope, background).state;
    const state = reconcileSidePaneRegions(original, admitted, { lowerKinds: new Set(["browser-use"]) });
    const view = resolveSidePaneRegionView(state, state!.tabs);
    assert.equal(view.upperActiveTabId, kind);
    assert.equal(view.lowerActiveTabId, "");
    const explicit = applyBrowserUseSidePaneVisibilityEvent(state, ready, scope);
    const revealed = reconcileSidePaneRegions(state, explicit.state, { lowerKinds: new Set(["browser-use"]) });
    const selected = resolveSidePaneRegionView(revealed, revealed!.tabs);
    assert.equal(selected.lowerActiveTabId, "browser-use:tab-1");
    assert.equal(selected.upperActiveTabId, kind);
  }
});


test("agent or legacy visibility cannot reveal an acquired tab", () => {
  const state = applyBrowserUseSidePaneEvent(selectedPane("git"), ready, scope, background).state;
  for (const intent of ["agent", undefined] as const) {
    const result = applyBrowserUseSidePaneVisibilityEvent(state, { ...ready, intent }, scope);
    assert.strictEqual(result.state, state);
    assert.equal(result.shouldReveal, false);
    assert.equal(result.didMatch, false);
  }
});
