// MCP tool result card (specs/mcp-result-card.md, row 2080): argument list, ordered text, the collapsed
// structured-content tree with its size rules, and the sign-in action of a failed call. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpResultCard.row2080.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  countJsonNodes,
  initialOpenPointers,
  mcpArgsSummary,
  mcpArgumentEntries,
  mcpFailureNeedsSignIn,
  readMcpResultText,
  visibleJsonChildren,
} from "../src/ToolCallBlocks/renderers/mcpResultModel.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

test("arguments become a key/value list: strings as written, others as indented JSON", () => {
  assert.deepEqual(mcpArgumentEntries({ path: "/a b", count: 3, opts: { deep: true } }), [
    { key: "path", value: "/a b" },
    { key: "count", value: "3" },
    { key: "opts", value: '{\n  "deep": true\n}' },
  ]);
  assert.deepEqual(mcpArgumentEntries("raw"), [{ key: "input", value: "raw" }]);
  assert.deepEqual(mcpArgumentEntries(undefined), []);
  assert.equal(mcpArgsSummary({ a: 1, b: "x" }), 'a=1 b="x"');
  assert.equal(mcpArgsSummary({ long: "x".repeat(200) }).length, 100);
});

test("the result text is split into ordered text and structured content; bad JSON stays text", () => {
  const view = readMcpResultText('first line\nsecond line\nStructured content:\n{"ok":true,"items":[1,2]}');
  assert.deepEqual(view, { text: "first line\nsecond line", structured: { ok: true, items: [1, 2] }, isError: false });
  assert.deepEqual(readMcpResultText('MCP tool returned an error:\nboom'), { text: "boom", isError: true });
  assert.deepEqual(readMcpResultText("Structured content:\n{broken"), { text: "Structured content:\n{broken", isError: false });
  assert.deepEqual(readMcpResultText('Structured content:\n{"a":1}'), { text: "", structured: { a: 1 }, isError: false });
  assert.equal(readMcpResultText({ content: [] }), null, "only the runtime's text is read");
});

test("size rules: a tree of at most 40 nodes opens fully, a larger one only its top level; a branch lists 100 children", () => {
  const small = { a: { b: { c: 1 } }, d: [1, 2] };
  assert.equal(countJsonNodes(small) <= 40, true);
  assert.deepEqual([...initialOpenPointers(small)].sort(), ["", "/a", "/a/b", "/d"]);
  const large = { a: { b: { c: 1 } }, many: Array.from({ length: 60 }, (_, index) => ({ index })) };
  assert.ok(countJsonNodes(large) > 40);
  assert.deepEqual([...initialOpenPointers(large)], [""]);
  const items = Array.from({ length: 250 }, (_, index) => index);
  assert.deepEqual({ shown: visibleJsonChildren(items, false).shown.length, hidden: visibleJsonChildren(items, false).hidden }, { shown: 100, hidden: 150 });
  assert.equal(visibleJsonChildren(items, true).shown.length, 250);
  assert.deepEqual([...initialOpenPointers("leaf")], []);
});

test("a failure that needs a sign-in is recognised; other failures are not", () => {
  assert.equal(mcpFailureNeedsSignIn("MCP server notes requires sign-in. Run /mcp to sign in."), true);
  assert.equal(mcpFailureNeedsSignIn("Request failed: 401 Unauthorized"), true);
  assert.equal(mcpFailureNeedsSignIn("The OAuth token expired."), true);
  assert.equal(mcpFailureNeedsSignIn("Not authenticated"), true);
  assert.equal(mcpFailureNeedsSignIn("File not found: /tmp/x"), false);
  assert.equal(mcpFailureNeedsSignIn("Rate limit exceeded, retry in 5s"), false);
  assert.equal(mcpFailureNeedsSignIn(undefined), false);
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
const { McpArgumentList, McpSignInAction, McpStructuredTree } = await import("../src/ToolCallBlocks/renderers/mcpStructuredViews.js");

async function mount(element: React.ReactElement) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<OrvletIntlProvider>{element}</OrvletIntlProvider>));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { container, unmount: () => act(async () => root.unmount()) };
}
const click = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });

test("the argument list shows each key and value", async () => {
  const view = await mount(<McpArgumentList entries={mcpArgumentEntries({ path: "/a", n: 2 })} />);
  try {
    assert.deepEqual(
      [...view.container.querySelectorAll("[data-testid='mcp-argument-list'] dt")].map((node) => node.textContent),
      ["path", "n"],
    );
    assert.equal(view.container.querySelectorAll("dd")[0]?.textContent, "/a");
  } finally {
    await view.unmount();
  }
});

test("structured content sits collapsed under one disclosure; a small tree opens fully, a large branch pages at 100", async () => {
  const value = { summary: { total: 3, tags: ["x", "y"] }, rows: Array.from({ length: 150 }, (_, index) => ({ n: index })) };
  const view = await mount(<McpStructuredTree value={value} />);
  try {
    assert.equal(view.container.querySelector("[data-testid='mcp-json-tree']"), null, "collapsed by default");
    await click(view.container.querySelector("[data-testid='mcp-structured-content'] > button")!);
    const tree = view.container.querySelector("[data-testid='mcp-json-tree']")!;
    assert.ok(tree);
    // The tree has more than 40 nodes: only the top level is open.
    assert.ok(tree.querySelector("[data-json-node='/summary']"));
    assert.equal(tree.querySelector("[data-json-node='/summary/total']"), null);
    await click(tree.querySelector("[data-json-node='/rows'] > button")!);
    assert.equal(tree.querySelectorAll("[data-json-node^='/rows/']").length >= 100, true);
    assert.equal(tree.querySelector("[data-json-node='/rows/100']"), null, "only 100 children until Show all");
    await click(tree.querySelector("[data-testid='mcp-tree-show-all']")!);
    assert.ok(tree.querySelector("[data-json-node='/rows/149']"));
  } finally {
    await view.unmount();
  }
});

test("a small structured value opens fully on first reveal", async () => {
  const view = await mount(<McpStructuredTree value={{ a: { b: { c: 1 } }, d: [1, 2] }} />);
  try {
    await click(view.container.querySelector("[data-testid='mcp-structured-content'] > button")!);
    for (const pointer of ["/a", "/a/b", "/a/b/c", "/d/1"]) {
      assert.ok(view.container.querySelector(`[data-json-node='${pointer}']`), pointer);
    }
  } finally {
    await view.unmount();
  }
});

test("the sign-in action is one button that opens Settings at MCP", async () => {
  const { consumeInitialSettingsSection } = await import("../src/lib/settingsNavigation.js");
  const view = await mount(<McpSignInAction />);
  try {
    const buttons = view.container.querySelectorAll("[data-testid='mcp-sign-in-action']");
    assert.equal(buttons.length, 1);
    assert.match(buttons[0]!.textContent ?? "", /sign in/i);
    await click(buttons[0]!);
    assert.equal(consumeInitialSettingsSection("general"), "mcp", "Settings opens on the MCP page");
  } finally {
    await view.unmount();
  }
});
