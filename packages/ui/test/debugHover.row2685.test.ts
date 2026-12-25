import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { expressionAt, renderHoverValue, type DebugInspector } from "../src/file-editor/codemirror/debugHover.js";

void testDom;

test("finds the identifier chain under the pointer and ignores numbers", () => {
  assert.deepEqual(expressionAt("  total = user.address.city + 1", 14), { from: 10, to: 27, text: "user.address.city" });
  assert.equal(expressionAt("x = 42", 5), null);
  assert.equal(expressionAt("a + b", 2), null);
});

test("expanding a hovered value fetches its fields on demand, one level at a time", async () => {
  const calls: number[] = [];
  const inspector: DebugInspector = {
    evaluate: async () => ({ value: "Object", variablesReference: 7 }),
    children: async (reference) => {
      calls.push(reference);
      return reference === 7
        ? [{ name: "name", value: '"Ada"', variablesReference: 0 }, { name: "tags", value: "Array(2)", variablesReference: 8 }]
        : [{ name: "0", value: '"a"', variablesReference: 0 }, { name: "1", value: '"b"', variablesReference: 0 }];
    },
  };
  const dom = renderHoverValue("user", { value: "Object", variablesReference: 7 }, inspector);
  assert.equal(calls.length, 0, "nothing is fetched before expanding");
  assert.match(dom.textContent ?? "", /user: Object/u);
  (dom.querySelector("button:not([disabled])") as HTMLButtonElement).click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls, [7]);
  assert.match(dom.textContent ?? "", /name: "Ada"/u);
  assert.match(dom.textContent ?? "", /tags: Array\(2\)/u);
  const buttons = [...dom.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
  buttons[1]!.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls, [7, 8]);
  assert.match(dom.textContent ?? "", /1: "b"/u);
});
