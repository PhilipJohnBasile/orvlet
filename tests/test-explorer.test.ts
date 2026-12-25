// Test Explorer source scan, ids and name patterns (specs/test-explorer.md, "Discovery").
import assert from "node:assert/strict";
import test from "node:test";
import { importsNodeTest, scanTestSource, testItemId } from "../packages/shared/src/testExplorer.js";
import { escapeTestNamePattern, testNamePatternFor } from "../packages/shared/src/debug-workbench.js";
import { isTestFileCandidate } from "../packages/services/src/debug-workbench/testing/testDiscovery.js";

const SOURCE = `import { describe, it, test } from "node:test";
import assert from "node:assert/strict";

// test("commented out", () => {});
/* describe("also commented", () => {}); */
const note = "it('inside a string', () => {})";

describe("Math operations", () => {
  it("adds two numbers", () => {
    assert.equal(1 + 2, 3);
  });

  describe.skip('nested (skipped)', () => {
    it.only(\`multiplies\`, () => {});
  });

  it.todo("divides");
});

test("top level", async (t) => {
  await t.test("subtest", () => {});
});

test(\`computed \${1 + 1}\`, () => {});
helper.test("not a test outside a test", () => {});
`;

test("scanTestSource: suites, tests, nesting, modifiers and subtests; comments, strings and computed names are skipped", () => {
  const items = scanTestSource("/w/math.test.ts", SOURCE);
  assert.deepEqual(
    items.map((item) => [item.kind, item.namePath.join(" › "), item.line, item.parentId ?? null]),
    [
      ["suite", "Math operations", 8, null],
      ["test", "Math operations › adds two numbers", 9, testItemId("/w/math.test.ts", ["Math operations"])],
      ["suite", "Math operations › nested (skipped)", 13, testItemId("/w/math.test.ts", ["Math operations"])],
      ["test", "Math operations › nested (skipped) › multiplies", 14, testItemId("/w/math.test.ts", ["Math operations", "nested (skipped)"])],
      ["test", "Math operations › divides", 17, testItemId("/w/math.test.ts", ["Math operations"])],
      ["test", "top level", 20, null],
      ["test", "top level › subtest", 21, testItemId("/w/math.test.ts", ["top level"])],
    ],
  );
  assert.ok(items.every((item) => item.status === "idle"));
  assert.equal(items[0]?.id, "/w/math.test.ts::Math operations");
});

test("scanTestSource: escaped quotes and the item limit", () => {
  const items = scanTestSource("/w/a.test.js", `test("say \\"hi\\"", () => {});\ntest('b', () => {});\ntest('c', () => {});`, 2);
  assert.deepEqual(
    items.map((item) => item.label),
    ['say "hi"', "b"],
  );
});

test("importsNodeTest recognizes node:test imports only", () => {
  assert.equal(importsNodeTest(`import test from "node:test";`), true);
  assert.equal(importsNodeTest(`import { describe } from 'node:test'`), true);
  assert.equal(importsNodeTest(`const { test } = require("node:test");`), true);
  assert.equal(importsNodeTest(`import { test } from "vitest";`), false);
});

test("name patterns are anchored and escaped; suites also match their tests", () => {
  assert.equal(escapeTestNamePattern("a.b (c)"), "a\\.b \\(c\\)");
  const suite = new RegExp(testNamePatternFor(["Math operations"], "suite"));
  assert.ok(suite.test("Math operations"));
  assert.ok(suite.test("Math operations adds two numbers"));
  assert.ok(!suite.test("Math operations2"));
  const single = new RegExp(testNamePatternFor(["Math operations", "adds (2)"], "test"));
  assert.ok(single.test("Math operations adds (2)"));
  assert.ok(!single.test("Math operations adds (2) more"));
});

test("test file candidates follow Node's default patterns", () => {
  for (const name of ["a.test.ts", "a-test.mjs", "a_test.cjs", "test-a.js", "test.mts"]) assert.ok(isTestFileCandidate(name, false), name);
  for (const name of ["a.ts", "testing.ts", "a.test.d.ts", "a.test.py"]) assert.ok(!isTestFileCandidate(name, false), name);
  assert.ok(isTestFileCandidate("anything.js", true));
});
