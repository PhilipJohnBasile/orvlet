// Run with: pnpm exec tsx --test tests/window-document-replaced.test.ts
// Regression: opening an artifact (an embedded <webview>) made the window's MCP bridge and messaging
// channels hosts count as unmounted, because Main listened for `did-start-loading`, which also fires
// for subframe loads. IDE context and `tasks.start` then failed with "No Orvlet window is open." until
// the window was reloaded (specs/ide-companion.md, specs/mcp-server-mode.md).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { onceWindowDocumentReplaced } from "../packages/desktop/src/main/windowDocumentReplaced.ts";

function navigate(source: EventEmitter, isMainFrame: boolean, isSameDocument: boolean) {
  source.emit("did-start-navigation", { isMainFrame, isSameDocument });
}

test("a subframe or <webview> load and a same-document navigation keep the host", () => {
  const source = new EventEmitter();
  let replaced = 0;
  onceWindowDocumentReplaced(source, () => replaced++);
  navigate(source, false, false); // the <webview> element's about:blank subframe
  navigate(source, true, true); // history.pushState or a hash change
  assert.equal(replaced, 0);
  navigate(source, true, false); // a reload
  assert.equal(replaced, 1);
  navigate(source, true, false);
  assert.equal(replaced, 1, "fires once");
  assert.equal(source.listenerCount("did-start-navigation"), 0);
});

test("the disposer removes the listener", () => {
  const source = new EventEmitter();
  let replaced = 0;
  const dispose = onceWindowDocumentReplaced(source, () => replaced++);
  dispose();
  navigate(source, true, false);
  assert.equal(replaced, 0);
});

test("the bridge and messaging channel hosts do not use did-start-loading for readiness", async () => {
  for (const file of ["mcpBridge/mcpBridgeMain.ts", "messagingChannels/channelsMain.ts"]) {
    const source = await readFile(new URL(`../packages/desktop/src/main/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /did-start-loading/u, file);
    assert.match(source, /onceWindowDocumentReplaced\(window\.webContents/u, file);
  }
});
