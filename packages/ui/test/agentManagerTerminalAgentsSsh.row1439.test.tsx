// Run from packages/ui with: ORVLET_TEST_SSHD=1 ORVLET_TEST_REMOTE_RELEASE=<built remote asset release> \
//   pnpm exec tsx --test test/agentManagerTerminalAgentsSsh.row1439.test.tsx
// Row 1439 (specs/herd.md, "Remote hosts"): the rendered Agent Manager terminal-agent list over two
// real SSH endpoints. Each endpoint is an unprivileged OpenSSH server on 127.0.0.1 running the deployed
// remote Host and a terminal agent; the real RemoteServiceAccess of each connection is registered in the
// remote session store exactly as the desktop does. Both agents appear in one list, Read and confirmed
// Send text reach only the originating host, a lost host turns into a Disconnected section while the
// other keeps working, and the lost host reconnects on its own.
import "../../../tests/support/herdSshVersion.ts";
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IHerdPaneService, IServiceAccessor } from "@orvlet/services";
import { AgentManagerTerminalAgents } from "../src/agent-manager/AgentManagerTerminalAgents.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import type { TabStore, WorkspaceTabState } from "../src/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import {
  connectHerdSshEndpoint,
  createHerdSshEndpoint,
  herdSshEnabled,
  killHerdSshRemoteHost,
  startHerdSshAgent,
  stopHerdSshEndpoint,
  waitFor,
  type HerdSshEndpoint,
} from "../../../tests/support/herdSshEndpoints.ts";
import { withoutSshAgent } from "../../../tests/support/unprivilegedSshd.ts";

(globalThis as unknown as { React: typeof React }).React = React;

const localPanes: IHerdPaneService = {
  onDidChangeOrvletPanes: () => ({ dispose: () => undefined }),
  watchOrvletPanes: async () => [],
  unwatchOrvletPanes: async () => undefined,
  readOrvletPane: async () => "",
  acknowledgeOrvletPane: async () => undefined,
  sendOrvletPaneText: async () => undefined,
};

function remoteTab(id: string, sessionId: string | undefined, endpoint: HerdSshEndpoint): WorkspaceTabState {
  return {
    id,
    kind: "workspace",
    label: "Project",
    // Equal paths on both hosts: only the remote session separates them.
    workspacePath: "/same/project",
    workspaceIdentity: `ssh:${id}:/same/project`,
    remoteSessionId: sessionId,
    remoteTarget: { kind: "ssh", host: "127.0.0.1", port: endpoint.sshd.port, username: "test" },
  };
}

const settle = async () => {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 50));
  });
};

async function until<T>(label: string, probe: () => T | null | undefined | false, ms = 30_000): Promise<T> {
  return waitFor(
    label,
    async () => {
      await settle();
      return probe();
    },
    ms,
  );
}

test("Agent Manager lists terminal agents of two real SSH hosts with independent reconnect", { skip: !herdSshEnabled, timeout: 420_000 }, async () => {
  await withoutSshAgent(async () => {
    const endpoints: HerdSshEndpoint[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let tabs!: TabStore;
    function Capture() {
      tabs = useTabStoreApi();
      return null;
    }
    const sessions = () => useRemoteWorkspaceSessionStore.getState();
    const section = (key: string) => container.querySelector(`[data-endpoint-key="${key}"]`);
    const button = (element: Element, label: string) => {
      const found = [...element.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
      assert.ok(found, label);
      return found;
    };
    try {
      endpoints.push(await createHerdSshEndpoint("a"), await createHerdSshEndpoint("b"));
      const [a, b] = endpoints as [HerdSshEndpoint, HerdSshEndpoint];
      await connectHerdSshEndpoint(a);
      await connectHerdSshEndpoint(b);
      await startHerdSshAgent(a, "AGENT_ON_A");
      const terminalB = await startHerdSshAgent(b, "AGENT_ON_B");

      await act(async () => {
        root.render(
          <ServiceProvider services={{ herdPaneService: localPanes } as IServiceAccessor}>
            <TabStoreProvider>
              <Capture />
              <AgentManagerTerminalAgents />
            </TabStoreProvider>
          </ServiceProvider>,
        );
      });
      await act(async () => {
        sessions().registerSession({ sessionId: "session-a", services: a.connection!.services });
        sessions().registerSession({ sessionId: "session-b", services: b.connection!.services });
        tabs.setState({ tabs: [remoteTab("a", "session-a", a), remoteTab("b", "session-b", b)] });
      });

      // One list: a section per real endpoint, each showing its own detected agent.
      await until("both hosts' agents rendered", () =>
        ["remote:session-a", "remote:session-b"].every((key) =>
          section(key)?.querySelector('[data-testid="agent-manager-orvlet-pane"]')?.textContent?.includes("claude"),
        ),
      );
      assert.equal(container.querySelectorAll('[data-testid="agent-manager-terminal-endpoint"]').length, 2);

      // Read on B shows B's real screen; A is untouched.
      await act(async () => button(section("remote:session-b")!, "Read").click());
      const outputB = await until("B's output", () =>
        section("remote:session-b")!.querySelector('[data-testid="orvlet-pane-output"]')?.textContent,
      );
      assert.match(outputB, /AGENT_ON_B/u);
      assert.doesNotMatch(outputB, /AGENT_ON_A/u);
      assert.equal(section("remote:session-a")!.querySelector('[data-testid="orvlet-pane-output"]'), null);

      // Confirmed Send text reaches B's real terminal only.
      const input = section("remote:session-b")!.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "typed-from-manager");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(section("remote:session-b")!, "Send text").click());
      assert.equal(useConfirmDialogStore.getState().pendingRequest?.description, "typed-from-manager");
      await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
      await waitFor("text on B", async () =>
        (await b.connection!.services.herdPaneService!.readOrvletPane({ terminalId: terminalB, lines: 20 })).includes(
          "typed-from-manager",
        ),
      );

      // Host A is lost. The desktop's close flow clears the tab route and unregisters the session.
      await killHerdSshRemoteHost(a);
      await waitFor("host A closed", () => a.closed);
      await act(async () => {
        tabs.setState((state) => ({
          tabs: state.tabs.map((tab) =>
            tab.kind === "workspace" && tab.remoteSessionId === "session-a" ? { ...tab, remoteSessionId: undefined } : tab,
          ),
        }));
        sessions().unregisterSession("session-a");
      });
      a.connection!.dispose();
      const lost = await until("A disconnected section", () => section("disconnected:ssh:a:/same/project"));
      assert.match(lost.textContent!, /Disconnected/u);
      assert.doesNotMatch(lost.textContent!, /claude/u);
      assert.match(section("remote:session-b")!.textContent!, /claude/u);
      assert.equal(b.closed, false);

      // Independent reconnect of A with a new session; B keeps its row and output.
      await connectHerdSshEndpoint(a);
      await startHerdSshAgent(a, "AGENT_ON_A_AGAIN");
      await act(async () => {
        sessions().registerSession({ sessionId: "session-a2", services: a.connection!.services });
        tabs.setState((state) => ({
          tabs: state.tabs.map((tab) => (tab.id === "a" ? remoteTab("a", "session-a2", a) : tab)),
        }));
      });
      await until("reconnected A's agent", () =>
        section("remote:session-a2")?.querySelector('[data-testid="agent-manager-orvlet-pane"]')?.textContent?.includes("claude"),
      );
      await act(async () => button(section("remote:session-a2")!, "Read").click());
      const outputA = await until("A's output", () =>
        section("remote:session-a2")!.querySelector('[data-testid="orvlet-pane-output"]')?.textContent,
      );
      assert.match(outputA, /AGENT_ON_A_AGAIN/u);
      assert.match(section("remote:session-b")!.querySelector('[data-testid="orvlet-pane-output"]')!.textContent!, /AGENT_ON_B/u);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      useRemoteWorkspaceSessionStore.setState({
        baseServices: null,
        sessionsById: {},
        sessionIdByWorkspacePath: {},
        sessionIdByWorkspaceIdentity: {},
      });
      for (const endpoint of endpoints) await stopHerdSshEndpoint(endpoint);
    }
  });
});
