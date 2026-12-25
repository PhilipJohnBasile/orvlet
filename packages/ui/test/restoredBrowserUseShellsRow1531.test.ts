// specs/browser-use.md, "Attention supervision (row 1531)": after a restart the pane lists the
// agent tabs Main recovered for a supervised task as suspended shells of that task. Nothing is
// selected or revealed, a tab the pane already shows is left alone, user tabs are never listed,
// and the shell carries no browser identity until the adopting agent command supplies it.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserTabResidencyEvent,
  applyBrowserUseSidePaneEvent,
  applyRestoredBrowserUseShells,
  openBrowserSidePane,
} from "../src/lib/workspaceSidePane.js";

const PROJECT = "/projects/one";

const shell = (tabId: string, origin: "agent" | "user" = "agent") => ({
  tabId,
  workspaceKey: PROJECT,
  sessionId: "task-1",
  origin,
  title: "Site injected",
  partition: "persist:orvlet-task-test",
});

test("recovered agent tabs are listed as suspended, unselected shells of their task", () => {
  const before = openBrowserSidePane(null, { tabId: "user-browser", ownerTaskId: "task-1", workspaceKey: PROJECT });
  const after = applyRestoredBrowserUseShells(before, [shell("iab-tab:a"), shell("iab-tab:user", "user")])!;
  const restored = after.tabs.filter((tab) => tab.type === "browser-use");
  assert.equal(restored.length, 1, "only the agent tab is listed");
  const [tab] = restored;
  assert.ok(tab && tab.type === "browser-use");
  assert.equal(tab.tabId, "iab-tab:a");
  assert.equal(tab.sessionId, "task-1");
  assert.equal(tab.workspaceKey, PROJECT);
  assert.equal(tab.residency, "suspended", "it mounts only when the user selects it");
  assert.equal(tab.partition, "persist:orvlet-task-test");
  assert.equal(tab.browserId, undefined, "no stale browser identity is carried");
  assert.equal(after.activeTabId, before.activeTabId, "nothing is selected");
});

test("a tab the pane already shows is left as it is", () => {
  const first = applyRestoredBrowserUseShells(null, [shell("iab-tab:a")])!;
  const live = applyBrowserTabResidencyEvent(first, {
    tabId: "iab-tab:a",
    workspaceKey: PROJECT,
    sessionId: "task-1",
    generation: 2,
    residency: "live-visible",
  })!;
  const again = applyRestoredBrowserUseShells(live, [shell("iab-tab:a")])!;
  assert.equal(again, live);
});

test("the adopting agent command's ready event fills in the current browser identity", () => {
  const restored = applyRestoredBrowserUseShells(null, [shell("iab-tab:a")]);
  const { state } = applyBrowserUseSidePaneEvent(
    restored,
    { workspaceKey: PROJECT, sessionId: "task-1", tabId: "iab-tab:a", browserId: "iab:new", browserGeneration: 7 },
    { workspaceKey: PROJECT, ownerTaskId: "task-1" },
    { reveal: false },
  );
  const tab = state.tabs.find((candidate) => candidate.type === "browser-use");
  assert.ok(tab && tab.type === "browser-use");
  assert.equal(tab.browserId, "iab:new");
  assert.equal(tab.browserGeneration, 7);
  assert.equal(tab.residency, "suspended", "the identity update does not mount or select it");
});
