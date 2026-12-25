// Notebook viewer (specs/notebook-viewer.md, row 2076).
// Run with: cd packages/ui && pnpm exec tsx --test test/notebookView.row2076.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { buildElementSnapshot } from "@orvlet/shared/element-snapshot";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { NotebookElements } from "../src/review/NotebookView.js";

void testDom;

const snap = (cells: unknown[]) => buildElementSnapshot("/w/a.ipynb", "notebook", new TextEncoder().encode(JSON.stringify({ nbformat: 4, metadata: {}, cells })));

test("renders code cells with sanitized outputs, comments by cell id, and diffs against the baseline", async () => {
  const base = snap([
    { cell_type: "code", id: "c1", execution_count: 1, source: "print(1)", outputs: [{ output_type: "stream", text: "1\n" }] },
    { cell_type: "code", id: "c2", source: "gone", outputs: [] },
  ]);
  const next = snap([
    {
      cell_type: "code", id: "c1", execution_count: 2, source: "print(1)",
      outputs: [{ output_type: "display_data", data: { "text/html": '<b onclick="x()">bold</b><script>alert(1)</script>' } }],
    },
    { cell_type: "code", id: "c3", source: "new", outputs: [{ output_type: "display_data", data: { "image/png": "QUJD" } }] },
  ]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const chosen: unknown[] = [];
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <NotebookElements snapshot={next} baseline={base} comments={[]} onChoose={(build) => chosen.push(build())} />
      </OrvletIntlProvider>,
    ),
  );
  const cells = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="notebook-cell"]'));
  assert.deepEqual(cells.map((cell) => [cell.dataset.cellId, cell.dataset.change]), [["c1", "outputs"], ["c3", "added"]]);
  assert.match(host.querySelector('[data-testid="notebook-removed"]')!.textContent ?? "", /c2/u);
  assert.ok(host.querySelector("b")?.textContent === "bold");
  assert.equal(host.querySelector("script"), null);
  assert.equal(host.querySelector("b")?.getAttribute("onclick"), null);
  assert.ok(host.querySelector('img[src^="data:image/png;base64,"]'));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[data-testid="notebook-comment-cell"]')[1]!.click());
  assert.deepEqual(chosen[0], { type: "notebookCell", cellId: "c3", cellKind: "code", source: "new" });
  await act(async () => root.unmount());
});
