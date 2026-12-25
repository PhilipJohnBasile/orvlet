// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/compactSummaryPanel.row2422.test.tsx
// specs/model-context-compaction.md, "Summary behind the compaction marker" (row 2422).
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Text", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { CompactSummaryPanel, compactMarkerHasSummary, compactSummaryToggleText } = await import("../src/v4/CompactSummaryPanel.tsx");

test("only a finished compaction with non-blank summary text can be opened", () => {
  assert.equal(compactMarkerHasSummary({ status: "success", summaryText: "A summary." }), true);
  assert.equal(compactMarkerHasSummary({ status: "success", summaryText: "  \n " }), false);
  assert.equal(compactMarkerHasSummary({ status: "success" }), false);
  assert.equal(compactMarkerHasSummary({ status: "running", summaryText: "A summary." }), false);
  assert.equal(compactMarkerHasSummary({ status: "failed", summaryText: "A summary." }), false);
  assert.equal(compactSummaryToggleText(false), "Show summary");
  assert.equal(compactSummaryToggleText(true), "Hide summary");
});

test("the panel shows the summary text as text, not markup", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(CompactSummaryPanel, { rowId: 7, text: "The user wants <b>bold</b> output.\nSecond line." }));
  });
  const region = container.querySelector('[role="region"]')!;
  assert.equal(region.getAttribute("aria-label"), "Compaction summary");
  assert.equal(region.getAttribute("data-testid"), "compact-summary-7");
  assert.equal(region.querySelector("b"), null, "markup in the summary is not interpreted");
  assert.match(region.textContent ?? "", /The user wants <b>bold<\/b> output\.\nSecond line\./u);
  await act(async () => root.unmount());
});
