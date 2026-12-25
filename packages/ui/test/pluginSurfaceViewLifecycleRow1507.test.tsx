// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginSurfaceViewLifecycleRow1507.test.tsx
// Row 1507 (specs/plugin-surfaces.md, "Declared capabilities" and "Lifecycle"): the real
// `PluginSurfaceView` and `McpAppFrame` rendered in JSDOM with a fake Local Host plugin service and a
// fake artifact platform. The page talks over the bridge channel of its `<webview>`; the test checks
// declared and undeclared actions, the explicit draft handoff, keyboard-focusable controls, closing
// the page when the plugin is turned off (with `ui/resource-teardown` delivered before the webview
// is removed), reloading on a changed declaration, and teardown when the tab closes.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import type { PluginSurfaceCapability } from "@orvlet/shared/plugin-surfaces";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import type { PluginSurfaceArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PluginSurfaceView } from "../src/plugin-surfaces/PluginSurfaceView.js";
import { notifyPluginSurfacesChanged } from "../src/plugin-surfaces/pluginSurfaceLifecycle.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import {
  registerBaseWorkspaceServices,
  useRemoteWorkspaceSessionStore,
} from "../src/store/remoteWorkspaceSessionStore.js";

type Message = Record<string, unknown> & { id?: unknown; method?: string; result?: unknown; error?: { code: number; message: string } };
type BridgeElement = Element & { send?: (channel: string, json: string) => void; bridgeId?: number };

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 4; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("a plugin panel uses only its declared actions and is cleaned up on plugin changes and close", async () => {
  // The fake Local Host: one panel of one plugin, which the test turns off, on and re-declares.
  let enabled = true;
  let declared: PluginSurfaceCapability[] = ["storage", "suggest-messages"];
  const reads: unknown[] = [];
  const storage: unknown[] = [];
  let listings = 0;
  const pluginManagementService = {
    listPluginSurfaces: async () => {
      listings += 1;
      return {
        surfaces: enabled
          ? [{ pluginId: "counter@local", pluginName: "Counter", kind: "panel", id: "counter", title: "Counter", capabilities: declared }]
          : [],
      };
    },
    readPluginSurface: async (params: unknown) => {
      reads.push(params);
      if (!enabled) throw new Error("This plugin is not enabled.");
      return { html: "<title>Counter</title>", capabilities: declared };
    },
    pluginStorage: async (params: unknown) => {
      storage.push(params);
      return { ok: true };
    },
  };
  registerBaseWorkspaceServices({ pluginManagementService } as unknown as IServiceAccessor);
  const mounts: Array<{ serverName: string; resourceUri: string; html: string }> = [];
  const opened: string[] = [];
  const platform = {
    artifacts: {
      mountMcpApp: async (request: { serverName: string; resourceUri: string; html: string }) => {
        mounts.push(request);
        return { url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html` };
      },
    },
    openExternal: (url: string) => {
      opened.push(url);
    },
  } as unknown as IPlatformService;
  const drafts: unknown[] = [];
  const onDraft = (event: Event) => {
    drafts.push((event as CustomEvent).detail);
    event.preventDefault();
  };
  testDom.window.addEventListener("orvlet:start-suggested-task", onDraft);

  // Every <webview> the frame renders gets a `send` that records what Orvlet delivers to the page.
  const sent: Array<{ element: number; message: Message }> = [];
  let elements = 0;
  const webview = (): BridgeElement | null => {
    const element = doc.querySelector<HTMLElement>('[data-testid="mcp-app-webview"]') as BridgeElement | null;
    if (element && element.bridgeId === undefined) {
      const id = ++elements;
      element.bridgeId = id;
      element.send = (channel, json) => {
        assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
        sent.push({ element: id, message: JSON.parse(json) as Message });
      };
    }
    return element;
  };
  const pageSends = async (message: Record<string, unknown>) => {
    const element = webview();
    assert.ok(element, "the page is mounted");
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify({ jsonrpc: "2.0", ...message })] });
    await act(async () => {
      element.dispatchEvent(event);
    });
    await flush();
  };
  const reply = (element: number, id: number) => sent.find((entry) => entry.element === element && entry.message.id === id)?.message;
  const resultOf = (element: number, id: number): Record<string, unknown> => {
    const message = reply(element, id);
    assert.ok(message && typeof message.result === "object" && message.result !== null, JSON.stringify(message));
    return message.result as Record<string, unknown>;
  };
  const teardowns = (element: number) =>
    sent.filter((entry) => entry.element === element && entry.message.method === "ui/resource-teardown").length;
  const text = () => doc.body.textContent ?? "";

  const target: PluginSurfaceArtifactTarget = {
    kind: "plugin-surface",
    pluginId: "counter@local",
    pluginName: "Counter",
    surfaceKind: "panel",
    surfaceId: "counter",
    title: "Counter",
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/work", target });
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <PluginSurfaceView tab={tab} target={target} />
        </PlatformProvider>,
      ),
    );
    await flush();

    // Open: the Host's page and declaration, mounted under the plugin's own resource.
    assert.deepEqual(reads, [{ workspacePath: "/work", pluginId: "counter@local", kind: "panel", id: "counter" }]);
    assert.deepEqual(mounts.map(({ serverName, resourceUri, html }) => ({ serverName, resourceUri, html })), [
      { serverName: "plugin:counter@local", resourceUri: "ui://orvlet-plugin/counter%40local/panel/counter", html: "<title>Counter</title>" },
    ]);
    assert.match(text(), /Counter · from the plugin Counter/u);
    assert.match(
      text(),
      /Runs in a sandbox without network or file access\. It can only keep its own data and suggest messages\./u,
    );
    assert.ok(webview());

    // The bridge announces only the declared actions.
    await pageSends({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
    assert.deepEqual(resultOf(1, 1).hostCapabilities, {
      serverTools: {},
      serverResources: {},
      logging: {},
    });
    await pageSends({ method: "ui/notifications/initialized" });
    assert.deepEqual(sent.filter((entry) => entry.message.method === "ui/notifications/tool-input").length, 1);
    assert.equal(sent.some((entry) => entry.message.method === "ui/notifications/tool-result"), false, "a panel gets no tool result");

    // Storage goes to the Host for the tab's plugin and surface; the page cannot name another plugin.
    await pageSends({ id: 2, method: "tools/call", params: { name: "orvlet_storage_set", arguments: { key: "count", value: 2 } } });
    assert.deepEqual(storage, [
      { workspacePath: "/work", pluginId: "counter@local", surface: { kind: "panel", id: "counter" }, request: { op: "set", key: "count", value: 2 } },
    ]);
    await pageSends({ id: 3, method: "tools/call", params: { name: "orvlet_storage_get", arguments: { key: "count", pluginId: "other@local" } } });
    assert.equal(resultOf(1, 3).isError, true);
    await pageSends({ id: 4, method: "tools/call", params: { name: "Bash", arguments: { command: "id" } } });
    assert.equal(resultOf(1, 4).isError, true);
    assert.equal(storage.length, 1, "nothing else reached the Host");

    // Undeclared: opening a link is refused before any confirmation appears.
    await pageSends({ id: 5, method: "ui/open-link", params: { url: "https://example.com/" } });
    assert.deepEqual(reply(1, 5)?.error, { code: -32006, message: "The plugin did not declare open-links for this surface." });
    assert.equal(useConfirmDialogStore.getState().pendingRequest, undefined);
    assert.deepEqual(opened, []);

    // Declared: a suggested message is shown with explicit, keyboard-focusable controls; the draft
    // handoff opens a new task draft (never sent) in the same local workspace.
    await pageSends({ id: 6, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Plan the next sprint" }] } });
    const suggestion = doc.querySelector('[data-testid="mcp-app-suggestion"]');
    assert.ok(suggestion, "the suggestion is shown");
    assert.match(suggestion.textContent ?? "", /Suggested message: Plan the next sprint/u);
    const buttons = [...suggestion.querySelectorAll("button")];
    assert.deepEqual(buttons.map((button) => button.textContent?.trim() || button.getAttribute("aria-label")), [
      "Copy message",
      "Open as task draft",
      "Dismiss",
    ]);
    for (const button of buttons) {
      assert.equal(button.disabled, false);
      assert.ok(button.tabIndex >= 0, "reachable with the keyboard");
      button.focus();
      assert.equal(doc.activeElement, button, "takes keyboard focus");
    }
    assert.deepEqual(drafts, [], "nothing is sent or opened by the page itself");
    await act(async () => buttons[1]!.click());
    assert.deepEqual(drafts, [{ workspacePath: "/work", prompt: "Plan the next sprint", submit: false }]);
    assert.equal(doc.querySelector('[data-testid="mcp-app-suggestion"]'), null, "the handed-off suggestion is cleared");

    // The plugin is turned off: the page is told to tear down while its webview is still attached,
    // then removed, and the tab says why.
    enabled = false;
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.equal(teardowns(1), 1, "ui/resource-teardown reached the page before removal");
    assert.equal(doc.querySelector('[data-testid="mcp-app-webview"]'), null, "the webview is gone");
    assert.equal(doc.querySelector('[data-testid="plugin-surface-unavailable"]')?.textContent, "This plugin is not enabled.");

    // Turned on again with a wider declaration: the page loads again, with the new actions.
    enabled = true;
    declared = ["storage", "open-links", "suggest-messages"];
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.equal(reads.length, 2);
    assert.ok(webview());
    assert.equal(webview()?.bridgeId, 2, "a new webview");
    assert.match(text(), /It can only keep its own data, ask to open links and suggest messages\./u);
    await pageSends({ id: 1, method: "ui/initialize" });
    assert.deepEqual(resultOf(2, 1).hostCapabilities, {
      openLinks: {},
      serverTools: {},
      serverResources: {},
      logging: {},
    });
    // A declared link still asks first, naming the plugin.
    const linkReply = pageSends({ id: 2, method: "ui/open-link", params: { url: "https://example.com/docs" } });
    await flush();
    const pending = useConfirmDialogStore.getState().pendingRequest;
    assert.equal(pending?.title, "Open link from a plugin?");
    assert.match(pending?.description ?? "", /The plugin Counter wants to open https:\/\/example\.com\/docs/u);
    assert.deepEqual(opened, [], "nothing opens before the user agrees");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await linkReply;
    await flush();
    assert.deepEqual(opened, ["https://example.com/docs"]);

    // A narrower declaration reloads the page with it; an unchanged listing keeps the page.
    declared = ["storage"];
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.equal(teardowns(2), 1);
    assert.equal(reads.length, 3);
    assert.equal(webview()?.bridgeId, 3);
    assert.match(text(), /It can only keep its own data\./u);
    const listingsBefore = listings;
    await act(async () => notifyPluginSurfacesChanged());
    await flush();
    assert.equal(listings, listingsBefore + 1, "the tab asked the Host again");
    assert.equal(reads.length, 3, "same declaration: no reload");
    assert.equal(webview()?.bridgeId, 3);
  } finally {
    // Closing the tab tears the page down too.
    await act(async () => root.unmount());
    testDom.window.removeEventListener("orvlet:start-suggested-task", onDraft);
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  }
  assert.equal(teardowns(3), 1, "closing the tab delivered ui/resource-teardown");
});
