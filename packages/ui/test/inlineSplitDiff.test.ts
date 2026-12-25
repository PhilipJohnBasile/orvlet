// Run from packages/ui with: pnpm exec tsx --test test/inlineSplitDiff.test.ts
// The split layout of an agent edit's inline diff (specs/native-desktop-edges.md, "Diff viewer"):
// the patch's two sides, and the real component rendering a @codemirror/merge view with
// character-level change marks.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const names = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
  "IS_REACT_ACT_ENVIRONMENT",
];
for (const name of names) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const { patchSplitSides } = await import("../src/lib/patchSplitSides.js");
const { default: InlineSplitDiff } = await import("../src/ToolCallBlocks/renderers/InlineSplitDiff.js");
const { createRoot } = await import("react-dom/client");

const PATCH = [
  "diff --git a/src/total.ts b/src/total.ts",
  "--- a/src/total.ts",
  "+++ b/src/total.ts",
  "@@ -1,4 +1,4 @@",
  " export function total(items: Item[]) {",
  "-  let sum = 0;",
  "+  let sum = 0n;",
  "   for (const item of items) sum += item.price;",
  "   return sum;",
  "@@ -20,2 +20,3 @@",
  " // end",
  "+export const VERSION = 2;",
  "\\ No newline at end of file",
  "",
].join("\n");

test("the two sides of a patch: context on both, removed left, added right, a shared gap per hunk", () => {
  const sides = patchSplitSides(PATCH);
  assert.equal(sides.hunks, 2);
  assert.equal(
    sides.oldText,
    ["export function total(items: Item[]) {", "  let sum = 0;", "  for (const item of items) sum += item.price;", "  return sum;", "⋯ line 20", "// end"].join("\n"),
  );
  assert.equal(
    sides.newText,
    ["export function total(items: Item[]) {", "  let sum = 0n;", "  for (const item of items) sum += item.price;", "  return sum;", "⋯ line 20", "// end", "export const VERSION = 2;"].join("\n"),
  );
});

test("the split view renders both sides with the changed characters highlighted", async () => {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(createElement(InlineSplitDiff, { patch: PATCH, fontSizePx: 12 })));
  const host = document.querySelector("[data-testid=inline-split-diff]")!;
  assert.ok(host.querySelector(".cm-mergeView"), "a merge view is mounted");
  const left = host.querySelector(".cm-merge-a")!;
  const right = host.querySelector(".cm-merge-b")!;
  assert.match(left.textContent ?? "", /let sum = 0;/u);
  assert.match(right.textContent ?? "", /let sum = 0n;/u);
  assert.ok(left.querySelector(".cm-changedLine"), "the changed line is tinted on the left");
  const changedText = [...right.querySelectorAll(".cm-changedText")].map((node) => node.textContent).join("");
  assert.match(changedText, /n/u, "the inserted character is highlighted inside the line");
  assert.match(right.textContent ?? "", /export const VERSION = 2;/u);
  assert.equal(left.querySelector(".cm-content")?.getAttribute("contenteditable"), "false", "read-only");
  await act(async () => root.unmount());
});
