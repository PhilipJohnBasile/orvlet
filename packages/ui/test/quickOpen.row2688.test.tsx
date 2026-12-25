// specs/quick-open-file-finder.md (row 2688). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/quickOpen.row2688.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  moveQuickOpenSelection,
  readCurrentSelection,
  registerQuickOpenSelectionReader,
  requestQuickOpen,
  selectionToQuery,
} from "../src/quick-open/quickOpenModel.js";

test("only a one-line, reasonably short selection becomes the query", () => {
  assert.equal(selectionToQuery("  useAppKeyboard  "), "useAppKeyboard");
  assert.equal(selectionToQuery("first line\nsecond line"), "", "a block is not a file name");
  assert.equal(selectionToQuery("line\n\n"), "line", "blank lines around one line are ignored");
  assert.equal(selectionToQuery("x".repeat(121)), "");
  assert.equal(selectionToQuery("   "), "");
  assert.equal(selectionToQuery(undefined), "");
});

test("a registered terminal selection wins over the page selection; no reader falls back to the page", () => {
  assert.equal(readCurrentSelection(() => "from page"), "from page");
  const off = registerQuickOpenSelectionReader(() => "from terminal");
  assert.equal(readCurrentSelection(() => "from page"), "from terminal");
  off();
  assert.equal(readCurrentSelection(() => "from page"), "from page");
  const empty = registerQuickOpenSelectionReader(() => "  ");
  assert.equal(readCurrentSelection(() => "from page"), "from page", "an empty terminal selection does not hide the page's");
  empty();
});

test("the arrow keys wrap around the results", () => {
  assert.equal(moveQuickOpenSelection(0, 3, "ArrowDown"), 1);
  assert.equal(moveQuickOpenSelection(2, 3, "ArrowDown"), 0);
  assert.equal(moveQuickOpenSelection(0, 3, "ArrowUp"), 2);
  assert.equal(moveQuickOpenSelection(5, 0, "ArrowDown"), 0);
});

test("requestQuickOpen sends the prefilled query to the host and Enter opens the highlighted file", async () => {
  const { QuickOpenHost } = await import("../src/quick-open/QuickOpenDialog.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const searches: string[] = [];
  const entries = [
    { name: "useAppKeyboard.ts", path: "/w/src/useAppKeyboard.ts", relativePath: "src/useAppKeyboard.ts", type: "file" as const },
    { name: "src", path: "/w/src", relativePath: "src", type: "directory" as const },
    { name: "useAppKeyboard.test.ts", path: "/w/test/useAppKeyboard.test.ts", relativePath: "test/useAppKeyboard.test.ts", type: "file" as const },
  ];
  const services = { fileService: { searchWorkspaceFiles: async (params: { query: string }) => { searches.push(params.query); return entries; } } };
  const opened: Array<{ path?: string; openMode?: string; workspacePath?: string }> = [];
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services as never}>
        <QuickOpenHost workspacePath="/w" onOpenCodeViewer={(source) => opened.push(source as never)} />
      </ServiceProvider>,
    ),
  );
  await act(async () => requestQuickOpen(() => "useAppKeyboard"));
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  const doc = testDom.window.document;
  const input = doc.querySelector('[data-testid="quick-open-query"]') as HTMLInputElement;
  assert.equal(input.value, "useAppKeyboard", "the selection is the starting query");
  assert.ok(searches.includes("useAppKeyboard"));
  const items = [...doc.querySelectorAll('[data-testid="quick-open-result"]')].map((item) => item.getAttribute("data-relative-path"));
  assert.deepEqual(items, ["src/useAppKeyboard.ts", "test/useAppKeyboard.test.ts"], "folders are not offered");
  await act(async () => {
    input.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.path, "/w/test/useAppKeyboard.test.ts");
  assert.equal(opened[0]?.openMode, "edit");
  assert.equal(opened[0]?.workspacePath, "/w");
  assert.equal(doc.querySelector('[data-testid="quick-open-dialog"]'), null, "the finder closes after opening");
  await act(async () => root.unmount());
});
