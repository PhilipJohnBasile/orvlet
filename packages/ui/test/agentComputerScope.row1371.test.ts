import assert from "node:assert/strict";
import test from "node:test";
import {
  findAgentComputerBrowserTab,
  matchesAgentComputerPreview,
  type AgentComputerScope,
} from "../src/computer-use/agentComputerScope.row1371.js";
import type { BrowserUseSidePaneTab, WorkspaceSidePaneTab } from "../src/lib/workspaceSidePane.js";

const localScope: AgentComputerScope = {
  sessionId: "task-a",
  workspaceKey: "/work/project-a",
};

test("computer preview requires the selected task and workspace to match", () => {
  assert.equal(
    matchesAgentComputerPreview(
      { sessionId: "task-a", workspaceKey: "/work/project-a" },
      localScope,
    ),
    true,
  );
  assert.equal(
    matchesAgentComputerPreview(
      { sessionId: "task-b", workspaceKey: "/work/project-a" },
      localScope,
    ),
    false,
    "a sibling task in the same workspace must not inherit the preview",
  );
  assert.equal(
    matchesAgentComputerPreview(
      { sessionId: "task-a", workspaceKey: "/work/project-b" },
      localScope,
    ),
    false,
    "a matching task id in another workspace must not inherit the preview",
  );
  assert.equal(
    matchesAgentComputerPreview(
      { sessionId: "task-a", workspaceKey: "/work/project-a" },
      { ...localScope, remoteSessionId: "ssh:remote-a" },
    ),
    false,
    "a remote session must never display a local computer preview",
  );
});

test("the computer panel links only the browser tab for the same task and workspace", () => {
  const target: BrowserUseSidePaneTab = {
    id: "browser-use:task-a-tab",
    type: "browser-use",
    ownerTaskId: "task-a",
    workspaceKey: "/work/project-a",
    sessionId: "task-a",
    tabId: "tab-a",
    partition: "persist:orvlet-browser-task-task-a",
    title: "Task A browser",
  };
  const siblingTask = { ...target, id: "browser-use:task-b", sessionId: "task-b", tabId: "tab-b" };
  const siblingWorkspace = { ...target, id: "browser-use:other-workspace", workspaceKey: "/work/project-b", tabId: "tab-c" };
  const remoteSibling = { ...target, id: "browser-use:remote", remoteSessionId: "ssh:remote-a", tabId: "tab-d" };
  const tabs: WorkspaceSidePaneTab[] = [siblingTask, siblingWorkspace, remoteSibling, target];

  assert.equal(findAgentComputerBrowserTab(tabs, localScope)?.tabId, "tab-a");
  assert.equal(
    findAgentComputerBrowserTab(tabs, { ...localScope, remoteSessionId: "ssh:remote-a" })?.tabId,
    "tab-d",
  );
  assert.equal(
    findAgentComputerBrowserTab(tabs, { ...localScope, sessionId: null }),
    null,
    "a draft without a session identity must not pick a browser tab by workspace alone",
  );
  assert.equal(
    findAgentComputerBrowserTab(tabs, { ...localScope, workspaceKey: "/work/unknown" }),
    null,
  );
});
