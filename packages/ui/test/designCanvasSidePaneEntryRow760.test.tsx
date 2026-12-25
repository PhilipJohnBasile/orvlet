// Row 760 (specs/design-canvas.md, "Opening"): the mounted side pane offers **Design canvas** in its
// empty "Open a tab" launcher and in its + menu, and opens the task's canvas tab through the
// window's artifact opener, only when that opener serves exactly the pane's workspace key, path and
// remote session, and only while a task is open.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designCanvasSidePaneEntryRow760.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import type { OpenArtifactRequest } from "../src/artifacts/artifactSidePaneTab.js";
import { hasSidePaneCommandTarget, runSidePaneCommand } from "../src/lib/sidePaneCommandBridge.js";

// The side pane module graph loads xterm and the resizable panel group at import time. These
// globals and shims only let those modules load in JSDOM; no terminal is rendered here.
Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
if (!("self" in globalThis)) Object.assign(globalThis, { self: globalThis });
const requireCommonJs = createRequire(import.meta.url);
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    // xterm ships CommonJS bundles whose named exports Node cannot detect: re-export them by name.
    if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?@xterm\/[^?]+\.js(\?.*)?$/u.test(url)) {
      const path = fileURLToPath(url);
      const loaded = requireCommonJs(path) as Record<string, unknown>;
      const names = Object.keys(loaded).filter((name) => /^[A-Za-z_$][\w$]*$/u.test(name) && name !== "default");
      const source = [
        `import { createRequire } from "node:module";`,
        `const loaded = createRequire(${JSON.stringify(url)})(${JSON.stringify(path)});`,
        "export default loaded;",
        ...names.map((name) => `export const ${name} = loaded.${name};`),
      ].join("\n");
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { AnimatedSidePanePanel } = await import("../src/app-shell/AnimatedSidePanePanel.js");
const { ArtifactOpenerProvider } = await import("../src/artifacts/ArtifactOpenerContext.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
const { ResizablePanelGroup } = await import("../src/components/ui/resizable.js");

interface Scope {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

const LAUNCHER_ITEM = '[data-side-pane-open-tab-item="design-canvas"]';
const MENU_ITEM = '[data-side-pane-add-item="design-canvas"]';
const CANVAS_TARGET = { kind: "design-canvas", title: "Design canvas" };

/** Mounts the real side pane in a window whose artifact opener serves `opener`. */
async function mountSidePane(options: { pane: Scope; opener: Scope; withTab: boolean; toolsEnabled?: boolean; readOnlyReason?: string }) {
  let toolsEnabled = options.toolsEnabled ?? true;
  const listeners = new Set<() => void>();
  const platform = { onSettingsChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } };
  const services = { settingService: { get: async () => ({ experimentalWorkspaceTools: toolsEnabled }) } };
  const setToolsEnabled = async (enabled: boolean) => {
    await act(async () => {
      toolsEnabled = enabled;
      for (const listener of listeners) listener();
    });
  };
  const splits: string[] = [];
  const opened: OpenArtifactRequest[] = [];
  const activated: string[] = [];
  const noop = () => {};
  const { pane, opener } = options;
  const tab = {
    id: "whiteboard:board",
    type: "whiteboard",
    boardId: "board",
    title: "Board",
    ownerTaskId: pane.taskId,
    workspaceKey: pane.workspaceIdentity ?? pane.workspacePath,
  };
  const props = {
    services: {},
    isDesktop: true,
    isVisible: true,
    sidePaneState: options.withTab ? { tabs: [tab], activeTabId: tab.id } : { tabs: [], activeTabId: "" },
    recentClosedSidePaneTabs: [],
    isBrowserOpen: false,
    workspaceAbsPath: pane.workspacePath,
    ...(pane.workspaceIdentity ? { workspaceIdentity: pane.workspaceIdentity } : {}),
    ...(pane.remoteSessionId ? { workspaceRemoteSessionId: pane.remoteSessionId } : {}),
    activeTaskId: pane.taskId,
    sidePaneOwnerId: pane.taskId,
    gitState: {},
    activeGitSourceId: "workingTree",
    panelRef: createRef(),
    panelElementRef: createRef(),
    browserNavigationRequest: null,
    browserRestoreUrls: {},
    fileChangeFindActiveIndex: 0,
    fileChangeFindNavigationRequestId: 0,
    fileChangeFindQuery: "",
    onFileChangeFindMatchCountChange: noop,
    onCloseCodeViewer: noop,
    onCloseGit: noop,
    onActivateTab: (id: string) => activated.push(id),
    onReorderTab: noop,
    onCloseTab: noop,
    onCloseOtherTabs: noop,
    onCloseAllTabs: noop,
    onReopenClosedTab: noop,
    onOpenBrowserTab: noop,
    onOpenWhiteboard: noop,
    onOpenDeveloperTools: noop,
    onOpenTerminalTab: noop,
    onOpenReviewTab: noop,
    onOpenSelectionSideConversation: () => activated.push("side-chat"),
    onOpenBrowserUrl: noop,
    onOpenCodeViewer: noop,
    onOpenSubagentSession: noop,
    onOpenFiles: () => activated.push("files"),
    onSplitRegion: (direction: string) => splits.push(direction),
    toolsReadOnlyReason: options.readOnlyReason,
    onRefreshGit: noop,
    onBrowserNavigationRequestHandled: noop,
    onBrowserUrlChange: noop,
    onBrowserPageMetadataChange: noop,
    onSelectGitSource: noop,
  } as unknown as React.ComponentProps<typeof AnimatedSidePanePanel>;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform as never}>
        <ServiceProvider services={services as never}>
         <TabStoreProvider>
          <OrvletIntlProvider>
            <ArtifactOpenerProvider
              available
              taskId={opener.taskId}
              workspacePath={opener.workspacePath}
              {...(opener.workspaceIdentity ? { workspaceIdentity: opener.workspaceIdentity } : {})}
              {...(opener.remoteSessionId ? { remoteSessionId: opener.remoteSessionId } : {})}
              onOpen={(request) => opened.push(request)}
            >
              <ResizablePanelGroup layoutId="row760-side-pane-entry" orientation="horizontal">
                <AnimatedSidePanePanel {...props} />
              </ResizablePanelGroup>
            </ArtifactOpenerProvider>
          </OrvletIntlProvider>
         </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  /** Opens the + menu with the keyboard, as Radix's trigger does on Enter; returns its items. */
  const openAddMenu = async () => {
    const trigger = container.querySelector<HTMLElement>("[data-side-pane-add-tab-trigger]");
    assert.ok(trigger !== null, "the side pane shows its + menu");
    await act(async () =>
      void trigger.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      ),
    );
    const menuItems = [...document.body.querySelectorAll<HTMLElement>("[data-side-pane-add-item]")];
    assert.ok(menuItems.length > 0, "the + menu is open");
    return menuItems;
  };
  const toolsCards = async () => {
    assert.equal(container.querySelector("[data-testid=workbench-more-tools]"), null, "the Tools page lists every tool directly");
    return [...container.querySelectorAll<HTMLElement>("[data-side-pane-open-tab-item]")];
  };
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { container, opened, activated, splits, openAddMenu, toolsCards, setToolsEnabled, unmount };
}

const local: Scope = { taskId: "task", workspacePath: "/p" };
const remote: Scope = {
  taskId: "task",
  workspacePath: "/p",
  workspaceIdentity: "remote:ssh:a:/p",
  remoteSessionId: "s1",
};

test("the empty pane's Open a tab launcher opens the task's design canvas", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: false });
  t.after(pane.unmount);
  await pane.toolsCards();
  const item = pane.container.querySelector<HTMLElement>(LAUNCHER_ITEM);
  assert.ok(item !== null, "the launcher offers Design canvas");
  assert.equal(item.textContent?.trim(), "Design canvas");
  await act(async () => item.click());
  assert.deepEqual(pane.opened, [{ taskId: "task", workspacePath: "/p", target: CANVAS_TARGET }]);
});

test("the + menu opens the task's design canvas", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  const items = await pane.openAddMenu();
  const item = items.find((candidate) => candidate.matches(MENU_ITEM));
  assert.ok(item !== undefined, "the + menu offers Design canvas");
  assert.equal(item.textContent?.trim(), "Design canvas");
  await act(async () => item.click());
  assert.deepEqual(pane.opened, [{ taskId: "task", workspacePath: "/p", target: CANVAS_TARGET }]);
  assert.ok(!document.body.querySelector(MENU_ITEM), "choosing it closes the menu");
});

test("a remote pane opens the canvas through the opener of the same remote session", async (t) => {
  const pane = await mountSidePane({ pane: remote, opener: remote, withTab: false });
  t.after(pane.unmount);
  await pane.toolsCards();
  await act(async () => pane.container.querySelector<HTMLElement>(LAUNCHER_ITEM)!.click());
  assert.deepEqual(pane.opened, [
    {
      taskId: "task",
      workspacePath: "/p",
      workspaceIdentity: "remote:ssh:a:/p",
      remoteSessionId: "s1",
      target: CANVAS_TARGET,
    },
  ]);
});

test("the + menu offers no canvas and the Tools card is disabled for another workspace or without a task", async () => {
  const cases: Array<{ label: string; pane: Scope; opener: Scope }> = [
    { label: "a local pane in a window whose opener serves a remote session at the same path", pane: local, opener: remote },
    { label: "a remote pane whose opener serves the local path", pane: remote, opener: local },
    { label: "another remote session", pane: remote, opener: { ...remote, remoteSessionId: "s2" } },
    { label: "another path", pane: local, opener: { ...local, workspacePath: "/q" } },
    { label: "no open task", pane: { ...local, taskId: null }, opener: local },
  ];
  for (const { label, pane: paneScope, opener } of cases) {
    const empty = await mountSidePane({ pane: paneScope, opener, withTab: false });
    try {
      // Booleans only: a failing assertion would otherwise inspect a whole JSDOM tree.
      assert.ok(
        empty.container.querySelector("[data-side-pane-open-tab-item]") !== null,
        `${label}: the launcher renders its other items`,
      );
      await empty.toolsCards();
      // The Tools landing always lists the card (specs/design-canvas.md, "Opening"), disabled with its reason.
      const card = empty.container.querySelector<HTMLButtonElement>(LAUNCHER_ITEM);
      assert.ok(card !== null && card.disabled, `${label}: the card is listed but disabled`);
      assert.ok(
        card.title === (paneScope.taskId ? "The design canvas needs the desktop app and this window's own task" : "Open a task to use the design canvas"),
        `${label}: the card says why`,
      );
      await act(async () => card.click());
      assert.equal(empty.opened.length, 0);
    } finally {
      await empty.unmount();
    }
    const withTab = await mountSidePane({ pane: paneScope, opener, withTab: true });
    try {
      const items = await withTab.openAddMenu();
      assert.ok(!items.some((candidate) => candidate.matches(MENU_ITEM)), `${label}: no + menu item`);
      assert.equal(withTab.opened.length, 0);
    } finally {
      await withTab.unmount();
    }
  }
});


test("New tab / Tools is reachable with an existing tab and Back preserves its selection", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  const items = await pane.openAddMenu();
  const tools = items.find((item) => item.dataset.sidePaneAddItem === "tools");
  assert.ok(tools);
  await act(async () => tools.click());
  assert.ok(pane.container.querySelector("[data-testid=workbench-tools-landing]"));
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(document.activeElement?.textContent, "Tools");
  assert.ok(pane.container.querySelector('[data-side-pane-tab-id="whiteboard:board"]'), "the actual tab remains registered");
  assert.deepEqual(pane.activated, [], "opening Tools does not change tab state");
  const back = [...pane.container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Back to tabs");
  assert.ok(back);
  await act(async () => back.click());
  assert.equal(pane.container.querySelector("[data-testid=workbench-tools-landing]"), null);
  assert.deepEqual(pane.activated, []);
});

test("selecting an existing tab dismisses the transient Tools page", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  const items = await pane.openAddMenu();
  await act(async () => items.find((item) => item.dataset.sidePaneAddItem === "tools")!.click());
  const tab = pane.container.querySelector<HTMLElement>('[data-side-pane-tab-id="whiteboard:board"]');
  assert.ok(tab);
  await act(async () => tab.click());
  assert.equal(pane.container.querySelector("[data-testid=workbench-tools-landing]"), null);
  assert.deepEqual(pane.activated, ["whiteboard:board"]);
});

test("Files and Side chat explain the workspace read-only restriction instead of offering no-ops", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: false, readOnlyReason: "This workspace is reconnecting" });
  t.after(pane.unmount);
  const files = pane.container.querySelector<HTMLButtonElement>('[data-side-pane-open-tab-item="files"]');
  assert.ok(files);
  assert.equal(files.disabled, true);
  assert.equal(files.title, "This workspace is reconnecting");
  await act(async () => files.click());
  const sideChat = pane.container.querySelector<HTMLButtonElement>('[data-side-pane-open-tab-item="selection-side-conversation"]');
  assert.ok(sideChat);
  assert.equal(sideChat.disabled, true);
  assert.equal(sideChat.title, "This workspace is reconnecting");
  await act(async () => sideChat.click());
  assert.deepEqual(pane.activated, []);
});

// specs/clean-pro-ui.md phase 4a and round 2: one header row (surface switcher + tab strip), split actions only in the labeled overflow menu.
test("the pane header is one row: the surface switcher names the active group, then one tab strip without icon-only split buttons", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  assert.equal(pane.container.querySelector('[data-testid="side-pane-title"]'), null, "no separate title row");
  const trigger = pane.container.querySelector<HTMLElement>('[data-testid="session-activity-trigger"]');
  assert.ok(trigger, "the switcher is in the strip");
  assert.match(trigger.textContent ?? "", /Canvases/u, "it names the active group (a whiteboard is a Canvases tab)");
  const strip = pane.container.querySelector('[role="tablist"]')?.closest('[role="toolbar"]');
  assert.ok(strip?.contains(trigger), "the switcher and the tabs share one header row");
  for (const testId of ["side-pane-split-right", "side-pane-split-down"]) {
    assert.equal(pane.container.querySelector(`[data-testid="${testId}"]`), null, `${testId} is not an icon button in the strip`);
  }
  assert.ok(pane.container.querySelector('[data-testid="side-pane-more-actions"]'), "the labeled overflow menu stays");
  assert.equal(pane.container.querySelectorAll('[role="tablist"]').length, 1, "one tab strip");
});

test("More pane actions lists Search tabs, Open a surface, Split right and Split down with labels and acts", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  const trigger = pane.container.querySelector<HTMLElement>('[data-testid="side-pane-more-actions"]');
  assert.ok(trigger);
  assert.equal(trigger.getAttribute("aria-label"), "More pane actions");
  await act(async () => void trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => (item.textContent ?? "").trim());
  assert.deepEqual(items, ["Search tabs", "Open a surface", "Split right", "Split down"]);
  await act(async () => document.body.querySelector<HTMLElement>('[data-testid="side-pane-menu-split-down"]')!.click());
  assert.deepEqual(pane.splits, ["vertical"]);
  await act(async () => void trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await act(async () => document.body.querySelector<HTMLElement>('[data-testid="side-pane-menu-open-surface"]')!.click());
  assert.ok(pane.container.querySelector("[data-testid=workbench-tools-landing]"), "Open a surface shows the landing");
  assert.equal(pane.container.querySelector("[data-testid=workbench-tools-landing] h2")?.textContent, "Tools");
});

test("the palette bridge runs every pane action", async (t) => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  assert.equal(hasSidePaneCommandTarget(), true, "a shown pane is the palette target");
  await act(async () => runSidePaneCommand("split-right"));
  await act(async () => runSidePaneCommand("split-down"));
  assert.deepEqual(pane.splits, ["horizontal", "vertical"]);
  await act(async () => runSidePaneCommand("open-surface"));
  assert.ok(pane.container.querySelector("[data-testid=workbench-tools-landing]"), "the palette opens the Open a surface list");
});

test("the palette target goes away with the pane", async () => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  assert.equal(hasSidePaneCommandTarget(), true);
  await pane.unmount();
  assert.equal(hasSidePaneCommandTarget(), false);
});

test("Search tabs opens the tab overview from the overflow menu and from the palette bridge", async (t) => {
  // cmdk scrolls the selected item into view; JSDOM has no layout.
  (testDom.window.HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => undefined;
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true });
  t.after(pane.unmount);
  const trigger = pane.container.querySelector<HTMLElement>('[data-testid="side-pane-more-actions"]')!;
  await act(async () => void trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await act(async () => document.body.querySelector<HTMLElement>('[data-testid="side-pane-menu-tab-overview"]')!.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  assert.ok(document.body.querySelector('[cmdk-input], input[placeholder]') !== null, "the overview's search field is open");
  await act(async () => void document.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await act(async () => runSidePaneCommand("tab-overview"));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  assert.ok(document.body.querySelector('[cmdk-input], input[placeholder]') !== null, "the palette entry opens it too");
});


test("switching workspace tools hides and restores the same saved whiteboard tab", async t => {
  const pane = await mountSidePane({ pane: local, opener: local, withTab: true, toolsEnabled: false });
  t.after(pane.unmount);
  const tab = () => pane.container.querySelector('[data-side-pane-tab-id="whiteboard:board"]');
  assert.equal(tab(), null);
  assert.equal(pane.container.querySelector('[data-side-pane-open-tab-item="whiteboard"]'), null);
  await pane.setToolsEnabled(true);
  assert.ok(tab());
  await pane.setToolsEnabled(false);
  assert.equal(tab(), null);
  await pane.setToolsEnabled(true);
  assert.ok(tab());
  assert.deepEqual(pane.activated, []);
});
