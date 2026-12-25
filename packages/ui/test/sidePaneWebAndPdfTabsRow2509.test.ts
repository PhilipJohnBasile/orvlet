import assert from "node:assert/strict";
import test from "node:test";
import {
  openBrowserSidePane,
  openCodeViewerSidePane,
  type WorkspaceSidePaneState,
} from "../src/lib/workspaceSidePane.js";

test("row 2509: a web page and a PDF are two tabs side by side in one side pane", () => {
  let state: WorkspaceSidePaneState | null = null;
  state = openBrowserSidePane(state, { initialUrl: "https://example.test/page", ownerTaskId: "t1" });
  state = openCodeViewerSidePane(
    state,
    { type: "pdf", title: "paper.pdf", path: "/work/paper.pdf" },
    "t1",
  );
  const types = state.tabs.map((t) => t.type).sort();
  assert.deepEqual(types, ["browser", "code-viewer"]);
  const pdf = state.tabs.find((t) => t.type === "code-viewer");
  assert.ok(pdf && pdf.type === "code-viewer" && pdf.source.type === "pdf");
  assert.equal(state.activeTabId, pdf.id);
  // Opening the same PDF again reuses its tab; the web tab is kept.
  const again = openCodeViewerSidePane(
    state,
    { type: "pdf", title: "paper.pdf", path: "/work/paper.pdf" },
    "t1",
  );
  assert.equal(again.tabs.length, 2);
});
