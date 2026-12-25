// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppInlinePanelRow1621.test.tsx
// Row 1621, specs/mcp-apps.md "Inline in the chat and in the panel, one live page": an app opened in
// the panel is rendered once by the window's app layer; Show in chat and Move to panel only change
// where its frame is placed, so the resource is read once, mounted once and the same <webview>
// element stays in the document; the tool row shows the inline slot; closing the tab ends the page;
// a slot that is hidden, inert or scrolled away hides the frame; clipping follows the scroller.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { OpenMcpAppAction } from "../src/artifacts/ArtifactToolActions.js";
import type { McpAppArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { McpAppLiveLayer } from "../src/artifacts/McpAppLiveLayer.js";
import { McpAppPanelView } from "../src/artifacts/McpAppPanelView.js";
import { measureSlot, mcpAppLiveLayer } from "../src/artifacts/mcpAppLiveInstances.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 3; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
const click = async (selector: string) => {
  const element = doc.querySelector(selector) as unknown as { click(): void } | null;
  assert.ok(element, `${selector} exists`);
  await act(async () => element.click());
  await flush();
};

test("Show in chat and Move to panel keep one live page; closing the tab ends it", async () => {
  mcpAppLiveLayer.reset();
  const reads: string[] = [];
  const mounts: string[] = [];
  const services = {
    fileService: {},
    orvletAgentService: {
      readMcpAppResource: async (params: { uri: string }) => {
        reads.push(params.uri);
        return { uri: params.uri, mimeType: "text/html;profile=mcp-app", html: "<p>app</p>", meta: {} };
      },
      callMcpAppTool: async () => ({ content: [] }),
    },
  } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const platform = {
    artifacts: {
      mountMcpApp: async (params: { resourceUri: string }) => {
        mounts.push(params.resourceUri);
        return { url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html` };
      },
    },
    openExternal: () => {},
  } as unknown as IPlatformService;
  const target: McpAppArtifactTarget = {
    kind: "mcp-app",
    sessionId: "task-1",
    serverName: "board",
    toolName: "open_board",
    resourceUri: "ui://board/app",
    toolCallId: "call-7",
    toolInput: {},
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/tmp/row1621-inline", target });
  const raw = { display: { kind: "mcp_tool", serverName: "board", toolName: "open_board", appResourceUri: "ui://board/app" } };
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  const render = (withTab: boolean) =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <ArtifactOpenerProvider available taskId="task-1" workspacePath="/tmp/row1621-inline" onOpen={() => {}}>
              <div data-testid="conversation">
                <OpenMcpAppAction toolCallId="call-7" raw={raw} input={{}} output="ok" failed={false} finished />
              </div>
              <div data-testid="side-pane">{withTab ? <McpAppPanelView tab={tab} target={target} /> : null}</div>
              <McpAppLiveLayer workspaceKey={tab.workspaceKey} />
            </ArtifactOpenerProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  try {
    await act(async () => render(true));
    await flush();
    const webview = doc.querySelector('[data-testid="mcp-app-webview"]');
    assert.ok(webview, "the page is mounted");
    assert.ok(!doc.querySelector('[data-testid="side-pane"]')!.contains(webview), "the page lives in the app layer, not in the pane");
    assert.ok(doc.querySelector('[data-testid="side-pane"] [data-testid="mcp-app-slot-panel"]'), "the pane holds a slot");
    assert.equal(doc.querySelector('[data-testid="mcp-app-live-frame"]')!.getAttribute("data-placement"), "panel");
    assert.equal(doc.querySelector('[data-testid="conversation"] [data-testid="mcp-app-slot-inline"]'), null);

    await click('[data-testid="mcp-app-show-in-chat"]');
    assert.equal(doc.querySelector('[data-testid="mcp-app-live-frame"]')!.getAttribute("data-placement"), "inline");
    assert.ok(doc.querySelector('[data-testid="conversation"] [data-testid="mcp-app-slot-inline"]'), "the tool row shows the inline slot");
    assert.ok(doc.querySelector('[data-testid="mcp-app-panel-inline-notice"]'), "the pane says the app is shown in the chat");
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), webview, "the same <webview> element: no reload");

    await click('[data-testid="mcp-app-panel-move-back"]');
    assert.equal(doc.querySelector('[data-testid="mcp-app-live-frame"]')!.getAttribute("data-placement"), "panel");
    assert.equal(doc.querySelector('[data-testid="conversation"] [data-testid="mcp-app-slot-inline"]'), null);
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), webview, "still the same <webview> element");
    await click('[data-testid="mcp-app-show-in-chat"]');
    await click('[data-testid="mcp-app-move-to-panel"]');
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), webview);
    assert.deepEqual(reads, ["ui://board/app"], "the resource was read once");
    assert.deepEqual(mounts, ["ui://board/app"], "the app was mounted once");

    // Closing the tab (its panel view unmounts) ends the page.
    await act(async () => render(false));
    await flush();
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), null, "closing the tab ends the page");
    assert.equal(mcpAppLiveLayer.getSnapshot().instances.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    mcpAppLiveLayer.reset();
  }
});

test("slot geometry: hidden when missing, inert or invisible; clipped to clipping ancestors and the viewport", () => {
  const view = {
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: (element: Element) =>
      ({ overflow: (element as HTMLElement).dataset.clip ? "auto" : "visible", overflowX: "visible", overflowY: "visible" }) as CSSStyleDeclaration,
  };
  assert.equal(measureSlot(null, view).visible, false);
  const scroller = doc.createElement("div");
  scroller.dataset.clip = "1";
  const slot = doc.createElement("div");
  scroller.appendChild(slot);
  doc.body.appendChild(scroller);
  const rect = (top: number, left: number, width: number, height: number) =>
    ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
  scroller.getBoundingClientRect = () => rect(100, 0, 600, 300);
  // The slot's top part is scrolled above the scroller's visible area.
  slot.getBoundingClientRect = () => rect(50, 20, 500, 420);
  const geometry = measureSlot(slot, view);
  assert.equal(geometry.visible, true);
  assert.deepEqual({ top: geometry.top, left: geometry.left, width: geometry.width, height: geometry.height }, { top: 50, left: 20, width: 500, height: 420 });
  assert.deepEqual(geometry.clip, { top: 50, right: 0, bottom: 70, left: 0 });
  // Scrolled out of view entirely.
  slot.getBoundingClientRect = () => rect(500, 20, 500, 420);
  assert.equal(measureSlot(slot, view).visible, false);
  // Inside a collapsed (inert) pane.
  slot.getBoundingClientRect = () => rect(150, 20, 500, 100);
  scroller.setAttribute("inert", "");
  assert.equal(measureSlot(slot, view).visible, false);
  scroller.removeAttribute("inert");
  assert.equal(measureSlot(slot, view).visible, true);
  scroller.remove();
  assert.equal(measureSlot(slot, view).visible, false, "a detached slot hides the frame");
});
