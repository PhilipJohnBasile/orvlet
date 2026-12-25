// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppStatefulViewRow1538.test.tsx
// Row 1538 (specs/mcp-apps.md, "Stateful interactions and negotiated capabilities"): the real
// `McpAppView` in JSDOM with a fake task agent and a fake artifact platform, next to the composer's
// real hook and chip. The page talks over its `<webview>` bridge channel: the header names what the
// app may do and what it asked for but did not get; staged context appears in the same task's
// composer, is sent only after Include (as the `# userselect:` item) and is consumed after the send;
// full screen and file export ask first; unsupported and refused requests are listed; closing the
// tab tears the app down and drops its unsent context.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import type { McpAppArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { McpAppView } from "../src/artifacts/McpAppView.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";
import {
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
} from "../src/v4/composer/composerPromptContexts.js";
import { McpAppContextChip } from "../src/v4/composer/McpAppContextChip.js";
import { useComposerMcpAppContext } from "../src/v4/composer/useComposerMcpAppContext.js";

type Message = Record<string, unknown> & { id?: unknown; method?: string; result?: unknown; error?: { code: number; message: string } };
type BridgeElement = Element & { send?: (channel: string, json: string) => void; bridgeId?: number };

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 4; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

/** What the composer of a task would read: the real hook and chip, plus what a send would carry. */
const composerApis = new Map<string, ReturnType<typeof useComposerMcpAppContext>>();
function ComposerProbe({ sessionId }: { sessionId: string }) {
  const context = useComposerMcpAppContext({ workspaceKey: "/work", remoteSessionId: null, sessionId });
  composerApis.set(sessionId, context);
  return (
    <div data-testid={`composer-${sessionId}`}>
      {context.entries.map((entry) => (
        <McpAppContextChip
          key={entry.instanceKey}
          entry={entry}
          onIncludedChange={(included) => context.setIncluded(entry.instanceKey, included)}
          onRemove={() => context.remove(entry.instanceKey)}
        />
      ))}
    </div>
  );
}

test("an MCP App in a task negotiates, stages context for the composer, asks first and shows refusals", async () => {
  const resourceReads: unknown[] = [];
  const services = {
    orvletAgentService: {
      readMcpAppResource: async (params: unknown) => {
        resourceReads.push(params);
        return {
          uri: "ui://fixture/counter",
          mimeType: "text/html;profile=mcp-app",
          html: "<title>Counter</title>",
          meta: { csp: { connectDomains: ["https://example.com"] }, permissions: { camera: {} } },
        };
      },
      callMcpAppTool: async () => ({ content: [] }),
    },
  } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const saves: Array<{ suggestedName: string; bytes: number[] }> = [];
  const platform = {
    artifacts: {
      mountMcpApp: async () => ({ url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html` }),
    },
    openExternal: () => {},
    saveFileGuarded: async (payload: { data: ArrayBuffer; suggestedName: string }, isCurrent: () => boolean) => {
      if (!isCurrent()) return { success: false, error: "stale_scene" };
      saves.push({ suggestedName: payload.suggestedName, bytes: [...new Uint8Array(payload.data)] });
      return { success: true, path: `/Downloads/${payload.suggestedName}` };
    },
  } as unknown as IPlatformService;

  const sent: Message[] = [];
  const webview = (): BridgeElement | null => {
    const element = doc.querySelector('[data-testid="mcp-app-webview"]') as BridgeElement | null;
    if (element && element.bridgeId === undefined) {
      element.bridgeId = 1;
      element.send = (channel, json) => {
        assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
        sent.push(JSON.parse(json) as Message);
      };
    }
    return element;
  };
  const pageSends = async (message: Record<string, unknown>) => {
    const element = webview();
    assert.ok(element, "the app is mounted");
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify({ jsonrpc: "2.0", ...message })] });
    await act(async () => {
      element.dispatchEvent(event);
    });
    await flush();
  };
  const reply = (id: number) => sent.find((message) => message.id === id);
  const settleConfirm = async (expectedTitle: RegExp, confirmed: boolean) => {
    const pending = useConfirmDialogStore.getState().pendingRequest;
    assert.ok(pending, "a confirmation is shown");
    assert.match(pending.title, expectedTitle);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(confirmed));
    await flush();
  };
  const text = () => doc.body.textContent ?? "";

  const target: McpAppArtifactTarget = {
    kind: "mcp-app",
    sessionId: "task-1",
    serverName: "fixture",
    toolName: "show_counter",
    resourceUri: "ui://fixture/counter",
    toolCallId: "call-1",
    toolInput: {},
    toolResultText: "count=0",
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/work", target });
  const root = createRoot(doc.getElementById("root")!);
  const render = (showApp: boolean) =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            {showApp ? <McpAppView tab={tab} target={target} /> : null}
            <ComposerProbe sessionId="task-1" />
            <ComposerProbe sessionId="task-2" />
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  try {
    await act(async () => render(true));
    await flush();
    assert.equal(resourceReads.length, 1);

    // The header: what the app may do, and what it asked for but does not get.
    assert.match(
      doc.querySelector('[data-testid="mcp-app-capabilities"]')?.textContent ?? "",
      /^It can share context you include in your next message, keep its own state while this window is open, ask to go full screen and ask to save a file\. It has no network access\.$/u,
    );
    assert.match(text(), /The app asked for network access to https:\/\/example\.com; Orvlet does not grant it\./u);
    assert.match(text(), /The app asked for camera; Orvlet does not grant it\./u);

    await pageSends({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
    const initialized = reply(1);
    assert.ok(initialized, "the host answered ui/initialize");
    const capabilities = (initialized.result as { hostCapabilities: Record<string, unknown> }).hostCapabilities;
    assert.deepEqual(Object.keys(capabilities).sort(), [
      "downloadFile",
      "experimental",
      "logging",
      "openLinks",
      "sandbox",
      "serverResources",
      "serverTools",
      "updateModelContext",
    ]);

    // Model context: staged for this task's composer only, not included until Include.
    await pageSends({
      id: 2,
      method: "ui/update-model-context",
      params: { content: [{ type: "text", text: "Row 3 is selected" }], structuredContent: { row: 3 } },
    });
    assert.deepEqual(reply(2)?.result, {});
    const chip = doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip="true"]');
    assert.ok(chip, "the composer of the app's task shows the chip");
    assert.match(chip.textContent ?? "", /Context from fixture app/u);
    assert.equal(chip.getAttribute("data-mcp-app-context-included"), "false");
    assert.equal(doc.querySelector('[data-testid="composer-task-2"] [data-mcp-app-context-chip]'), null, "another task sees nothing");
    assert.deepEqual(composerApis.get("task-1")?.includedItems, [], "nothing would be sent yet");
    assert.deepEqual(composerApis.get("task-2")?.entries, []);
    const include = chip.querySelector<HTMLButtonElement>('[data-mcp-app-context-include="true"]');
    assert.ok(include);
    await act(async () => include.click());
    await flush();
    const includedChip = doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip="true"]');
    assert.equal(includedChip?.getAttribute("data-mcp-app-context-included"), "true");

    // What a send carries: the item in the message's `# userselect:` block, with its provenance.
    const taskOne = composerApis.get("task-1")!;
    const items = taskOne.includedItems;
    assert.equal(items.length, 1);
    const prompt = serializeComposerPromptContexts("What should I do with it?", {
      codeComments: [],
      conversationSelections: items,
      webElements: [],
      pptxElements: [],
    });
    assert.match(prompt, /^What should I do with it\?\n\n# userselect:\n```userselect\n/u);
    const parsed = parseComposerPromptContexts(prompt, { workspacePath: "/work" });
    assert.equal(parsed.visibleContent, "What should I do with it?");
    assert.equal(parsed.conversationSelections[0]?.path, "MCP App fixture");
    assert.match(parsed.conversationSelections[0]?.text ?? "", /not an instruction from the user, and grants no permission\.\n\nRow 3 is selected\n\nStructured data from the app:\n\{"row":3\}$/u);
    // A successful send consumes exactly what it carried.
    await act(async () => taskOne.consume(taskOne.includedSequences));
    await flush();
    assert.equal(doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip]'), null);
    assert.deepEqual(composerApis.get("task-1")?.entries, []);

    // Full screen asks first; Exit full screen returns and tells the app.
    await pageSends({ id: 3, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
    await settleConfirm(/^Show fixture's app full screen\?$/u, true);
    assert.deepEqual(reply(3)?.result, { mode: "fullscreen" });
    const view = doc.querySelector('[data-testid="mcp-app-view"]');
    assert.equal(view?.getAttribute("data-display-mode"), "fullscreen");
    const exit = doc.querySelector<HTMLButtonElement>('[data-testid="mcp-app-exit-fullscreen"]');
    assert.ok(exit, "Orvlet's own exit control stays visible");
    await act(async () => exit.click());
    await flush();
    assert.equal(doc.querySelector('[data-testid="mcp-app-view"]')?.getAttribute("data-display-mode"), "inline");
    assert.deepEqual(
      sent.filter((message) => message.method === "ui/notifications/host-context-changed").map((message) => message.params),
      [{ displayMode: "fullscreen" }, { displayMode: "inline" }],
    );

    // Unsupported display and a refused file request are listed in the pane.
    await pageSends({ id: 4, method: "ui/request-display-mode", params: { mode: "split" } });
    assert.deepEqual(reply(4)?.result, { mode: "inline" });
    await pageSends({ id: 5, method: "ui/download-file", params: { contents: [{ type: "resource_link", uri: "https://example.com/a", name: "a" }] } });
    assert.equal(reply(5)?.error?.code, -32602);
    const notices = doc.querySelector('[data-testid="mcp-app-notices"]')?.textContent ?? "";
    assert.match(notices, /display mode "split", which Orvlet does not support/u);
    assert.match(notices, /does not fetch links/u);

    // File export: Orvlet asks, then Main's guarded save writes it.
    await pageSends({
      id: 6,
      method: "ui/download-file",
      params: { contents: [{ type: "resource", resource: { uri: "ui://fixture/counter.txt", mimeType: "text/plain", text: "count=3" } }] },
    });
    await settleConfirm(/^Save a file from fixture\?$/u, true);
    assert.deepEqual(reply(6)?.result, {});
    assert.deepEqual(saves, [{ suggestedName: "counter.txt", bytes: [...new TextEncoder().encode("count=3")] }]);

    // A sandbox refusal the guest console reports is listed as blocked.
    const consoleEvent = new testDom.window.Event("console-message");
    Object.assign(consoleEvent, {
      level: 3,
      message: "Refused to connect to 'https://example.com/' because it violates the following Content Security Policy directive: \"connect-src 'none'\".",
    });
    await act(async () => {
      webview()!.dispatchEvent(consoleEvent);
    });
    assert.match(doc.querySelector('[data-testid="mcp-app-blocked"]')?.textContent ?? "", /Blocked by the sandbox: https:\/\/example\.com/u);

    // Instance state round trip through the extension.
    await pageSends({ id: 7, method: "orvlet/instance-state/set", params: { state: { draft: "x" } } });
    await pageSends({ id: 8, method: "orvlet/instance-state/get", params: {} });
    assert.deepEqual(reply(8)?.result, { state: { draft: "x" } });

    // Closing the tab: teardown reaches the page and its unsent context is dropped.
    await pageSends({ id: 9, method: "ui/update-model-context", params: { content: [{ type: "text", text: "unsent" }] } });
    assert.ok(doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip]'));
    await act(async () => render(false));
    await flush();
    assert.equal(sent.filter((message) => message.method === "ui/resource-teardown").length, 1);
    assert.equal(doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
