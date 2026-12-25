import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IHerdPaneService, IServiceAccessor, OrvletPaneView } from "@orvlet/services";
import { AgentManagerTerminalAgents } from "../src/agent-manager/AgentManagerTerminalAgents.js";
import { useOrvletPaneWatch } from "../src/herd/useOrvletPanes.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import type { TabStore, WorkspaceTabState } from "../src/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

(globalThis as unknown as { React: typeof React }).React = React;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function pane(title: string): OrvletPaneView {
  return {
    terminalId: "same-id",
    workspaceKey: "/same/path",
    cwd: "/same/path",
    title,
    agent: "Codex",
    status: "working",
  };
}
function backend(initial: OrvletPaneView[]) {
  const requests: string[] = [];
  const callbacks: Array<(panes: OrvletPaneView[]) => void> = [];
  const listeners = new Set<(panes: OrvletPaneView[]) => void>();
  let snapshot = () => Promise.resolve(initial);
  const service: IHerdPaneService = {
    onDidChangeOrvletPanes: (listener) => {
      callbacks.push(listener);
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
          requests.push("dispose");
        },
      };
    },
    watchOrvletPanes: () => {
      requests.push("watch");
      return snapshot();
    },
    unwatchOrvletPanes: async () => {
      requests.push("unwatch");
    },
    readOrvletPane: async ({ terminalId }) => {
      requests.push(`read:${terminalId}`);
      return "Endpoint output";
    },
    acknowledgeOrvletPane: async ({ terminalId }) => {
      requests.push(`ack:${terminalId}`);
    },
    sendOrvletPaneText: async ({ terminalId, text }) => {
      requests.push(`send:${terminalId}:${text}`);
    },
  };
  return {
    service,
    requests,
    callbacks,
    setSnapshot: (next: typeof snapshot) => {
      snapshot = next;
    },
    emit: (next: OrvletPaneView[]) => {
      for (const fn of listeners) fn(next);
    },
  };
}
const accessor = (service: IHerdPaneService) => ({ herdPaneService: service }) as IServiceAccessor;
const flush = async (action: () => unknown) => {
  await act(async () => {
    action();
    await Promise.resolve();
  });
};
function remoteTab(id: string, sessionId: string): WorkspaceTabState {
  return {
    id,
    kind: "workspace",
    label: "Same project",
    workspacePath: "/same/path",
    workspaceIdentity: `${sessionId}:/same/path`,
    remoteSessionId: sessionId,
    remoteTarget: { kind: "ssh", host: "same-host", port: 22, username: "test" },
  };
}
function reset() {
  useRemoteWorkspaceSessionStore.setState({
    baseServices: null,
    sessionsById: {},
    sessionIdByWorkspacePath: {},
    sessionIdByWorkspaceIdentity: {},
  });
}
function button(section: Element, label: string): HTMLButtonElement {
  const result = [...section.querySelectorAll("button")].find((el) => el.textContent === label);
  assert.ok(result, label);
  return result;
}

test("two remote endpoints keep equal IDs separate, route Read, and reconnect independently", async () => {
  reset();
  const local = backend([pane("Local")]);
  const first = backend([pane("First")]);
  const second = backend([pane("Second")]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let tabs!: TabStore;
  function Capture() {
    tabs = useTabStoreApi();
    return null;
  }
  try {
    await flush(() =>
      root.render(
        <ServiceProvider services={accessor(local.service)}>
          <TabStoreProvider>
            <Capture />
            <AgentManagerTerminalAgents />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    await flush(() => {
      useRemoteWorkspaceSessionStore
        .getState()
        .registerSession({ sessionId: "first", services: accessor(first.service) });
      useRemoteWorkspaceSessionStore
        .getState()
        .registerSession({ sessionId: "second", services: accessor(second.service) });
      tabs.setState({
        tabs: [remoteTab("a", "first"), remoteTab("duplicate", "first"), remoteTab("b", "second")],
      });
    });
    const section = (id: string) => {
      const element =
        container.querySelector(`[data-endpoint-key="remote:${id}"]`) ??
        container.querySelector(`[data-endpoint-key="disconnected:${id}:/same/path"]`);
      assert.ok(element);
      return element;
    };
    assert.equal(
      container.querySelectorAll('[data-testid="agent-manager-terminal-endpoint"]').length,
      3,
    );
    assert.equal(first.requests.filter((s) => s === "watch").length, 1);
    assert.match(section("first").textContent!, /First/);
    assert.match(section("second").textContent!, /Second/);
    await flush(() => button(section("second"), "Read").click());
    assert.ok(second.requests.includes("read:same-id"));
    assert.ok(second.requests.includes("ack:same-id"));
    assert.equal(first.requests.includes("read:same-id"), false);
    assert.equal(local.requests.includes("read:same-id"), false);
    const input = section("first").querySelector("input")!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Approved text",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(() => button(section("first"), "Send text").click());
    assert.equal(useConfirmDialogStore.getState().pendingRequest?.description, "Approved text");
    assert.equal(
      first.requests.some((item) => item.startsWith("send:")),
      false,
    );
    // Production close clears the tab route before unregistering the endpoint accessor.
    await flush(() => {
      tabs.setState((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.kind === "workspace" && tab.remoteSessionId === "first"
            ? { ...tab, remoteSessionId: undefined }
            : tab,
        ),
      }));
      useRemoteWorkspaceSessionStore.getState().unregisterSession("first");
    });
    await flush(() => useConfirmDialogStore.getState().settleConfirmation(true));
    assert.equal(
      first.requests.some((item) => item.startsWith("send:")),
      false,
    );

    assert.match(section("first").textContent!, /Disconnected/);
    assert.doesNotMatch(section("first").textContent!, /First/);
    assert.equal(first.requests.filter((s) => s === "unwatch").length, 1);
    assert.equal(second.requests.includes("unwatch"), false);
    const replacement = backend([pane("Replacement")]);
    const pending = deferred<OrvletPaneView[]>();
    replacement.setSnapshot(() => pending.promise);
    await flush(() => {
      tabs.setState({
        tabs: [remoteTab("a", "first"), remoteTab("duplicate", "first"), remoteTab("b", "second")],
      });
      useRemoteWorkspaceSessionStore
        .getState()
        .registerSession({ sessionId: "first", services: accessor(replacement.service) });
    });
    await flush(() => {
      first.callbacks[0]!([pane("Stale")]);
      replacement.emit([pane("Newest")]);
      pending.resolve([pane("Old snapshot")]);
    });
    assert.match(section("first").textContent!, /Newest/);
    assert.doesNotMatch(container.textContent!, /Stale|Old snapshot/);
    assert.match(section("second").textContent!, /Second/);
    await flush(() => button(section("first"), "Read").click());
    assert.ok(replacement.requests.includes("read:same-id"));
    const secondInput = section("second").querySelector("input")!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        secondInput,
        "Remote message",
      );
      secondInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(() => button(section("second"), "Send text").click());
    assert.equal(useConfirmDialogStore.getState().pendingRequest?.description, "Remote message");
    await flush(() => useConfirmDialogStore.getState().settleConfirmation(true));
    assert.ok(second.requests.includes("send:same-id:Remote message"));
    assert.equal(
      local.requests.some((request) => request.startsWith("send:")),
      false,
    );
    assert.equal(
      replacement.requests.some((request) => request.startsWith("send:")),
      false,
    );

    await flush(() => tabs.setState({ tabs: [remoteTab("b", "second")] }));
    assert.equal(replacement.requests.filter((s) => s === "unwatch").length, 1);
    assert.equal(container.querySelector('[data-endpoint-key="remote:first"]'), null);
  } finally {
    await flush(() => root.unmount());
    container.remove();
    reset();
  }
  assert.equal(local.requests.filter((s) => s === "unwatch").length, 1);
  assert.equal(second.requests.filter((s) => s === "unwatch").length, 1);
});

test("watch errors retry only that endpoint; a late snapshot after unmount is ignored", async () => {
  reset();
  const failed = backend([]);
  failed.setSnapshot(() => Promise.reject(new Error("Disconnected test endpoint")));
  const healthy = backend([pane("Healthy")]);
  useRemoteWorkspaceSessionStore
    .getState()
    .registerSession({ sessionId: "failed", services: accessor(failed.service) });
  useRemoteWorkspaceSessionStore
    .getState()
    .registerSession({ sessionId: "healthy", services: accessor(healthy.service) });
  const container = document.createElement("div");
  const root = createRoot(container);
  let tabs!: TabStore;
  function Capture() {
    tabs = useTabStoreApi();
    return null;
  }
  try {
    await flush(() =>
      root.render(
        <ServiceProvider services={{} as IServiceAccessor}>
          <TabStoreProvider>
            <Capture />
            <AgentManagerTerminalAgents />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    await flush(() =>
      tabs.setState({ tabs: [remoteTab("a", "failed"), remoteTab("b", "healthy")] }),
    );
    const section = container.querySelector('[data-endpoint-key="remote:failed"]')!;
    assert.match(section.textContent!, /Disconnected/);
    const pending = deferred<OrvletPaneView[]>();
    failed.setSnapshot(() => pending.promise);
    await flush(() => button(section, "Retry").click());
    assert.equal(failed.requests.filter((s) => s === "watch").length, 2);
    assert.equal(healthy.requests.filter((s) => s === "watch").length, 1);
    await flush(() => tabs.setState({ tabs: [remoteTab("b", "healthy")] }));
    await flush(() => {
      pending.resolve([pane("Late")]);
      failed.callbacks.at(-1)!([pane("Late event")]);
    });
    assert.doesNotMatch(container.textContent!, /Late/);
    assert.match(container.textContent!, /Healthy/);
    assert.equal(failed.requests.filter((s) => s === "unwatch").length, 2);
  } finally {
    await flush(() => root.unmount());
    container.remove();
    reset();
  }
});

test("pane hook accepts a newer event over an initial snapshot and hides replaced services", async () => {
  const first = backend([]);
  const pending = deferred<OrvletPaneView[]>();
  first.setSnapshot(() => pending.promise);
  const second = backend([]);
  const pendingSecond = deferred<OrvletPaneView[]>();
  second.setSnapshot(() => pendingSecond.promise);
  const container = document.createElement("div");
  const root = createRoot(container);
  function View({ service }: { service: IHerdPaneService | null }) {
    const state = useOrvletPaneWatch(service);
    return <div>{state.panes.map((p) => p.title).join(",")}</div>;
  }
  try {
    await flush(() => root.render(<View service={first.service} />));
    await flush(() => first.emit([pane("Fresh")]));
    await flush(() => pending.resolve([pane("Stale snapshot")]));
    assert.equal(container.textContent, "Fresh");
    await flush(() => root.render(<View service={second.service} />));
    assert.equal(container.textContent, "");
    await flush(() => first.callbacks[0]!([pane("Old callback")]));
    assert.equal(container.textContent, "");
    await flush(() => pendingSecond.resolve([pane("Second")]));
    assert.equal(container.textContent, "Second");
    await flush(() => root.render(<View service={null} />));
    assert.equal(container.textContent, "");
  } finally {
    await flush(() => root.unmount());
  }
});
