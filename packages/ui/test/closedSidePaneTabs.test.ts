import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  canReopenSidePaneTab,
  prepareReopenedSidePaneTab,
  rememberClosedSidePaneTabs,
  type RecentClosedSidePaneTab,
} from "../src/lib/closedSidePaneTabs.js";
import type { BrowserSidePaneTab } from "../src/lib/workspaceSidePane.js";

const tab: BrowserSidePaneTab = {
  type: "browser",
  id: "browser:old",
  workspaceKey: "ssh:alpha",
  ownerTaskId: "same-task",
  initialUrl: "https://example.test/start",
  residency: "suspended",
  residencyGeneration: 3,
};
const scope = { workspaceKey: "ssh:alpha", ownerTaskId: "same-task", isOfficeMode: false };

test("history is bounded and scoped, preserves final URL and creates a fresh browser identity", () => {
  let history: RecentClosedSidePaneTab[] = [];
  for (let i = 0; i < 12; i++) {
    history = rememberClosedSidePaneTabs(
      history,
      [{ ...tab, id: String(i) }],
      scope.workspaceKey,
      {},
      i,
    );
  }
  assert.equal(history.length, 8);
  assert.equal(history[0]!.tab.id, "11");
  history = rememberClosedSidePaneTabs(
    history,
    [tab],
    scope.workspaceKey,
    { [tab.id]: "https://example.test/final" },
    20,
  );
  history = rememberClosedSidePaneTabs(
    history,
    [tab],
    scope.workspaceKey,
    { [tab.id]: "https://example.test/final" },
    21,
  );
  assert.equal(history.filter((entry) => entry.tab.id === tab.id).length, 1);
  const entry = history[0]!;
  assert.equal(canReopenSidePaneTab(entry, { ...scope, workspaceKey: "ssh:beta" }), false);
  assert.equal(canReopenSidePaneTab(entry, { ...scope, ownerTaskId: "other-task" }), false);
  const restored = prepareReopenedSidePaneTab(entry, scope, () => "browser:fresh");
  assert.equal(restored?.id, "browser:fresh");
  assert.ok(restored?.type === "browser");
  assert.equal(restored.initialUrl, "https://example.test/final");
  assert.equal(restored.residency, undefined);
  assert.equal(restored.residencyGeneration, undefined);
  assert.equal(
    prepareReopenedSidePaneTab(entry, { ...scope, workspaceKey: "ssh:beta" }, () => {
      throw Error("Must not allocate");
    }),
    null,
  );
});

test("draft identities, global tabs, Office restrictions and excluded agent runtimes", () => {
  const entries = rememberClosedSidePaneTabs(
    [],
    [
      { ...tab, ownerTaskId: null },
      { id: "git", type: "git", workspaceKey: "ssh:alpha" },
      { id: "agent", type: "browser-use", sessionId: "same-task", tabId: "main-owned" },
      {
        id: "selection",
        type: "selection-side-chat",
        workspaceKey: "ssh:alpha",
        workspacePath: "/same/path",
        parentSessionId: "same-task",
        childSessionId: "child",
        ordinal: 1,
      },
    ],
    "ssh:alpha",
    {},
    1,
  );
  assert.equal(entries.length, 2);
  assert.equal(canReopenSidePaneTab(entries[0]!, { ...scope, ownerTaskId: null }), true);
  assert.equal(
    canReopenSidePaneTab(entries[0]!, { ...scope, ownerTaskId: null, workspaceKey: "ssh:beta" }),
    false,
  );
  assert.equal(canReopenSidePaneTab(entries[1]!, { ...scope, ownerTaskId: "other-task" }), true);
  assert.equal(canReopenSidePaneTab(entries[1]!, { ...scope, isOfficeMode: true }), false);
});

test("production panel owner rejects failed close, routes delayed close, and admits exact batch IDs", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "CustomEvent",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { SettingsTestProviders } = await import("./settingsTestProviders.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useAppPanels } = await import("../src/hooks/useAppPanels.js");
  const { readTaskSidePaneMemoryState, saveTaskSidePaneMemoryState } =
    await import("../src/lib/taskSidePaneMemory.js");
  const { notifyTaskLifecycle } = await import("../src/lib/taskLifecycleEvents.js");
  const closes: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const platform = {
    browserViewCloseTab: async () =>
      new Promise<void>((resolve, reject) => closes.push({ resolve, reject })),
  };
  let panels: ReturnType<typeof useAppPanels>;
  const alpha = `ssh:alpha:${Date.now()}`;
  const beta = `ssh:beta:${Date.now()}`;
  function Probe({ identity }: { identity: string }) {
    panels = useAppPanels({
      workspaceAbsPath: "/same/path",
      workspaceIdentity: identity,
      activeTaskId: "same-task",
      sidePaneOwnerId: "same-task",
      isDesktop: true,
      defaultWhiteboardNamePrefix: "Board",
      platform,
    });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  const render = async (identity: string) =>
    act(async () =>
      root.render(
        createElement(
          OrvletIntlProvider,
          null,
          createElement(SettingsTestProviders, { platform: platform as never }, createElement(Probe, { identity })),
        ),
      ),
    );
  try {
    await render(alpha);
    await act(async () => panels.handleOpenBrowserUrl("https://example.test/start"));
    const first = panels!.sidePaneState!.tabs[0]!;
    saveTaskSidePaneMemoryState(alpha, {
      browserUrls: { [first.id]: "https://example.test/final" },
    });
    await act(async () => panels.handleCloseSidePaneTab(first.id));
    await act(async () => closes.shift()!.reject(new Error("fixture denied")));
    assert.equal(panels!.sidePaneState!.tabs.length, 1);
    assert.equal(panels!.recentClosedSidePaneTabs.length, 0);

    await act(async () => panels.handleCloseSidePaneTab(first.id));
    await render(beta);
    await act(async () => panels.handleOpenBrowserUrl("https://example.test/beta"));
    const betaTab = panels!.sidePaneState!.tabs[0]!;
    await act(async () => closes.shift()!.resolve());
    assert.equal(
      panels!.sidePaneState!.tabs[0]!.id,
      betaTab.id,
      "late alpha close never touches beta",
    );
    assert.equal(panels!.isSidePaneCollapsed, false);
    assert.equal(panels!.recentClosedSidePaneTabs.length, 0);
    assert.equal(readTaskSidePaneMemoryState(alpha).sidePaneState, null);

    await render(alpha);
    assert.equal(panels!.recentClosedSidePaneTabs.length, 1);
    const staleReopen = panels!.handleReopenClosedSidePaneTab;
    await render(beta);
    await act(async () => staleReopen(first.id));
    assert.equal(panels!.sidePaneState!.tabs[0]!.id, betaTab.id);
    await render(alpha);
    await act(async () => panels.handleReopenClosedSidePaneTab(first.id));
    const reopened = panels!.sidePaneState!.tabs[0]!;
    assert.notEqual(reopened.id, first.id);
    assert.ok(reopened.type === "browser");
    assert.equal(reopened.initialUrl, "https://example.test/final");
    assert.equal(panels!.recentClosedSidePaneTabs.length, 0);

    await act(async () => panels.handleCloseAllSidePaneTabs());
    await act(async () => panels.handleOpenBrowserUrl("https://example.test/new-during-close"));
    const added = panels!.sidePaneState!.tabs.at(-1)!;
    await act(async () => closes.shift()!.resolve());
    assert.deepEqual(
      panels!.sidePaneState!.tabs.map((item) => item.id),
      [added.id],
    );
    assert.equal(panels!.recentClosedSidePaneTabs.length, 1);
    await act(async () =>
      notifyTaskLifecycle({ type: "archived", workspaceKey: alpha, taskId: "same-task" }),
    );
    assert.equal(panels!.recentClosedSidePaneTabs.length, 0);

    // Each browser settles independently, and unrelated lifecycle events do not discard history.
    await act(async () => panels.handleOpenBrowserUrl("https://example.test/mixed-denied"));
    const denied = panels!.sidePaneState!.tabs.at(-1)!;
    await act(async () =>
      panels.handleOpenCodeViewer({ type: "file", path: "/same/path/a.txt", title: "Original" }),
    );
    const file = panels!.sidePaneState!.tabs.at(-1)!;
    await act(async () => {
      panels.handleCloseAllSidePaneTabs();
      panels.handleOpenCodeViewer({
        type: "file",
        path: "/same/path/a.txt",
        title: "Replacement",
        line: 2,
      });
    });
    const replacement = panels!.sidePaneState!.tabs.find((item) => item.id === file.id)!;
    assert.notEqual(replacement, file);
    await act(async () =>
      notifyTaskLifecycle({ type: "deleted", workspaceKey: beta, taskId: "same-task" }),
    );
    await act(async () => closes.shift()!.resolve());
    assert.equal(
      panels!.recentClosedSidePaneTabs.length,
      1,
      "unrelated lifecycle retains recovery",
    );
    await act(async () => closes.shift()!.reject(new Error("second browser denied")));
    assert.ok(panels!.sidePaneState!.tabs.some((item) => item.id === denied.id));
    assert.ok(
      panels!.sidePaneState!.tabs.includes(replacement),
      "same-ID replacement survives admitted close",
    );
    assert.ok(
      !panels!.recentClosedSidePaneTabs.some(
        (item) => item.tab.id === denied.id || item.tab.id === file.id,
      ),
    );
    await act(async () => panels.handleCloseSidePaneTab(denied.id));
    await act(async () =>
      notifyTaskLifecycle({ type: "deleted", workspaceKey: alpha, taskId: "same-task" }),
    );
    await act(async () => closes.shift()!.resolve());
    assert.equal(
      panels!.recentClosedSidePaneTabs.length,
      0,
      "matching lifecycle invalidates pending recovery",
    );
    await act(async () => panels.handleCloseSidePaneTab(replacement.id));
    await act(async () => panels.handleOpenBrowserUrl("https://example.test/unmount"));
    const unmounting = panels!.sidePaneState!.tabs.at(-1)!;
    await act(async () => panels.handleCloseSidePaneTab(unmounting.id));
    await act(async () => root.unmount());
    await act(async () => closes.shift()!.resolve());
    assert.equal(
      readTaskSidePaneMemoryState(alpha).sidePaneState,
      null,
      "unmounted close updates only source memory",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
