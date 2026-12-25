// Run from packages/ui with: pnpm exec tsx --test test/languageServerTrustBanner.test.ts
// The editor's untrusted-folder banner (specs/lsp.md, "Folder trust"): shows the reason and the
// explicit trust action, and nothing for other states.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
for (const name of ["window", "document", "navigator", "Node", "HTMLElement", "Element", "Event", "MouseEvent", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { LanguageServerTrustBanner } = await import("../src/file-editor/LanguageServerStatusChip.js");
const { createRoot } = await import("react-dom/client");

test("an untrusted folder shows the reason and the trust action; other states show nothing", async () => {
  const root = createRoot(document.getElementById("root")!);
  let trusted = 0;
  const status = { kind: "untrusted" as const, text: "typescript-language-server runs code from this project. Trust this folder to start language servers." };
  await act(async () => root.render(createElement(LanguageServerTrustBanner, { status, onTrustFolder: () => (trusted += 1) })));
  const banner = document.querySelector("[data-testid=file-editor-language-server-untrusted]")!;
  assert.match(banner.textContent ?? "", /runs code from this project/u);
  const button = document.querySelector<HTMLButtonElement>("[data-testid=file-editor-language-server-trust]")!;
  assert.equal(button.textContent, "Trust folder");
  assert.equal(button.getAttribute("aria-label"), "Trust this folder and start language servers");
  await act(async () => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(trusted, 1);
  await act(async () => root.render(createElement(LanguageServerTrustBanner, { status: { kind: "connected", text: "x", serverName: "x" } })));
  assert.equal(document.querySelector("[data-testid=file-editor-language-server-untrusted]"), null);
  await act(async () => root.unmount());
});
