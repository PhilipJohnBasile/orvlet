// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppDocumentCoeditLiveRow1621.test.tsx
// Row 1621 live loop (specs/mcp-apps.md, "Document co-editing from a side panel"): the real
// `McpAppView` pane hosts the actual fixture page (tests/fixtures/mcp-app-document-coedit-row1621.html,
// executed in its own JSDOM window) against the real file service on a temporary workspace. Only
// the Electron-only preload hop (packages/desktop/src/preload/artifactMcpAppBridge.ts) is replaced
// by a shim relaying the same JSON-RPC strings; Main's artifact mount and the CLI's MCP connection
// are Electron/CLI legs not run here. The loop: agent-created document -> fixture reads it ->
// user saves an edit (hash-guarded editor write) -> stale proposal refused, fixture rereads ->
// retargeted proposal on the same stable id approved -> selection staged for chat -> tools/call
// routed, sampling refused -> close/reopen retains binding and instance state.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import { createFileService } from "../../services/src/file/fileService.ts";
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

type Rpc = Record<string, unknown> & {
  id?: unknown;
  method?: string;
  result?: unknown;
  error?: { code: number };
};
type BridgeElement = Element & {
  send?: (channel: string, json: string) => void;
  bridgeWired?: true;
};

const doc = testDom.window.document;
const flush = async () => {
  for (let index = 0; index < 3; index++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!predicate() && Date.now() < deadline) await flush();
  assert.ok(predicate(), what);
}

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "tests",
  "fixtures",
  "mcp-app-document-coedit-row1621.html",
);
const REL_PATH = "notes/checklist.md";

test("live co-edit loop through the real McpAppView host, fixture page and file service", async () => {
  const fixtureHtml = await readFile(FIXTURE, "utf8");
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "orvlet-coedit1621-")));
  const absPath = join(rootPath, "notes", "checklist.md");
  await mkdir(join(rootPath, "notes"));
  // Agent-creates: the document the agent's tool wrote into the workspace before opening the app.
  await writeFile(absPath, "# List\n- [ ] milk\n- [ ] eggs\n");

  const fileService = createFileService();
  const toolCalls: Array<Record<string, unknown>> = [];
  const services = {
    fileService,
    orvletAgentService: {
      readMcpAppResource: async () => ({
        uri: "ui://fixture/checklist",
        mimeType: "text/html;profile=mcp-app",
        html: fixtureHtml,
        meta: {},
      }),
      callMcpAppTool: async (params: Record<string, unknown>) => {
        toolCalls.push(params);
        return { content: [{ type: "text", text: "tool ran" }] };
      },
    },
  } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const platform = {
    artifacts: {
      mountMcpApp: async () => ({
        url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html`,
      }),
    },
    openExternal: () => {},
  } as unknown as IPlatformService;

  // --- Preload shim: relay JSON-RPC between the fixture window and the pane's webview channel. ---
  const toApp: Rpc[] = [];
  let appDom: JSDOM | null = null;
  const queuedToApp: Rpc[] = [];
  const deliverToApp = (message: Rpc) => {
    toApp.push(message);
    if (!appDom) queuedToApp.push(message);
    else appDom.window.dispatchEvent(new appDom.window.MessageEvent("message", { data: message }));
  };
  const webview = (): BridgeElement | null => {
    const element = doc.querySelector('[data-testid="mcp-app-webview"]') as BridgeElement | null;
    if (element && !element.bridgeWired) {
      element.bridgeWired = true;
      element.send = (channel, json) => {
        assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
        deliverToApp(JSON.parse(json) as Rpc);
      };
    }
    return element;
  };
  const pageSendsRaw = (data: unknown) => {
    const element = webview();
    assert.ok(element, "the app webview is mounted");
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify(data)] });
    element.dispatchEvent(event);
  };
  const startFixture = () => {
    assert.ok(webview(), "webview exists before the fixture page starts");
    const dom = new JSDOM(fixtureHtml, {
      runScripts: "dangerously",
      url: "https://mcp-app.invalid/app.html",
      beforeParse(window) {
        Object.defineProperty(window, "parent", {
          value: { postMessage: (data: unknown) => pageSendsRaw(data) },
          configurable: true,
        });
      },
    });
    appDom = dom;
    for (const message of queuedToApp.splice(0)) {
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));
    }
    return dom;
  };
  const appDoc = () => appDom!.window.document;
  const appStatus = () => appDoc().getElementById("status")?.textContent ?? "";
  const clickApp = async (id: string) => {
    const button = appDoc().getElementById(id) as unknown as { disabled: boolean; click(): void };
    assert.equal(button.disabled, false, `#${id} is enabled`);
    await act(async () => button.click());
    await flush();
  };
  const settleConfirm = async (title: RegExp, confirmed: boolean) => {
    await waitFor(
      () => Boolean(useConfirmDialogStore.getState().pendingRequest),
      "a confirmation is shown",
    );
    const pending = useConfirmDialogStore.getState().pendingRequest!;
    assert.match(pending.title, title);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(confirmed));
    await flush();
  };

  const composerApis = new Map<string, ReturnType<typeof useComposerMcpAppContext>>();
  function ComposerProbe({ sessionId }: { sessionId: string }) {
    const context = useComposerMcpAppContext({
      workspaceKey: rootPath,
      remoteSessionId: null,
      sessionId,
    });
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

  const target: McpAppArtifactTarget = {
    kind: "mcp-app",
    sessionId: "task-1",
    serverName: "fixture",
    toolName: "open_checklist",
    resourceUri: "ui://fixture/checklist",
    toolCallId: "call-1",
    toolInput: {},
    toolResultText: "checklist ready",
    structuredContentJson: JSON.stringify({ orvletDocument: { path: REL_PATH } }),
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: rootPath, target });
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
    await waitFor(() => Boolean(webview()), "the pane mounted the app webview");
    assert.match(
      doc.querySelector('[data-testid="mcp-app-capabilities"]')?.textContent ?? "",
      /read notes\/checklist\.md and ask you to apply edits to it, undo or redo a saved change, or export it \(nothing changes without your approval\)/u,
    );

    startFixture();
    await waitFor(() => appStatus() !== "Starting…", "fixture finished its first load");
    assert.equal(appStatus(), "Bound to notes/checklist.md. First open item: - [ ] milk");

    // User-edits: the editor's own hash-guarded save through the real file service.
    const before = await fileService.readWorkspaceTextFile({
      workspaceRoot: rootPath,
      path: absPath,
    });
    assert.equal(before.status, "ok");
    assert.ok(before.status === "ok");
    const userText = "# List\n- [ ] oat milk\n- [ ] eggs\n- [ ] bread\n";
    const userSave = await fileService.writeWorkspaceTextFile({
      workspaceRoot: rootPath,
      path: absPath,
      content: userText,
      expectedSha256: before.version.sha256,
    });
    assert.equal(userSave.status, "saved");

    // The fixture's proposal is now stale: refused before any prompt; it rereads the user version.
    await clickApp("check");
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] oat milk",
      "fixture reread after the stale refusal",
    );
    assert.ok(
      !useConfirmDialogStore.getState().pendingRequest,
      "no prompt was shown for the stale proposal",
    );
    assert.equal(await readFile(absPath, "utf8"), userText, "the stale proposal wrote nothing");

    // Agent-retargets: same stable id, fresh base and anchor; approved in the real dialog.
    await clickApp("check");
    await settleConfirm(/Apply edits from fixture to notes\/checklist\.md\?/u, true);
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] eggs",
      "fixture reloaded after the applied edit",
    );
    assert.equal(
      await readFile(absPath, "utf8"),
      "# List\n- [x] oat milk\n- [ ] eggs\n- [ ] bread\n",
      "only the retargeted line changed; the user's edits are preserved",
    );

    // Selection-to-chat: staged for this task's composer only, sent only after Include.
    await clickApp("share");
    await waitFor(
      () => appStatus() === "Shared with chat: - [ ] eggs",
      "fixture shared its selection",
    );
    const chip = doc.querySelector(
      '[data-testid="composer-task-1"] [data-mcp-app-context-chip="true"]',
    );
    assert.ok(chip, "the app's task composer shows the chip");
    assert.equal(
      doc.querySelector('[data-testid="composer-task-2"] [data-mcp-app-context-chip]'),
      null,
      "another task sees nothing",
    );
    assert.deepEqual(composerApis.get("task-1")?.includedItems, []);
    const include = chip.querySelector<HTMLButtonElement>('[data-mcp-app-context-include="true"]');
    assert.ok(include);
    await act(async () => include.click());
    await flush();
    const taskOne = composerApis.get("task-1")!;
    const prompt = serializeComposerPromptContexts("What about this item?", {
      codeComments: [],
      conversationSelections: taskOne.includedItems,
      webElements: [],
      pptxElements: [],
    });
    const parsed = parseComposerPromptContexts(prompt, { workspacePath: rootPath });
    assert.match(
      parsed.conversationSelections[0]?.text ?? "",
      /Selected checklist item: - \[ \] eggs/u,
    );
    await act(async () => taskOne.consume(taskOne.includedSequences));
    await flush();
    assert.equal(
      doc.querySelector('[data-testid="composer-task-1"] [data-mcp-app-context-chip]'),
      null,
      "consumed after the send",
    );

    // Page-registered tools and sampling, driven as page-originated bridge requests.
    await act(async () =>
      pageSendsRaw({
        jsonrpc: "2.0",
        id: 900,
        method: "tools/call",
        params: { name: "open_checklist", arguments: {} },
      }),
    );
    await waitFor(() => toApp.some((message) => message.id === 900), "tools/call answered");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0]!.serverName, "fixture");
    await act(async () =>
      pageSendsRaw({ jsonrpc: "2.0", id: 901, method: "sampling/createMessage", params: {} }),
    );
    await waitFor(() => toApp.some((message) => message.id === 901), "sampling answered");
    assert.equal(
      toApp.find((message) => message.id === 901)?.error?.code,
      -32601,
      "sampling is not announced and stays unknown",
    );

    // Inline/panel retention: instance state and the binding survive close/reopen in this window.
    await act(async () =>
      pageSendsRaw({
        jsonrpc: "2.0",
        id: 902,
        method: "orvlet/instance-state/set",
        params: { state: { seen: "eggs" } },
      }),
    );
    await waitFor(() => toApp.some((message) => message.id === 902), "instance state stored");
    await act(async () => render(false));
    await flush();
    assert.equal(toApp.filter((message) => message.method === "ui/resource-teardown").length, 1);
    appDom!.window.close();
    appDom = null;
    await act(async () => render(true));
    await waitFor(() => Boolean(webview()), "the pane remounted");
    startFixture();
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] eggs",
      "reopened fixture is bound again",
    );
    await act(async () =>
      pageSendsRaw({ jsonrpc: "2.0", id: 903, method: "orvlet/instance-state/get", params: {} }),
    );
    await waitFor(
      () => toApp.some((message) => message.id === 903),
      "instance state read after reopen",
    );
    assert.deepEqual(toApp.find((message) => message.id === 903)?.result, {
      state: { seen: "eggs" },
    });
    assert.equal(
      await readFile(absPath, "utf8"),
      "# List\n- [x] oat milk\n- [ ] eggs\n- [ ] bread\n",
    );
  } finally {
    appDom?.window.close();
    await act(async () => root.unmount());
    await fileService.disposeAllAndWait?.().catch(() => undefined);
    await rm(rootPath, { recursive: true, force: true });
  }
});

test("shared undo across the agent/user boundary and guarded export, through the real host path", async () => {
  const fixtureHtml = await readFile(FIXTURE, "utf8");
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "orvlet-coedit1621-undo-")));
  const absPath = join(rootPath, "notes", "checklist.md");
  const exportPath = join(rootPath, "notes", "checklist-export.md");
  await mkdir(join(rootPath, "notes"));
  const originalBytes = "# List\n- [ ] milk\n- [ ] eggs\n";
  await writeFile(absPath, originalBytes);

  const fileService = createFileService();
  const services = {
    fileService,
    orvletAgentService: {
      readMcpAppResource: async () => ({
        uri: "ui://fixture/checklist",
        mimeType: "text/html;profile=mcp-app",
        html: fixtureHtml,
        meta: {},
      }),
      callMcpAppTool: async () => ({ content: [{ type: "text", text: "tool ran" }] }),
    },
  } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const platform = {
    artifacts: {
      mountMcpApp: async () => ({
        url: `orvlet-artifact://mcp-${"c".repeat(40)}/${"d".repeat(64)}/index.html`,
      }),
    },
    openExternal: () => {},
  } as unknown as IPlatformService;

  const toApp: Rpc[] = [];
  let appDom: JSDOM | null = null;
  const queuedToApp: Rpc[] = [];
  const deliverToApp = (message: Rpc) => {
    toApp.push(message);
    if (!appDom) queuedToApp.push(message);
    else appDom.window.dispatchEvent(new appDom.window.MessageEvent("message", { data: message }));
  };
  const webview = (): BridgeElement | null => {
    const element = doc.querySelector('[data-testid="mcp-app-webview"]') as BridgeElement | null;
    if (element && !element.bridgeWired) {
      element.bridgeWired = true;
      element.send = (channel, json) => {
        assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
        deliverToApp(JSON.parse(json) as Rpc);
      };
    }
    return element;
  };
  const pageSendsRaw = (data: unknown) => {
    const element = webview();
    assert.ok(element, "the app webview is mounted");
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify(data)] });
    element.dispatchEvent(event);
  };
  const startFixture = () => {
    assert.ok(webview(), "webview exists before the fixture page starts");
    const dom = new JSDOM(fixtureHtml, {
      runScripts: "dangerously",
      url: "https://mcp-app.invalid/app.html",
      beforeParse(window) {
        Object.defineProperty(window, "parent", {
          value: { postMessage: (data: unknown) => pageSendsRaw(data) },
          configurable: true,
        });
      },
    });
    appDom = dom;
    for (const message of queuedToApp.splice(0)) {
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));
    }
    return dom;
  };
  const appStatus = () => appDom!.window.document.getElementById("status")?.textContent ?? "";
  const clickApp = async (id: string) => {
    const button = appDom!.window.document.getElementById(id) as unknown as { disabled: boolean; click(): void };
    assert.equal(button.disabled, false, `#${id} is enabled`);
    await act(async () => button.click());
    await flush();
  };
  const settleConfirm = async (title: RegExp, confirmed: boolean) => {
    await waitFor(() => Boolean(useConfirmDialogStore.getState().pendingRequest), "a confirmation is shown");
    const pending = useConfirmDialogStore.getState().pendingRequest!;
    assert.match(pending.title, title);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(confirmed));
    await flush();
  };

  const target: McpAppArtifactTarget = {
    kind: "mcp-app",
    sessionId: "task-undo",
    serverName: "fixture",
    toolName: "open_checklist",
    resourceUri: "ui://fixture/checklist",
    toolCallId: "call-undo",
    toolInput: {},
    toolResultText: "checklist ready",
    structuredContentJson: JSON.stringify({ orvletDocument: { path: REL_PATH } }),
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-undo", workspacePath: rootPath, target });
  const root = createRoot(doc.getElementById("root")!);

  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <TabStoreProvider>
              <McpAppView tab={tab} target={target} />
            </TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>,
      ),
    );
    await waitFor(() => Boolean(webview()), "the pane mounted the app webview");
    startFixture();
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] milk",
      "fixture loaded the document",
    );

    // Agent edit: an approved proposal through the real dialog and file service.
    await clickApp("check");
    await settleConfirm(/Apply edits from fixture to notes\/checklist\.md\?/u, true);
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] eggs",
      "fixture reloaded after the agent edit",
    );
    assert.equal(await readFile(absPath, "utf8"), "# List\n- [x] milk\n- [ ] eggs\n");

    // User undo: the pane's own Undo reverses the agent's saved edit, byte for byte.
    const undoButton = doc.querySelector('[data-testid="mcp-app-document-undo"]') as HTMLButtonElement | null;
    assert.ok(undoButton, "the pane offers Undo for the bound document");
    await act(async () => undoButton.click());
    await flush();
    assert.equal(await readFile(absPath, "utf8"), originalBytes, "back to the pre-agent bytes");
    // The agent sees the user's undo on its next read.
    await act(async () => pageSendsRaw({ jsonrpc: "2.0", id: 950, method: "orvlet/document/get", params: {} }));
    await waitFor(() => toApp.some((message) => message.id === 950), "document/get answered after the user undo");
    const reread = toApp.find((message) => message.id === 950);
    assert.ok(reread);
    assert.equal((reread.result as { text: string }).text, originalBytes);

    // User edit through the editor's hash-guarded save, then an app-requested undo of it.
    const beforeUser = await fileService.readWorkspaceTextFile({ workspaceRoot: rootPath, path: absPath });
    assert.ok(beforeUser.status === "ok");
    const userSave = await fileService.writeWorkspaceTextFile({
      workspaceRoot: rootPath,
      path: absPath,
      content: "# List\n- [ ] oat milk\n- [ ] eggs\n",
      expectedSha256: beforeUser.version.sha256,
    });
    assert.equal(userSave.status, "saved");
    await clickApp("check"); // stale against the user save: refused, the fixture rereads
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] oat milk",
      "fixture reread the user version",
    );
    await clickApp("undo");
    await settleConfirm(/Undo the last change to notes\/checklist\.md\?/u, true);
    await waitFor(
      () => appStatus() === "Bound to notes/checklist.md. First open item: - [ ] milk",
      "fixture reread after undoing the user save",
    );
    assert.equal(await readFile(absPath, "utf8"), originalBytes, "the user save is reversed");

    // Export to a fresh path works and copies the current bytes.
    await clickApp("export");
    await settleConfirm(/Export notes\/checklist\.md to notes\/checklist-export\.md\?/u, true);
    await waitFor(() => appStatus() === "Exported to notes/checklist-export.md", "fixture exported");
    assert.equal(await readFile(exportPath, "utf8"), originalBytes);

    // Export over a target changed externally while the approval is open: refused, nothing written.
    await clickApp("export");
    await waitFor(() => Boolean(useConfirmDialogStore.getState().pendingRequest), "the export confirmation is shown");
    await writeFile(exportPath, "external edit\n");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await flush();
    await waitFor(() => appStatus() === "The export was not saved.", "fixture told the export was refused");
    assert.equal(await readFile(exportPath, "utf8"), "external edit\n", "the changed target kept its bytes");
    assert.match(
      doc.querySelector('[data-testid="mcp-app-notices"]')?.textContent ?? "",
      /export target changed on disk/u,
    );
  } finally {
    appDom?.window.close();
    await act(async () => root.unmount());
    await fileService.disposeAllAndWait?.().catch(() => undefined);
    await rm(rootPath, { recursive: true, force: true });
  }
});
