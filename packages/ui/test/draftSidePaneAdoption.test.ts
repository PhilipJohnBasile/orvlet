// specs/browser-use.md, "Side pane tabs opened before the task exists": the first foreground message
// moves the draft's owner-scoped tabs to the new task; nothing else moves.
import assert from "node:assert/strict";
import test from "node:test";
import {
  adoptDraftSidePaneTabs,
  getVisibleSidePaneTabs,
  openBrowserSidePane,
  type WorkspaceSidePaneState,
} from "../src/lib/workspaceSidePane.js";

const PROJECT = "/projects/one";
const OTHER = "/projects/two";

function draftBrowser(): WorkspaceSidePaneState {
  let state = openBrowserSidePane(null, { tabId: "draft-browser", ownerTaskId: null, workspaceKey: PROJECT });
  state = openBrowserSidePane(state, { tabId: "task-browser", ownerTaskId: "task-old", workspaceKey: PROJECT });
  state = openBrowserSidePane(state, { tabId: "other-draft", ownerTaskId: null, workspaceKey: OTHER });
  return state;
}

test("the draft's Browser tab follows the task it became", () => {
  const before = draftBrowser();
  const draftScope = { workspaceKey: PROJECT, ownerTaskId: null };
  const taskScope = { workspaceKey: PROJECT, ownerTaskId: "task-new" };
  assert.deepEqual(getVisibleSidePaneTabs(before.tabs, draftScope).map((tab) => tab.id), ["draft-browser"]);
  assert.deepEqual(getVisibleSidePaneTabs(before.tabs, taskScope), []);
  const after = adoptDraftSidePaneTabs(before, { workspaceKey: PROJECT, sessionId: "task-new" })!;
  assert.deepEqual(getVisibleSidePaneTabs(after.tabs, taskScope).map((tab) => tab.id), ["draft-browser"]);
  assert.deepEqual(getVisibleSidePaneTabs(after.tabs, draftScope), []);
  // Another task's tab and another workspace's draft tab are unchanged.
  assert.equal(after.tabs.find((tab) => tab.id === "task-browser")?.ownerTaskId, "task-old");
  assert.equal(after.tabs.find((tab) => tab.id === "other-draft")?.ownerTaskId, null);
});

test("nothing to adopt returns the same state", () => {
  const state = openBrowserSidePane(null, { tabId: "owned", ownerTaskId: "task-a", workspaceKey: PROJECT });
  assert.equal(adoptDraftSidePaneTabs(state, { workspaceKey: PROJECT, sessionId: "task-b" }), state);
  assert.equal(adoptDraftSidePaneTabs(null, { workspaceKey: PROJECT, sessionId: "task-b" }), null);
});
