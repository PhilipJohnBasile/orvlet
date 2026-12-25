// Row 1435: hidden retained terminal panels must not acknowledge a done pane.
import "./domGlobals.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import test from "node:test";
import type { IHerdPaneService, IServiceAccessor, OrvletPaneView } from "@orvlet/services";
import { useOrvletPanes } from "../src/herd/useOrvletPanes.js";
import { useTerminalAgentStatus } from "../src/terminal/useTerminalAgentStatus.js";
import {
  terminalInstanceRegistry,
  type TerminalInstanceEntry,
} from "../src/terminal/terminalInstanceRegistry.js";
import { testDom } from "./domGlobals.js";

test("a hidden retained panel neither watches nor acknowledges while Agent Manager keeps watching", async () => {
  const pane: OrvletPaneView = {
    terminalId: "pane-row1435",
    workspaceKey: "/workspace/row1435",
    cwd: "/workspace/row1435",
    agent: "claude",
    status: "done",
    title: "Claude Code",
  };
  const listeners = new Set<(panes: OrvletPaneView[]) => void>();
  const acknowledgements: string[] = [];
  let watchers = 0;
  const paneService = {
    onDidChangeOrvletPanes(listener: (panes: OrvletPaneView[]) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    async watchOrvletPanes() {
      watchers += 1;
      return [pane];
    },
    async unwatchOrvletPanes() {
      watchers -= 1;
    },
    async acknowledgeOrvletPane({ terminalId }: { terminalId: string }) {
      acknowledgements.push(terminalId);
    },
  } as unknown as IHerdPaneService;
  const services = { herdPaneService: paneService } as unknown as IServiceAccessor;
  const unregister = terminalInstanceRegistry.register({
    sessionId: "session-row1435",
    terminalId: pane.terminalId,
    services,
  } as unknown as TerminalInstanceEntry);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  function App({ visible }: { visible: boolean }) {
    useTerminalAgentStatus(services, "session-row1435", visible);
    // This is the independent Agent Manager consumer; hiding Terminal must not unwatch it.
    useOrvletPanes(paneService);
    return null;
  }
  const render = async (visible: boolean) => {
    await act(async () => {
      root.render(createElement(App, { visible }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  try {
    await render(false);
    assert.equal(watchers, 1, "only Agent Manager watches while Terminal is hidden");
    assert.equal(listeners.size, 1, "the hidden terminal hook has no pane event listener");
    assert.deepEqual(acknowledgements, [], "hidden done status is not acknowledged");

    await render(true);
    assert.equal(watchers, 2, "the visible terminal adds its own watcher");
    assert.deepEqual(acknowledgements, [pane.terminalId], "visible active tab acknowledges done");

    await render(false);
    assert.equal(watchers, 1, "hiding Terminal releases only its watcher");
    assert.equal(listeners.size, 1, "Agent Manager remains subscribed while Terminal is hidden");
    assert.deepEqual(acknowledgements, [pane.terminalId], "hiding does not acknowledge again");
  } finally {
    await act(async () => root.unmount());
    unregister();
    assert.equal(watchers, 0, "all independent watchers clean up on unmount");
    assert.equal(listeners.size, 0);
  }
});

// Row 2490: per-session layers (TerminalWorkbenchLayer) are mounted for retained inactive tabs
// too; with acknowledge:false they must never ack a done pane to idle, even for their own
// session, so the cockpit keeps showing Finished until the tab is actually viewed.
test("a non-acknowledging consumer never acks its own done pane", async () => {
  const pane: OrvletPaneView = {
    terminalId: "pane-row2490",
    workspaceKey: "/workspace/row2490",
    cwd: "/workspace/row2490",
    agent: "reviewer",
    status: "done",
    title: null,
  };
  const acknowledgements: string[] = [];
  const paneService = {
    onDidChangeOrvletPanes() {
      return { dispose: () => undefined };
    },
    async watchOrvletPanes() {
      return [pane];
    },
    async unwatchOrvletPanes() {
      return undefined;
    },
    async acknowledgeOrvletPane({ terminalId }: { terminalId: string }) {
      acknowledgements.push(terminalId);
    },
  } as unknown as IHerdPaneService;
  const services = { herdPaneService: paneService } as unknown as IServiceAccessor;
  const unregister = terminalInstanceRegistry.register({
    sessionId: "session-row2490",
    terminalId: pane.terminalId,
    services,
  } as unknown as TerminalInstanceEntry);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  function App() {
    useTerminalAgentStatus(services, "session-row2490", true, { acknowledge: false });
    return null;
  }
  try {
    await act(async () => {
      root.render(createElement(App));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(acknowledgements, [], "the retained layer leaves the done pane finished");
  } finally {
    await act(async () => root.unmount());
    unregister();
  }
});
