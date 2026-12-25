// Row 1435: visible side-pane terminal tabs show Local Host status and acknowledge visible done panes.
import "./domGlobals.js";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import test from "node:test";
import type { IHerdPaneService, IServiceAccessor, OrvletPaneView } from "@orvlet/services";
import { Tabs, TabsList } from "../src/components/ui/tabs.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SortableSidePaneTabTrigger } from "../src/app-shell/SidePaneTabTrigger.js";
import { selectWorkspaceSessions } from "../src/terminal/terminalPanelSelectors.js";
import type {
  TerminalPanelState,
  TerminalSessionDescriptor,
} from "../src/terminal/terminalPanelState.js";
import { useTerminalAgentStatus } from "../src/terminal/useTerminalAgentStatus.js";
import {
  terminalInstanceRegistry,
  type TerminalInstanceEntry,
} from "../src/terminal/terminalInstanceRegistry.js";
import { testDom } from "./domGlobals.js";

test("terminal panel selector preserves session order, fallback, and service references", () => {
  const firstServices = {} as IServiceAccessor;
  const secondServices = {} as IServiceAccessor;
  const first: TerminalSessionDescriptor = {
    id: "selector-first",
    workspaceKey: "selector-workspace",
    services: firstServices,
    index: 1,
    shellLabel: null,
  };
  const second: TerminalSessionDescriptor = {
    id: "selector-second",
    workspaceKey: "selector-workspace",
    services: secondServices,
    index: 2,
    shellLabel: null,
  };
  const panelState: TerminalPanelState = {
    sessions: { [first.id]: first, [second.id]: second },
    workspaces: {
      "selector-workspace": {
        sessionIds: ["selector-second", "missing", "selector-first"],
        activeSessionId: second.id,
      },
    },
  };

  const selected = selectWorkspaceSessions(panelState, "selector-workspace");
  assert.deepEqual(selected.currentSessions, [second, first]);
  assert.equal(selected.activeSession, second);
  assert.equal(selected.currentSessions[0]?.services, secondServices);
  assert.equal(selected.currentSessions[1]?.services, firstServices);

  const fallbackState: TerminalPanelState = {
    ...panelState,
    workspaces: {
      ...panelState.workspaces,
      "selector-workspace": {
        sessionIds: ["selector-second", "missing", "selector-first"],
        activeSessionId: "missing-active",
      },
    },
  };
  assert.equal(
    selectWorkspaceSessions(fallbackState, "selector-workspace").activeSession,
    second,
    "an unavailable active session falls back to the first existing workspace session",
  );
  assert.deepEqual(selectWorkspaceSessions(panelState, "missing-workspace"), {
    currentSessions: [],
    activeSession: null,
  });
});

test("visible split side-pane terminal tabs show status and acknowledge only visible done panes", async () => {
  const paneViews: OrvletPaneView[] = [
    {
      terminalId: "0",
      workspaceKey: "/workspace/row1435",
      cwd: "/workspace/row1435",
      agent: "claude",
      status: "done",
      title: "Claude Code",
    },
    {
      terminalId: "1",
      workspaceKey: "/workspace/row1435",
      cwd: "/workspace/row1435",
      agent: "codex",
      status: "done",
      title: "Codex",
    },
    {
      terminalId: "2",
      workspaceKey: "/workspace/row1435",
      cwd: "/workspace/row1435",
      agent: "claude",
      status: "done",
      title: "Inactive Claude Code",
    },
  ];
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
      return paneViews;
    },
    async unwatchOrvletPanes() {
      watchers -= 1;
    },
    async acknowledgeOrvletPane({ terminalId }: { terminalId: string }) {
      acknowledgements.push(terminalId);
    },
  } as unknown as IHerdPaneService;
  const services = { herdPaneService: paneService } as unknown as IServiceAccessor;
  const otherHostServices = { herdPaneService: {} } as unknown as IServiceAccessor;
  const unregister = [
    ["row1435-upper", "0", services],
    ["row1435-lower", "1", services],
    ["row1435-inactive", "2", services],
    // Terminal ids are local to a Host. This entry must not inherit Host A's pane 0 status.
    ["row1435-other-host", "0", otherHostServices],
  ].map(([sessionId, terminalId, entryServices]) =>
    terminalInstanceRegistry.register({
      sessionId,
      terminalId,
      services: entryServices,
      surface: "side-pane",
    } as unknown as TerminalInstanceEntry),
  );
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const sessionIds = [
    "row1435-upper",
    "row1435-lower",
    "row1435-inactive",
    "row1435-other-host",
    "row1435-browser",
  ];

  function App({ visible, selected }: { visible: boolean; selected: "split" | "browser" }) {
    const activeSessionIds =
      visible && selected === "split" ? ["row1435-upper", "row1435-lower"] : [];
    const statusBySession = useTerminalAgentStatus(services, activeSessionIds, visible);
    return (
      <OrvletIntlProvider>
        <Tabs value={selected === "split" ? "row1435-upper" : "row1435-browser"}>
          <TabsList aria-label="Side-pane terminal tabs">
            <DndContext>
              <SortableContext items={sessionIds}>
                {sessionIds.map((sessionId) => {
                  const isBrowser = sessionId === "row1435-browser";
                  return (
                    <SortableSidePaneTabTrigger
                      key={sessionId}
                      tab={
                        isBrowser
                          ? { id: sessionId, type: "browser" }
                          : { id: sessionId, type: "terminal", title: sessionId }
                      }
                      title={sessionId}
                      closeTabLabel={`Close ${sessionId}`}
                      closeTabMenuLabel="Close tab"
                      closeOtherTabsLabel="Close other tabs"
                      closeAllTabsLabel="Close all tabs"
                      diffBadgeLabel="Diff"
                      isActive={selected === "split" ? sessionId === "row1435-upper" : isBrowser}
                      onActivateTab={() => undefined}
                      onCloseTab={() => undefined}
                      onCloseOtherTabs={() => undefined}
                      onCloseAllTabs={() => undefined}
                      canCloseOtherTabs={false}
                      agent={statusBySession.get(sessionId) ?? null}
                    />
                  );
                })}
              </SortableContext>
            </DndContext>
          </TabsList>
        </Tabs>
      </OrvletIntlProvider>
    );
  }

  const render = async (visible: boolean) => {
    await act(async () => {
      root.render(<App visible={visible} selected={visible ? "split" : "browser"} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  try {
    await render(false);
    assert.equal(watchers, 0, "a hidden side pane does not watch Local Host status");
    assert.equal(
      container.querySelectorAll('[data-testid="side-pane-tab-agent-status"]').length,
      0,
    );

    await render(true);
    assert.equal(watchers, 1, "both visible side-pane regions share one watcher");
    assert.equal(listeners.size, 1);
    const badges = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="side-pane-tab-agent-status"]'),
    );
    assert.deepEqual(
      badges.map((badge) => badge.textContent),
      ["Done", "Done", "Done"],
      "all same-Host agent tabs show their state, including an inactive retained tab",
    );
    const badge = badges[0]!;
    const content = badge.parentElement!;
    const title = container.querySelector<HTMLElement>("[data-side-pane-tab-title]")!;
    assert.notEqual(title.parentElement, content, "the title has its own clipping container");
    assert.match(
      title.parentElement!.className,
      /overflow-hidden/u,
      "only the title region clips overflowing titles",
    );
    assert.match(title.className, /truncate/u, "the title truncates cleanly inside its clipping container");
    assert.doesNotMatch(content.className, /mask-image|overflow-hidden/u);
    assert.match(badge.className, /shrink-0/u, "the status badge keeps its full width");
    assert.deepEqual(
      acknowledgements,
      ["0", "1"],
      "both selected split-region panes are viewed; the inactive pane is not acknowledged",
    );

    await act(async () => {
      root.render(<App visible={true} selected="browser" />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(watchers, 1, "a visible side pane keeps watching while a browser tab is selected");
    assert.equal(
      container.querySelectorAll('[data-testid="side-pane-tab-agent-status"]').length,
      3,
      "terminal badges remain available when a nonterminal tab is selected",
    );
    assert.deepEqual(
      acknowledgements,
      ["0", "1"],
      "inactive terminal tabs are not acknowledged while the browser tab is selected",
    );

    await render(false);
    assert.equal(watchers, 0, "hiding the side pane releases its watcher");
    assert.equal(listeners.size, 0);
    assert.deepEqual(acknowledgements, ["0", "1"], "hiding does not acknowledge again");
    assert.equal(
      container.querySelectorAll('[data-testid="side-pane-tab-agent-status"]').length,
      0,
    );
  } finally {
    await act(async () => root.unmount());
    for (const dispose of unregister) dispose();
    assert.equal(watchers, 0, "the side-pane status watcher is released");
    assert.equal(listeners.size, 0);
  }
});
