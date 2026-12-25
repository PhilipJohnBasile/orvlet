import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { addOpenTaskForApprovalListener, requestOpenTaskForApproval } from "../src/lib/waitingApprovals.js";
import { useOpenTaskFromSettingsRoute } from "../src/root/useOpenTaskFromSettingsRoute.js";
import {
  createTabStore,
  findWorkspaceTabForOpenRequest,
  isSettingsTab,
  type TabStore,
  type WorkspaceTabState,
} from "../src/store/tabStore.js";

// specs/dots.md (Activity Open): the real tab store and the real route used by RootWorkspaceContent.
const PROJECT_A = "/projects/first";
const PROJECT_B = "/projects/second";
const REMOTE_IDENTITY = "ssh://build-host/projects/second";

function storeWithSettingsOpen() {
  const store = createTabStore(null);
  const a = store.getState().addTab(PROJECT_A);
  const b = store.getState().addTab(PROJECT_B);
  // A remote workspace whose path equals the local project B's path. It is added last, so it is
  // listed before the local tab: a path-only route would pick it.
  const remote = store.getState().addTab(PROJECT_B, {
    workspaceIdentity: REMOTE_IDENTITY,
    remoteSessionId: "remote-1",
  });
  store.getState().activateTab(a);
  store.getState().openSettingsTab();
  const workspaceTabs = store.getState().tabs.filter((tab) => tab.kind === "workspace");
  assert.ok(
    workspaceTabs.findIndex((tab) => tab.id === remote) <
      workspaceTabs.findIndex((tab) => tab.id === b),
    "the remote tab with the same path is listed before the local one",
  );
  return { store, a, b, remote };
}

function activeTab(store: TabStore) {
  const state = store.getState();
  return state.tabs.find((tab) => tab.id === state.activeTabId);
}

async function withRoute(
  store: TabStore,
  isSettingsActive: () => boolean,
  run: (backCalls: () => number) => Promise<void>,
) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let back = 0;
  function Harness() {
    useOpenTaskFromSettingsRoute({
      isSettingsActive: isSettingsActive(),
      tabStore: store,
      backToPreviousWorkspace: () => {
        back += 1;
      },
    });
    return null;
  }
  try {
    await act(async () => root.render(React.createElement(Harness)));
    await run(() => back);
  } finally {
    await act(async () => root.unmount());
  }
}

test("Open from Settings shows the task's own project, not the previous one", async () => {
  const { store, a, b } = storeWithSettingsOpen();
  assert.ok(isSettingsTab(activeTab(store)!), "Settings is the active tab");
  await withRoute(
    store,
    () => true,
    async (backCalls) => {
      requestOpenTaskForApproval({ taskId: "dot-task", workspacePath: PROJECT_B });
      // The old route went back to the previously active project A and undid the selection.
      assert.notEqual(store.getState().activeTabId, a);
      assert.equal(store.getState().activeTabId, b);
      assert.equal(store.getState().activeWorkspacePath, PROJECT_B);
      assert.equal(store.getState().activeWorkspaceIdentity, null);
      assert.equal(backCalls(), 0);
    },
  );
});

test("a local request never selects a remote tab with the same path; a remote one selects only its own", () => {
  const { store, b, remote } = storeWithSettingsOpen();
  const state = store.getState();
  assert.equal(findWorkspaceTabForOpenRequest(state, { workspacePath: PROJECT_B })?.id, b);
  assert.equal(
    findWorkspaceTabForOpenRequest(state, {
      workspacePath: PROJECT_B,
      workspaceIdentity: REMOTE_IDENTITY,
      remoteSessionId: "remote-1",
    })?.id,
    remote,
  );
  assert.equal(
    findWorkspaceTabForOpenRequest(state, {
      workspacePath: PROJECT_B,
      workspaceIdentity: REMOTE_IDENTITY,
      remoteSessionId: "another-connection",
    }),
    undefined,
  );
  const onlyRemote = createTabStore(null);
  onlyRemote.getState().addTab(PROJECT_B, {
    workspaceIdentity: REMOTE_IDENTITY,
    remoteSessionId: "remote-1",
  });
  assert.equal(
    findWorkspaceTabForOpenRequest(onlyRemote.getState(), { workspacePath: PROJECT_B }),
    undefined,
    "a path match alone is not a remote workspace identity",
  );
  const found = findWorkspaceTabForOpenRequest(state, { workspacePath: PROJECT_B });
  assert.equal((found as WorkspaceTabState).remoteSessionId, undefined);
});

test("activateTabByPath without an identity activates the local tab, never a same-path remote tab", () => {
  const { store, b, remote } = storeWithSettingsOpen();
  store.getState().activateTab(remote);
  assert.equal(store.getState().activateTabByPath(PROJECT_B), true);
  assert.equal(store.getState().activeTabId, b, "the local same-path task stays reachable from the remote workspace");
  assert.equal(store.getState().activeWorkspaceIdentity, null);
  assert.equal(
    store.getState().activateTabByPath(PROJECT_B, {
      workspaceIdentity: REMOTE_IDENTITY,
      remoteSessionId: "remote-1",
    }),
    true,
  );
  assert.equal(store.getState().activeTabId, remote);
  store.getState().activateTab(b);
  assert.equal(
    store.getState().activateTabByPath(PROJECT_B, { workspaceIdentity: REMOTE_IDENTITY }),
    true,
    "an explicit remote identity still activates its disconnected/restored tab",
  );
  assert.equal(store.getState().activeTabId, remote);
  store.getState().activateTab(b);
  assert.equal(
    store.getState().activateTabByPath(PROJECT_B, { remoteSessionId: "remote-1" }),
    true,
    "an explicit remote session remains a remote selector",
  );
  assert.equal(store.getState().activeTabId, remote);
  const onlyRemote = createTabStore(null);
  const remoteOnly = onlyRemote.getState().addTab(PROJECT_B, {
    workspaceIdentity: REMOTE_IDENTITY,
    remoteSessionId: "remote-1",
  });
  assert.equal(onlyRemote.getState().activateTabByPath(PROJECT_B), false);
  assert.equal(onlyRemote.getState().activeTabId, remoteOnly, "a failed local activation changes nothing");
});

test("without a matching tab Settings closes to the previous workspace; outside Settings nothing moves", async () => {
  const { store, a } = storeWithSettingsOpen();
  let settingsActive = true;
  await withRoute(
    store,
    () => settingsActive,
    async (backCalls) => {
      requestOpenTaskForApproval({ taskId: "gone", workspacePath: "/projects/closed" });
      assert.equal(backCalls(), 1);
      settingsActive = false;
      store.getState().activateTab(a);
      await act(async () => undefined);
    },
  );
  // A research run's Open (openWorkspaceIfMissing) opens a tab for the dot's research folder and
  // asks the shell again so it selects the task there; a remote request never opens a local tab.
  const research = storeWithSettingsOpen().store;
  const RESEARCH = "/home/.orvlet/dot/research";
  const seen: string[] = [];
  const stop = addOpenTaskForApprovalListener((request) => {
    seen.push(`${request.taskId}:${request.openWorkspaceIfMissing === true}`);
  });
  try {
    await withRoute(
      research,
      () => isSettingsTab(activeTab(research)!),
      async (backCalls) => {
        requestOpenTaskForApproval({ taskId: "research-run", workspacePath: RESEARCH, openWorkspaceIfMissing: true });
        assert.equal(research.getState().activeWorkspacePath, RESEARCH);
        assert.equal(backCalls(), 0);
        await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
        assert.deepEqual(seen, ["research-run:true", "research-run:false"]);
      },
    );
  } finally {
    stop();
  }
  const remoteOnly = storeWithSettingsOpen().store;
  await withRoute(remoteOnly, () => true, async (backCalls) => {
    requestOpenTaskForApproval({ taskId: "x", workspacePath: RESEARCH, remoteSessionId: "r", openWorkspaceIfMissing: true });
    assert.equal(backCalls(), 1);
  });
  // A fresh route with Settings closed leaves the active tab alone.
  await withRoute(
    store,
    () => false,
    async (backCalls) => {
      requestOpenTaskForApproval({ taskId: "dot-task", workspacePath: PROJECT_B });
      assert.equal(store.getState().activeTabId, a);
      assert.equal(backCalls(), 0);
    },
  );
});
