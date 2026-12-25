import assert from "node:assert/strict";
import test from "node:test";
import { findSelfWrittenTests } from "../src/v4/selfWrittenTests.js";

const item = (path: string, lines: string[]) => ({ path, additions: lines.length, deletions: 0, writeCount: 1, toolNames: ["Write"], patches: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((l) => `+${l}`) }] });

test("a test and the source it imports from the same turn are flagged; unrelated files are not", () => {
  const pairs = findSelfWrittenTests([
    item("/p/src/math.js", ["export const a = 1;"]),
    item("/p/test/math.test.js", ['import { a } from "../src/math.js";']),
    item("/p/src/other.js", ["export const b = 2;"]),
    item("/p/README.md", ["hi"]),
  ]);
  assert.deepEqual(pairs, [{ test: "/p/test/math.test.js", source: "/p/src/math.js" }]);
  assert.deepEqual(findSelfWrittenTests([item("/p/src/math.js", ["x"])]), []);
});
