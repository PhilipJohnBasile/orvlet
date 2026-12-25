// Run with: pnpm exec tsx --test packages/shared/test/notebook-model.row2076.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { NotebookParseError, chooseMimeOutput, diffNotebooks, parseNotebook, sanitizeNotebookHtml, stripAnsi } from "../src/index.js";

const nb = (cells: unknown[]) => JSON.stringify({ nbformat: 4, metadata: { language_info: { name: "python" } }, cells });

test("parses markdown, code and raw cells with ids and execution counts", () => {
  const model = parseNotebook(
    nb([
      { cell_type: "markdown", id: "m1", source: ["# Hi\n", "text"] },
      { cell_type: "code", id: "c1", execution_count: 3, source: "print(1)", outputs: [{ output_type: "stream", name: "stdout", text: ["1\n"] }] },
      { cell_type: "raw", source: "x" },
    ]),
  );
  assert.deepEqual(model.cells.map((cell) => [cell.id, cell.kind]), [["m1", "markdown"], ["c1", "code"], ["cell-2", "raw"]]);
  assert.equal(model.cells[0]!.source, "# Hi\ntext");
  assert.equal(model.cells[1]!.executionCount, 3);
  assert.deepEqual(model.cells[1]!.outputs, [{ type: "text", text: "1\n" }]);
});

test("rejects non-notebooks", () => {
  assert.throws(() => parseNotebook("{"), NotebookParseError);
  assert.throws(() => parseNotebook("{}"), NotebookParseError);
});

test("output selection prefers image, then svg, html, json, text; ANSI removed", () => {
  assert.equal(chooseMimeOutput({ "text/plain": "p", "image/png": "QUJD" })?.type, "image");
  assert.equal(chooseMimeOutput({ "text/plain": "p", "text/html": "<b>x</b>" })?.type, "html");
  assert.equal(chooseMimeOutput({ "application/json": { a: 1 }, "text/plain": "p" })?.type, "json");
  assert.deepEqual(chooseMimeOutput({ "text/plain": "\u001b[31mred\u001b[0m" }), { type: "text", text: "red" });
  assert.equal(chooseMimeOutput({ "image/png": "not base64!" }), null);
  assert.equal(stripAnsi("\u001b[1;32mok\u001b[0m"), "ok");
});

test("error outputs become ANSI-free traceback text", () => {
  const model = parseNotebook(nb([{ cell_type: "code", id: "e", source: "", outputs: [{ output_type: "error", ename: "E", evalue: "v", traceback: ["\u001b[31mBoom\u001b[0m"] }] }]));
  assert.deepEqual(model.cells[0]!.outputs, [{ type: "text", text: "Boom" }]);
});

test("HTML is sanitized: scripts, handlers, javascript URLs and unknown tags are removed", () => {
  const clean = sanitizeNotebookHtml('<div onclick="x()"><script>alert(1)</script><a href="javascript:alert(1)" title="t">l</a><img src="data:image/png;base64,AA==" onerror="x"><custom>k</custom><style>b{}</style></div>');
  assert.equal(clean, '<div><a title="t">l</a><img src="data:image/png;base64,AA==">k</div>');
});

test("diff reports added, removed, source and output changes by cell id", () => {
  const before = parseNotebook(nb([
    { cell_type: "code", id: "a", source: "1", outputs: [] },
    { cell_type: "code", id: "b", source: "2", outputs: [{ output_type: "stream", text: "x" }] },
    { cell_type: "code", id: "c", source: "3", outputs: [] },
  ]));
  const after = parseNotebook(nb([
    { cell_type: "code", id: "a", source: "1", outputs: [] },
    { cell_type: "code", id: "b", source: "2", outputs: [{ output_type: "stream", text: "y" }] },
    { cell_type: "code", id: "d", source: "4", outputs: [] },
  ]));
  assert.deepEqual(diffNotebooks(before, after).map((c) => `${c.type}:${c.id}`), ["unchanged:a", "outputs:b", "added:d", "removed:c"]);
  const edited = parseNotebook(nb([{ cell_type: "code", id: "a", source: "9", outputs: [] }]));
  assert.equal(diffNotebooks(before, edited)[0]!.type, "source");
});

import { buildElementSnapshot } from "../src/element-snapshot.js";
import { buildNotebookCellTarget, elementDocumentKindForPath, elementTargetLabel, resolveElementAnchor, type ElementSnapshot } from "../src/index.js";

const bytes = (cells: unknown[]) => new TextEncoder().encode(nb(cells));
const SHA = "a".repeat(64);

test("ipynb is a notebook element file; snapshot carries cells; comments anchor to a cell id", () => {
  assert.equal(elementDocumentKindForPath("/w/a.ipynb"), "notebook");
  const snapshot = buildElementSnapshot("/w/a.ipynb", "notebook", bytes([{ cell_type: "code", id: "c1", source: "x = 1", outputs: [] }, { cell_type: "markdown", id: "m1", source: "# T" }]));
  assert.deepEqual(snapshot.notebook?.cells.map((cell) => cell.id), ["c1", "m1"]);
  const target = buildNotebookCellTarget(snapshot, "c1");
  assert.equal(elementTargetLabel(target), "Notebook cell c1");
  assert.throws(() => buildNotebookCellTarget(snapshot, "nope"));
  assert.throws(() => buildElementSnapshot("/w/a.ipynb", "notebook", new TextEncoder().encode("{}")));
});

test("notebook cell resolution: unchanged current, edited stale, removed deleted, moved cell still current", () => {
  const snap = (cells: unknown[]): ElementSnapshot => buildElementSnapshot("/w/a.ipynb", "notebook", bytes(cells));
  const before = snap([{ cell_type: "code", id: "c1", source: "x = 1", outputs: [] }, { cell_type: "code", id: "c2", source: "y", outputs: [] }]);
  const anchor = { kind: "element" as const, path: "/w/a.ipynb", documentKind: "notebook" as const, documentSha256: SHA, target: buildNotebookCellTarget(before, "c1") };
  assert.equal(resolveElementAnchor(anchor, before).state, "current");
  assert.equal(resolveElementAnchor(anchor, snap([{ cell_type: "code", id: "c2", source: "y", outputs: [] }, { cell_type: "code", id: "c1", source: "x = 1", outputs: [] }])).state, "current");
  assert.equal(resolveElementAnchor(anchor, snap([{ cell_type: "code", id: "c1", source: "x = 2", outputs: [] }])).state, "stale");
  assert.equal(resolveElementAnchor(anchor, snap([{ cell_type: "code", id: "c2", source: "y", outputs: [] }])).state, "deleted");
});
