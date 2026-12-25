// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/delimitedTable.row2479.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { DELIMITED_MAX_COLUMNS, DELIMITED_MAX_ROWS, delimiterForPath, parseDelimited } from "../src/lib/delimitedTable.js";

const table = (text: string, delimiter: "," | "\t" = ",") => {
  const result = parseDelimited(text, delimiter);
  assert.ok(result.ok, "parsed");
  return result.table;
};

test("csv fields: quotes hold commas, line breaks and doubled quotes", () => {
  const t = table('name,note\r\n"Smith, J","said ""hi""\nthere"\nplain,\n');
  assert.deepEqual(t.header, ["name", "note"]);
  assert.deepEqual(t.rows, [["Smith, J", 'said "hi"\nthere'], ["plain", ""]]);
});
test("tsv, a byte-order mark, blank lines and ragged rows", () => {
  const t = table("﻿a\tb\tc\n1\t2\n\n3\t4\t5\n", "\t");
  assert.deepEqual(t.header, ["a", "b", "c"]);
  assert.deepEqual(t.rows, [["1", "2", ""], ["3", "4", "5"]]);
});
test("which files are tables, and refusals", () => {
  assert.equal(delimiterForPath("/x/a.CSV"), ",");
  assert.equal(delimiterForPath("/x/a.tsv"), "\t");
  assert.equal(delimiterForPath("/x/a.txt"), null);
  assert.equal(parseDelimited("", ",").ok, false);
  assert.equal(parseDelimited("a".repeat(1_048_577), ",").ok, false);
});
test("rows, columns and long cells are bounded and counted", () => {
  const rows = Array.from({ length: DELIMITED_MAX_ROWS + 5 }, (_, n) => `r${n}`).join("\n");
  assert.equal(table(`h\n${rows}`).truncated.rows, 5);
  const wide = Array.from({ length: DELIMITED_MAX_COLUMNS + 3 }, (_, n) => `c${n}`).join(",");
  const t = table(wide);
  assert.equal(t.header.length, DELIMITED_MAX_COLUMNS);
  assert.equal(t.truncated.columns, 3);
  assert.equal(table(`h\n${"x".repeat(600)}`).truncated.cells, true);
});
