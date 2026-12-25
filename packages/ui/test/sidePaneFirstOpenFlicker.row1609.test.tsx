// Row 1609 (specs/editor-workspace.md): the first time the side pane opens —
// including Chat -> Code, which opens it — its content must be in the first
// painted frame. Latching "has rendered" from a passive effect paints one
// empty bg-background frame inside the pane, then pops the tabs in.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneFirstOpenFlicker.row1609.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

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
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
const { ResizablePanelGroup } = await import("../src/components/ui/resizable.js");

const noop = () => {};
const tab = {
  id: "whiteboard:board",
  type: "whiteboard",
  boardId: "board",
  title: "Board",
  ownerTaskId: "task",
  workspaceKey: "/p",
};

const toolsEnabledServices = { settingService: { get: async () => ({ experimentalWorkspaceTools: true }) } };

function sidePaneProps(isVisible: boolean) {
  return {
    services: {},
    isDesktop: true,
    isVisible,
    sidePaneState: { tabs: [tab], activeTabId: tab.id },
    recentClosedSidePaneTabs: [],
    isBrowserOpen: false,
    workspaceAbsPath: "/p",
    activeTaskId: "task",
    sidePaneOwnerId: "task",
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
    onActivateTab: noop,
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
    onOpenSelectionSideConversation: noop,
    onOpenBrowserUrl: noop,
    onOpenCodeViewer: noop,
    onOpenSubagentSession: noop,
    onOpenFiles: noop,
    onRefreshGit: noop,
    onBrowserNavigationRequestHandled: noop,
    onBrowserUrlChange: noop,
    onBrowserPageMetadataChange: noop,
    onSelectGitSource: noop,
  } as unknown as React.ComponentProps<typeof AnimatedSidePanePanel>;
}

test("the first open paints the pane content in its first frame (row 1609)", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  // A parent layout effect inspects the committed DOM after the child's
  // layout effects but before passive effects run — i.e. what the first
  // painted frame contains.
  const frames: boolean[] = [];
  function Harness({ isVisible }: { isVisible: boolean }) {
    React.useLayoutEffect(() => {
      frames.push(container.querySelector("[data-side-pane-tab-id]") !== null);
    });
    return (
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={toolsEnabledServices as never}>
         <TabStoreProvider>
          <OrvletIntlProvider>
            <ResizablePanelGroup layoutId="row1609-first-open" orientation="horizontal">
              <AnimatedSidePanePanel {...sidePaneProps(isVisible)} />
            </ResizablePanelGroup>
          </OrvletIntlProvider>
         </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>
    );
  }
  try {
    await act(async () => root.render(<Harness isVisible={false} />));
    assert.equal(
      container.querySelector("[data-side-pane-tab-id]"),
      null,
      "a never-opened pane has not mounted its tabs yet",
    );
    frames.length = 0;
    act(() => root.render(<Harness isVisible />));
    assert.ok(frames.length > 0, "the opening render committed");
    assert.equal(
      frames[0],
      true,
      "the first painted frame of the first open already contains the tab content (no empty-frame pop-in)",
    );
    assert.ok(
      container.querySelector("[data-side-pane-tab-id]") !== null,
      "the tab content stays mounted after opening",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("as the Code view's main surface the pane appears without an opacity fade (row 1609)", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (isVisible: boolean, fadeVisibility: boolean) =>
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={toolsEnabledServices as never}>
          <OrvletIntlProvider>
            <ResizablePanelGroup layoutId="row1609-no-fade" orientation="horizontal">
              <AnimatedSidePanePanel {...sidePaneProps(isVisible)} panelElementRef={elementRef} fadeVisibility={fadeVisibility} />
            </ResizablePanelGroup>
          </OrvletIntlProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  const elementRef = createRef<HTMLDivElement>();
  // ResizablePanel puts the pane's className on the element that carries the pane content.
  const panel = () =>
    [elementRef.current, ...Array.from(container.querySelectorAll<HTMLElement>("[class*='overflow-hidden']"))].find(
      (element) => element && /\bopacity-(?:0|100)\b/u.test(element.className),
    ) ?? null;
  try {
    await act(async () => render(false, false));
    act(() => render(true, false));
    const code = panel()!.className;
    assert.match(code, /\bopacity-100\b/u);
    assert.match(code, /\btransition-none\b/u, "Chat -> Code shows the pane at full opacity in its first frame");
    assert.doesNotMatch(code, /\btransition-opacity\b/u);
    await act(async () => render(true, true));
    assert.match(panel()!.className, /\btransition-opacity\b/u, "the side pane next to Chat keeps its fade");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
