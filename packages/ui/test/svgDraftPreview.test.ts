// Run from packages/ui with: pnpm exec tsx --test test/svgDraftPreview.test.ts
// The file editor's SVG preview (specs/file-editor.md, "Editing"): a data URL in an <img>, never
// inline markup, so scripts in the SVG cannot run.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
for (const name of ["window", "document", "navigator", "Node", "HTMLElement", "Element", "Event", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { SvgDraftPreview, isSvgFileName, svgPreviewUrl } = await import("../src/file-editor/SvgDraftPreview.js");
const { createRoot } = await import("react-dom/client");

test("svg drafts become data URLs; other text does not", () => {
  assert.equal(isSvgFileName("icon.SVG"), true);
  assert.equal(isSvgFileName("icon.svgz"), false);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="4" height="4"/></svg>';
  assert.equal(svgPreviewUrl(svg), `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  assert.equal(svgPreviewUrl("not an image"), null);
  assert.equal(svgPreviewUrl(`<svg>${"x".repeat(2 * 1024 * 1024)}</svg>`), null);
});

test("the preview renders the draft in an <img>, never as inline SVG", async () => {
  const root = createRoot(document.getElementById("root")!);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="2"/></svg>';
  await act(async () => root.render(createElement(SvgDraftPreview, { text: svg, fileName: "dot.svg" })));
  const preview = document.querySelector("[data-testid=file-editor-svg-preview]")!;
  assert.equal(preview.querySelector("svg"), null, "no inline SVG element");
  assert.equal(preview.querySelector("img")?.getAttribute("src"), `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  await act(async () => root.render(createElement(SvgDraftPreview, { text: "hello", fileName: "dot.svg" })));
  assert.match(preview.textContent ?? "", /not an SVG image/u);
  await act(async () => root.unmount());
});
