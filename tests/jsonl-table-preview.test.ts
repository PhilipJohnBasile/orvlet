import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJsonlTablePreview } from "../packages/shared/src/jsonlTablePreview.ts";
test("mixed schemas retain original malformed and blank line positions", () => {
  const result = parseJsonlTablePreview('{"a":1}\n\nwrong\n{"b":"two"}\n[3]');
  assert.deepEqual(result.columns, ["a", "b", "Value"]);
  assert.deepEqual(
    result.rows.map((row) => row.line),
    [1, 4, 5],
  );
  assert.deepEqual(result.malformedLines, [3]);
});
test("UTF-8 cells and independent row/column caps remain bounded", () => {
  const result = parseJsonlTablePreview('{"a":"😀😀","b":2}\n{"a":3}\n{"a":4}', {
    rows: 2,
    columns: 1,
    cellBytes: 4,
  });
  assert.deepEqual(result.rows[0].cells, ["😀"]);
  assert.equal(result.truncatedCells, 1);
  assert.equal(result.truncatedColumns, true);
  assert.equal(result.truncatedRows, true);
});
test("byte-heavy input and unsafe limit values fail before parsing", () => {
  assert.throws(() => parseJsonlTablePreview('"😀"', { inputBytes: 4 }), RangeError);
  assert.throws(() => parseJsonlTablePreview("{}", { rows: Infinity }), RangeError);
  assert.throws(() => parseJsonlTablePreview("{}", { columns: 0 }), RangeError);
});
test("own __proto__ keys never read inherited properties", () => {
  const result = parseJsonlTablePreview('{"__proto__":"owned"}\n{}');
  assert.deepEqual(
    result.rows.map((row) => row.cells),
    [["owned"], [""]],
  );
});

test("malformed-only input consumes the line budget and long headers are bounded", () => {
  const malformed = parseJsonlTablePreview("wrong\n".repeat(300));
  assert.equal(malformed.malformedLines.length, 200);
  assert.equal(malformed.truncatedRows, true);
  const header = parseJsonlTablePreview(JSON.stringify({ ["x".repeat(300)]: "value" }));
  assert.equal(header.columns[0].length, 256);
  assert.deepEqual(header.rows[0].cells, ["value"]);
});

test("deep valid JSON under the byte cap refuses by depth without stack overflow", () => {
  const deeplyNested = "[".repeat(10000) + "0" + "]".repeat(10000);
  assert.ok(new TextEncoder().encode(deeplyNested).length < 1048576);
  assert.throws(() => parseJsonlTablePreview(deeplyNested), /nesting exceeds the depth limit/u);
  assert.equal(parseJsonlTablePreview("[".repeat(64) + "0" + "]".repeat(64)).rows.length, 1);
});
