import assert from "node:assert/strict";
import { join } from "node:path";
import { assertPluginFileViewerAcceptanceReceipt } from "./plugin-file-viewer-acceptance-helpers.mjs";

export async function runChatAndViewerPhase(runtime) {
  await runtime.phase("row-78-quick-chat");
  const initialPrompt = "ROW78_INITIAL_LOCAL_TASK";
  const quickChatMarker = "ROW78_QUICK_CHAT_FOLLOWUP_20260930";
  await runtime.send(initialPrompt);
  await runtime.page.getByText("Done.", { exact: true }).last().waitFor({ timeout: 45_000 });
  runtime.overlayPage = await runtime.visibleWindowWith(
    "companion-pet-overlay",
    "enabled companion overlay",
  );
  const quickChat = runtime.overlayPage.locator("#companion-pet-quick-chat");
  await quickChat.waitFor({ timeout: 30_000 });
  await quickChat.fill(quickChatMarker);
  await runtime.overlayPage.getByRole("button", { name: "Send", exact: true }).click();
  const quickChatStatus = runtime.overlayPage
    .getByTestId("companion-pet-overlay")
    .getByRole("status")
    .first();
  await quickChatStatus.filter({ hasText: "Sent to" }).waitFor({ timeout: 45_000 });
  await runtime.page.getByText(quickChatMarker, { exact: true }).waitFor({ timeout: 30_000 });
  await runtime.page.getByText("Done.", { exact: true }).last().waitFor({ timeout: 45_000 });
  assert.equal(await runtime.page.getByTestId("permission-panel").count(), 0);
  const quickChatRequestSeen = runtime.flow.model.turnRequests.some((request) =>
    JSON.stringify(request).includes(quickChatMarker),
  );
  assert.ok(quickChatRequestSeen, "quick chat reached the normal task provider turn");
  const quickChatStatusText = await quickChatStatus.innerText();
  await runtime.page.screenshot({ path: join(runtime.output, "row-78-main.png"), fullPage: true });
  await runtime.overlayPage.screenshot({
    path: join(runtime.output, "row-78-overlay.png"),
    fullPage: true,
  });
  runtime.report.checks.push(
    "overlay follow-up was accepted by the task and returned through its normal local provider turn",
  );
  await runtime.writeReceipt("row-78", {
    buildProvenance: runtime.buildProvenance,
    initialPrompt,
    quickChatMarker,
    quickChatStatus: quickChatStatusText,
    providerTurnContainsMarker: quickChatRequestSeen,
    taskMessageVisible: true,
    pendingApprovalOrQuestion: false,
    screenshots: [
      join(runtime.output, "row-78-main.png"),
      join(runtime.output, "row-78-overlay.png"),
    ],
  });

  await runtime.phase("row-1362-plugin-file-viewer");
  await runtime.page.getByTestId(`workspace-item-${runtime.workspace}`).hover();
  await runtime.page.getByRole("button", { name: "Show files", exact: true }).click();
  const fileRow = runtime.page.getByRole("treeitem").filter({ hasText: runtime.fileName });
  await fileRow.waitFor({ timeout: 30_000 });
  await fileRow.click();
  await runtime.page.getByTestId("preview-pane").waitFor({ timeout: 30_000 });
  await runtime.page.getByTestId("open-with-plugin-viewer").waitFor({ timeout: 30_000 });
  await runtime.page.getByTestId("open-with-plugin-viewer").click();
  await runtime.page.getByTestId("mcp-app-webview").waitFor({ timeout: 20_000 });
  const viewerGuest = await runtime.findGuest(
    { urlIncludes: "orvlet-artifact://mcp-" },
    "plugin viewer guest",
  );
  runtime.viewerGuestId = viewerGuest.id;
  runtime.viewerGuestUrl = viewerGuest.url;
  assert.match(
    runtime.viewerGuestUrl,
    /^orvlet-artifact:\/\/mcp-[a-f0-9]{40}\/[^/]+\/index\.html$/u,
  );
  const hostPage = await runtime.guest(
    runtime.viewerGuestId,
    `(() => { const frame = document.querySelector('#orvlet-mcp-app'); return {
      protocol: location.protocol,
      frameSandbox: frame?.getAttribute('sandbox') ?? null,
      frameAllow: frame?.getAttribute('allow') ?? null,
      process: typeof process, require: typeof require,
      ipcRenderer: typeof ipcRenderer, orvlet: typeof window.orvlet,
    }; })()`,
  );
  assert.equal(hostPage.protocol, "orvlet-artifact:");
  assert.equal(hostPage.frameSandbox, "allow-scripts allow-forms");
  assert.equal(hostPage.frameAllow, "");
  for (const privilege of ["process", "require", "ipcRenderer", "orvlet"])
    assert.equal(hostPage[privilege], "undefined");

  const suggestion = runtime.page.getByTestId("mcp-app-suggestion");
  await suggestion.waitFor({ timeout: 30_000 });
  const renderedText = await suggestion.innerText();
  let viewerReceipt;
  try {
    viewerReceipt = JSON.parse(
      renderedText.slice(renderedText.indexOf("{")).replace(/\s*Copy message\s*$/u, ""),
    );
  } catch {
    const paragraphs = await suggestion.locator("p").allInnerTexts();
    viewerReceipt = JSON.parse(paragraphs.join("\n").replace(/^Suggested message:\s*/u, ""));
  }
  assertPluginFileViewerAcceptanceReceipt({
    canarySecret: runtime.canarySecret,
    fileName: runtime.fileName,
    networkHits: runtime.networkState.hits,
    viewerReceipt,
    workspace: runtime.workspace,
  });
  const webContentsAfterViewer = await runtime.app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .map((contents) => ({ id: contents.id, type: contents.getType(), url: contents.getURL() })),
  );
  assert.equal(
    webContentsAfterViewer.some((contents) => contents.url.includes("should-not-connect")),
    false,
  );
  assert.equal(await runtime.readFile(runtime.reportPath, "utf8"), runtime.fileContent);
  await runtime.page.screenshot({
    path: join(runtime.output, "row-1362-viewer.png"),
    fullPage: true,
  });
  const viewerTabIndex = await runtime.page
    .locator("[data-side-pane-tab-id]")
    .evaluateAll((tabs) => tabs.findIndex((tab) => tab.textContent?.includes("Safe Table")));
  assert.ok(viewerTabIndex >= 0, "plugin viewer is a visible side pane tab");
  await runtime.page.locator("[data-side-pane-tab-close]").nth(viewerTabIndex).click();
  await runtime.page.getByTestId("mcp-app-webview").waitFor({ state: "detached", timeout: 15_000 });
  await runtime.waitFor(
    () =>
      runtime.app.evaluate(({ webContents }, id) => !webContents.fromId(id), runtime.viewerGuestId),
    "plugin viewer guest teardown",
  );
  runtime.report.checks.push(
    "real PreviewPane click opened and closed the isolated plugin viewer guest",
  );
  await runtime.writeReceipt("row-1362", {
    buildProvenance: runtime.buildProvenance,
    packaged: false,
    viewerGuest: {
      id: runtime.viewerGuestId,
      url: runtime.viewerGuestUrl,
      destroyedAfterClose: true,
    },
    bridgeReceipt: viewerReceipt,
    bridgeAndSandboxChecks: [
      "basename and redacted file text only",
      "plugin storage available and Bash denied",
      "opaque-origin sandbox has no Node or Orvlet bridge",
      "loopback fetch and popup blocked",
      "source file unchanged",
    ],
    screenshots: [join(runtime.output, "row-1362-viewer.png")],
  });
}
