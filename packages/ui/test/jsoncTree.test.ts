// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/jsoncTree.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { findJsonNode, parseJsonTree } from "../src/lib/jsoncTree.js";

test("strict JSON gives a tree with pointers and start lines (row 2074)", () => {
  const result = parseJsonTree('{\n  "a": [1, true],\n  "b/c": {"d": null}\n}');
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.strict, true);
  assert.deepEqual(result.root.children.map((child) => [child.pointer, child.kind, child.line]), [
    ["/a", "array", 2],
    ["/b~1c", "object", 3],
  ]);
  assert.equal(findJsonNode(result.root, "/a/1")?.text, "true");
  assert.equal(findJsonNode(result.root, "/b~1c/d")?.kind, "null");
  assert.equal(findJsonNode(result.root, "/missing"), null);
});

test("comments and trailing commas are tolerated and reported", () => {
  const result = parseJsonTree('{\n // note\n "a": 1, /* x */\n "b": [1, 2,],\n}');
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.strict, false);
  assert.deepEqual(result.notices, ["This file has comments.", "This file has trailing commas."]);
});

test("an invalid file is an explicit error with its line", () => {
  const result = parseJsonTree('{\n "a": 1\n "b": 2\n}');
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.line, 3);
  assert.match(result.error, /Expected ","/);
  assert.equal(parseJsonTree("").ok, false);
  assert.equal(parseJsonTree("[1] x").ok, false);
});

test("strings keep their escapes", () => {
  const result = parseJsonTree('"a\\n\\u0041"');
  assert.ok(result.ok);
  if (result.ok) assert.equal(result.root.text, "a\nA");
});
