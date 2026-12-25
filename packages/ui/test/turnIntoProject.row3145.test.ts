import assert from "node:assert/strict";
import test from "node:test";
import { createTabStore, isWorkspaceTab } from "../src/store/tabStore.ts";

test("promoting a No project tab makes it a project tab in place", () => {
  const store = createTabStore(null);
  const path = "/data/.orvlet/workspace/default";
  store.getState().addTab(path, { workspacePurpose: "conversation" });
  store.getState().addTab("/work/other", { workspacePurpose: "project" });
  assert.equal(store.getState().promoteConversationWorkspace("/work/other"), false);
  assert.equal(store.getState().promoteConversationWorkspace(path), true);
  const tab = store.getState().tabs.find((t) => isWorkspaceTab(t) && t.workspacePath === path);
  assert.ok(tab && isWorkspaceTab(tab));
  assert.equal(tab.workspacePurpose, "project");
  assert.equal(store.getState().tabs.length, 2);
  assert.equal(store.getState().promoteConversationWorkspace(path), false);
});
