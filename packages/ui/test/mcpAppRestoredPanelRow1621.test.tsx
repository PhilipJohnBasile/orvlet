// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppRestoredPanelRow1621.test.tsx
// Row 1621, specs/mcp-apps.md "Panel retention across a relaunch": the real McpAppView shows a
// panel restored after a relaunch closed — no resource read, no mount, no page — and names the
// bound document; only Reopen app starts it, through the same opener the tool row uses, which
// drops the restored flag on the same tab.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import type { McpAppArtifactTarget, OpenArtifactRequest } from "../src/artifacts/artifactSidePaneTab.js";
import { McpAppPanelView as McpAppView } from "../src/artifacts/McpAppPanelView.js";
// The open page is rendered by the window's app layer and placed over the panel's slot.
import { McpAppLiveLayer } from "../src/artifacts/McpAppLiveLayer.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 3; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("a restored panel runs nothing until Reopen app, then mounts through the normal open path", async () => {
  const reads: string[] = [];
  const mounts: string[] = [];
  const opened: OpenArtifactRequest[] = [];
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
    serverName: "coedit",
    toolName: "open_board",
    resourceUri: "ui://coedit/board",
    toolCallId: "call-1",
    toolInput: {},
    structuredContentJson: JSON.stringify({ orvletDocument: { path: "board.md" } }),
    restoredAfterRelaunch: true,
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/tmp/row1621-workspace", target });
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  let current = target;
  const render = () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <ArtifactOpenerProvider
              available
              taskId="task-1"
              workspacePath="/tmp/row1621-workspace"
              onOpen={(request) => {
                opened.push(request);
                if (request.target.kind === "mcp-app") current = request.target;
                render();
              }}
            >
              <McpAppView tab={tab} target={current} />
              <McpAppLiveLayer workspaceKey={tab.workspaceKey} />
            </ArtifactOpenerProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  try {
    await act(async () => render());
    await flush();
    const gate = doc.querySelector('[data-testid="mcp-app-restored"]');
    assert.ok(gate, "the restored panel is shown closed");
    assert.match(gate.textContent ?? "", /App from MCP server coedit/u);
    assert.match(gate.textContent ?? "", /This panel was open before Orvlet restarted\. Its page has not run since then/u);
    assert.match(gate.textContent ?? "", /Reopening it reads board\.md from the workspace again\./u);
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), null, "no page");
    assert.deepEqual(reads, [], "no resource read before Reopen app");
    assert.deepEqual(mounts, [], "no mount before Reopen app");

    const reopen = doc.querySelector('[data-testid="mcp-app-reopen"]') as unknown as { click(): void };
    await act(async () => reopen.click());
    await flush();
    assert.equal(opened.length, 1, "Reopen app goes through the window's artifact opener");
    assert.equal(opened[0]!.taskId, "task-1");
    assert.equal(opened[0]!.target.kind, "mcp-app");
    assert.equal((opened[0]!.target as McpAppArtifactTarget).restoredAfterRelaunch, undefined, "the flag is dropped");
    assert.equal((opened[0]!.target as McpAppArtifactTarget).toolCallId, "call-1", "the same tool result");
    assert.equal(doc.querySelector('[data-testid="mcp-app-restored"]'), null);
    assert.deepEqual(reads, ["ui://coedit/board"], "the resource is read once, on Reopen app");
    assert.deepEqual(mounts, ["ui://coedit/board"]);
    assert.ok(doc.querySelector('[data-testid="mcp-app-webview"]'), "the page is mounted");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
