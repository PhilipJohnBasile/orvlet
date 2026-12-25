import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
for (const name of ["window", "document", "navigator", "Node", "HTMLElement", "Element", "Event", "MutationObserver", "customElements", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
(dom.window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const { MarkdownDraftPreview, isMarkdownFileName } = await import("../src/file-editor/MarkdownDraftPreview.js");
const { createRoot } = await import("react-dom/client");
test("markdown file names", () => {
  assert.equal(isMarkdownFileName("README.MD"), true);
  assert.equal(isMarkdownFileName("a.ts"), false);
});
test("preview renders the draft and follows edits", async () => {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(createElement(MarkdownDraftPreview, { text: "# Title\n\nhello", fileName: "a.md" })));
  assert.match(document.body.innerHTML, /Title/);
  await act(async () => root.render(createElement(MarkdownDraftPreview, { text: "# Other", fileName: "a.md" })));
  assert.match(document.body.innerHTML, /Other/);
  assert.doesNotMatch(document.body.innerHTML, /hello/);
});
