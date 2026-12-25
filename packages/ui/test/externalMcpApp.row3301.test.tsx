// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import { McpAppView } from "../src/artifacts/McpAppView.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import { mcpAppPanelsOfScope } from "../src/artifacts/mcpAppPanelStore.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";

test("the external view binds a separate origin, carries the live handle and omits persistence and native capabilities", async (t) => {
  const doc = testDom.window.document;
  const serverName = "charts";
  const externalAppId = "acp_" + "1".repeat(32);
  const workspacePath = "/project";
  const sessionId = "task";
  const target = {
    kind: "mcp-app" as const, sessionId, externalAppId, serverName, toolName: "show",
    resourceUri: "ui://chart/main", toolCallId: "call", structuredContentJson: '{"points":3}',
  };
  const tab = createArtifactSidePaneTab({ taskId: sessionId, workspacePath, target });
  assert.deepEqual(mcpAppPanelsOfScope({ tabs: [tab], activeTabId: tab.id },
    { ownerTaskId: sessionId, workspaceKey: workspacePath }), []);
  const read = t.mock.fn(async ({ uri }: { uri: string }) => ({
    uri, mimeType: "text/html;profile=mcp-app", html: "<h1>Chart</h1>", meta: {},
  }));
  const call = t.mock.fn(async (_request: unknown) => ({ content: [{ type: "text", text: "updated" }] }));
  const mount = t.mock.fn(async (_request: unknown) => ({
    url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html`,
  }));
  const services = { orvletAgentService: { readMcpAppResource: read, callMcpAppTool: call } } as unknown as IServiceAccessor;
  const platform = { artifacts: { mountMcpApp: mount } } as unknown as IPlatformService;
  registerBaseWorkspaceServices(services);
  const root = createRoot(doc.getElementById("root")!);
  t.after(async () => act(async () => root.unmount()));
  await act(async () => root.render(
    <PlatformProvider platform={platform}><ServiceProvider services={services}><TabStoreProvider>
      <McpAppView tab={tab} target={target} />
    </TabStoreProvider></ServiceProvider></PlatformProvider>,
  ));
  const owner = { workspacePath, sessionId, serverName, externalAppId };
  assert.deepEqual(read.mock.calls[0]?.arguments[0], { ...owner, uri: target.resourceUri });
  assert.deepEqual(mount.mock.calls[0]?.arguments[0], {
    workspaceKey: workspacePath, serverName: `${externalAppId}:${serverName}`,
    resourceUri: target.resourceUri, html: "<h1>Chart</h1>",
  });
  assert.match(doc.body.textContent ?? "", /Each external tool call requires your approval/u);
  const element = doc.querySelector('[data-testid="mcp-app-webview"]') as (Element & {
    send: (channel: string, json: string) => void;
  }) | null;
  assert.ok(element);
  const sent: { id?: number; method?: string; result?: unknown; params?: unknown }[] = [];
  element.send = (channel, json) => {
    assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
    sent.push(JSON.parse(json));
  };
  async function send(message: Record<string, unknown>) {
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify({ jsonrpc: "2.0", ...message })] });
    await act(async () => { element!.dispatchEvent(event); });
  }
  await send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
  const initialized = sent.find((entry) => entry.id === 1);
  assert.ok(initialized?.result);
  const { hostCapabilities } = initialized.result as { hostCapabilities: Record<string, unknown> };
  assert.ok(hostCapabilities.serverTools && hostCapabilities.serverResources);
  assert.equal(hostCapabilities.sampling, undefined);
  assert.equal(hostCapabilities.modelContext, undefined);
  await send({ method: "ui/notifications/initialized", params: {} });
  assert.deepEqual(sent.find((entry) => entry.method === "ui/notifications/tool-result")?.params,
    { content: [], structuredContent: { points: 3 } });
  await send({ id: 2, method: "resources/read", params: { uri: "ui://chart/detail" } });
  assert.deepEqual(read.mock.calls.at(-1)?.arguments[0], { ...owner, uri: "ui://chart/detail" });
  await send({ id: 3, method: "tools/call", params: { name: "refresh", arguments: { n: 4 } } });
  assert.deepEqual(call.mock.calls[0]?.arguments[0], { ...owner, toolName: "refresh", arguments: { n: 4 } });
  assert.deepEqual(sent.find((entry) => entry.id === 3)?.result, { content: [{ type: "text", text: "updated" }] });
});
