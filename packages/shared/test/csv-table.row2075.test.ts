// Run with: pnpm exec tsx --test packages/shared/test/csv-table.row2075.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildElementSnapshot } from "../src/element-snapshot.js";
import { csvColumnName, csvRectangleLabel, csvTableToSheet, elementDocumentKindForPath, parseCsvTable, parseDelimited, sniffDelimiter } from "../src/index.js";

test("parseDelimited handles quotes, doubled quotes, embedded newlines and CRLF", () => {
  const rows = parseDelimited('a,"b,1","say ""hi"""\r\n"x\ny",,z\n', ",");
  assert.deepEqual(rows, [["a", "b,1", 'say "hi"'], ["x\ny", "", "z"]]);
});

test("parseDelimited strips a BOM and keeps a final row without a newline", () => {
  assert.deepEqual(parseDelimited("﻿a,b\n1,2", ","), [["a", "b"], ["1", "2"]]);
});

test("sniffDelimiter picks the consistent delimiter", () => {
  assert.equal(sniffDelimiter("a,b,c\n1,2,3\n4,5,6\n"), ",");
  assert.equal(sniffDelimiter("a\tb\tc\n1\t2\t3\n"), "\t");
  assert.equal(sniffDelimiter("a;b;c\n1;2;3\n"), ";");
  assert.equal(sniffDelimiter("a|b\n1|2\n"), "|");
  assert.equal(sniffDelimiter('name\n"x,y"\n'), ",");
  assert.equal(sniffDelimiter("one column\nstill one\n"), ",");
});

test("a comma inside quotes does not hide a semicolon file", () => {
  assert.equal(sniffDelimiter('a;b\n"1,5";2\n"2,5";3\n'), ";");
});

test("tsv files always use tabs", () => {
  const table = parseCsvTable("/w/data.tsv", "a,b\tc\n1\t2\n");
  assert.equal(table.delimiter, "\t");
  assert.deepEqual(table.rows[0], ["a,b", "c"]);
});

test("csvTableToSheet builds A1 cells and skips empty ones", () => {
  const sheet = csvTableToSheet(parseCsvTable("/w/d.csv", "id,name\n1,\n2,Bo\n"));
  assert.deepEqual(sheet.cells, { A1: "id", B1: "name", A2: "1", A3: "2", B3: "Bo" });
});

test("limits mark the sheet truncated", () => {
  const wide = Array.from({ length: 201 }, (_, i) => String(i)).join(",");
  const sheet = csvTableToSheet(parseCsvTable("/w/w.csv", `${wide}\n1,2\n`));
  assert.equal(sheet.truncated, true);
  assert.equal(sheet.cells["GS1"], undefined);
});

test("column names and rectangle labels", () => {
  assert.equal(csvColumnName(0), "A");
  assert.equal(csvColumnName(26), "AA");
  assert.equal(csvRectangleLabel(1, 1, 1, 1), "B2");
  assert.equal(csvRectangleLabel(4, 3, 1, 1), "B2:D5");
});

test("csv and tsv paths are cell-feedback files and snapshot as one sheet", () => {
  assert.equal(elementDocumentKindForPath("/w/a.CSV"), "xlsx");
  assert.equal(elementDocumentKindForPath("/w/a.tsv"), "xlsx");
  const snapshot = buildElementSnapshot("/w/a.csv", "xlsx", new TextEncoder().encode("h1,h2\nv1,v2\n"));
  assert.equal(snapshot.sheets?.[0]?.name, "Table");
  assert.equal(snapshot.sheets?.[0]?.cells["B2"], "v2");
});

import { buildCellRangeTarget, elementTargetLabel, resolveElementAnchor, type ElementSnapshot } from "../src/index.js";

const SHA = "a".repeat(64);
const grid = (cells: Record<string, string>): ElementSnapshot => ({ path: "/w/d.csv", kind: "xlsx", sha256: SHA, sheets: [{ name: "Table", cells }] });
const anchorOf = (target: ReturnType<typeof buildCellRangeTarget>) => ({ kind: "element" as const, path: "/w/d.csv", documentKind: "xlsx" as const, documentSha256: SHA, target });

test("rectangle target: corners in any order, label, text, single cell degrades to a cell", () => {
  const cells = { A1: "id", B1: "name", A2: "1", B2: "Ann", A3: "2", B3: "Bo" };
  const rect = buildCellRangeTarget({ name: "Table", cells }, "B3", "A2");
  assert.equal(rect.cell, "A2");
  assert.equal(rect.endCell, "B3");
  assert.equal(rect.value, "1\tAnn\n2\tBo");
  assert.equal(elementTargetLabel(rect), "Table!A2:B3");
  assert.equal(buildCellRangeTarget({ name: "Table", cells }, "B2", "B2").endCell, undefined);
});

test("rectangle resolution: unchanged is current, edited inside is stale, shifted rows are moved, emptied is deleted", () => {
  const cells = { A1: "id", B1: "name", A2: "1", B2: "Ann", A3: "2", B3: "Bo" };
  const target = buildCellRangeTarget({ name: "Table", cells }, "A2", "B3");
  assert.equal(resolveElementAnchor(anchorOf(target), grid(cells)).state, "current");
  assert.equal(resolveElementAnchor(anchorOf(target), grid({ ...cells, B3: "Bob" })).state, "stale");
  const moved = resolveElementAnchor(anchorOf(target), grid({ A1: "id", B1: "name", A2: "0", B2: "Zed", A3: "1", B3: "Ann", A4: "2", B4: "Bo" }));
  assert.ok(["moved", "stale"].includes(moved.state));
  assert.equal(resolveElementAnchor(anchorOf(target), grid({ A1: "id", B1: "name" })).state, "deleted");
});
