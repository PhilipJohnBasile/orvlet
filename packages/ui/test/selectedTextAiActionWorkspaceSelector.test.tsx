import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { useShallow } from "zustand/react/shallow";
import type { TabStoreState } from "../src/store/tabStore.js";
import { selectSelectedTextAiActionWorkspace } from "../src/root/SelectedTextAiActionIntake.js";

type SelectorState = Pick<
  TabStoreState,
  "activeTabId" | "activeWorkspaceIdentity" | "activeWorkspacePath" | "tabs"
>;

test("selected text workspace selection stays stable and tracks identity changes", async () => {
  const store = createStore<SelectorState>(() => ({
    activeTabId: "workspace-tab",
    activeWorkspaceIdentity: "workspace-identity-one",
    activeWorkspacePath: "/workspace/project",
    tabs: [
      {
        id: "workspace-tab",
        kind: "workspace",
        workspacePath: "/workspace/project",
        remoteSessionId: "remote-session-one",
      } as TabStoreState["tabs"][number],
    ],
  }));
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  let renders = 0;
  let observedIdentity: string | undefined;

  function Probe() {
    const workspace = useStore(store, useShallow(selectSelectedTextAiActionWorkspace));
    renders += 1;
    observedIdentity = workspace?.workspaceIdentity;
    return <span>{workspace?.workspaceIdentity ?? "none"}</span>;
  }

  try {
    await act(async () => root.render(<Probe />));
    assert.equal(renders, 1);
    assert.equal(observedIdentity, "workspace-identity-one");

    await act(async () => store.setState({ ...store.getState() }));
    assert.equal(renders, 1, "an equivalent workspace snapshot does not rerender");

    await act(async () => store.setState({ activeWorkspaceIdentity: "workspace-identity-two" }));
    assert.equal(renders, 2, "a workspace identity change rerenders the consumer");
    assert.equal(observedIdentity, "workspace-identity-two");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
