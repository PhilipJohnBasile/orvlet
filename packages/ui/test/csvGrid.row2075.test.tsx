// CSV grid: virtualized rows, fixed header, rectangle selection (specs/csv-table-viewer.md, row 2075).
// Run with: cd packages/ui && pnpm exec tsx --test test/csvGrid.row2075.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { CsvGrid, csvGridWindow } from "../src/review/CsvGrid.js";

void testDom;

const big: Record<string, string> = {};
for (let row = 1; row <= 5000; row += 1) for (let column = 0; column < 4; column += 1) big[`${String.fromCharCode(65 + column)}${row}`] = row === 1 ? `h${column}` : `r${row}c${column}`;

test("window math keeps only visible rows and columns", () => {
  const view = csvGridWindow(0, 0, 900, 380, 5000, 4);
  assert.ok(view.lastRow < 30);
  assert.equal(view.firstRow, 0);
  const scrolled = csvGridWindow(28 * 2500, 0, 900, 380, 5000, 4);
  assert.ok(scrolled.firstRow >= 2490 && scrolled.lastRow <= 2530);
});

test("5000-row table renders a few dozen cells, pins the first row, and comments on a dragged rectangle", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const chosen: unknown[] = [];
  await act(async () => root.render(<CsvGrid sheet={{ name: "Table", cells: big }} commented={new Set()} onChoose={(build) => chosen.push(build())} />));
  const cells = host.querySelectorAll('[data-testid="csv-grid-cell"]');
  assert.ok(cells.length > 0 && cells.length < 300, `rendered ${cells.length}`);
  assert.ok(host.querySelector('[data-cell="Table!A1"]'), "first row is pinned");
  assert.equal(host.querySelector('[data-cell="Table!A4000"]'), null, "far rows are not in the DOM");
  assert.match(host.querySelector('[data-testid="csv-grid-summary"]')!.textContent ?? "", /5000 rows × 4 columns/u);

  const button = host.querySelector<HTMLButtonElement>('[data-testid="csv-grid-comment-selection"]')!;
  assert.equal(button.disabled, true);
  const down = (el: Element, init: object = {}) => el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, ...init }));
  await act(async () => down(host.querySelector('[data-cell="Table!A3"]')!));
  await act(async () => {
    host.querySelector('[data-cell="Table!B5"]')!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, buttons: 1 }));
  });
  await act(async () => void host.querySelector('[data-testid="csv-grid-viewport"]')!.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Comment on A3:B5");
  await act(async () => button.click());
  const target = chosen[0] as { cell: string; endCell: string; value: string };
  assert.equal(target.cell, "A3");
  assert.equal(target.endCell, "B5");
  assert.equal(target.value, "r3c0\tr3c1\nr4c0\tr4c1\nr5c0\tr5c1");
  await act(async () => root.unmount());
});

test("scrolling swaps the rendered rows", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<CsvGrid sheet={{ name: "Table", cells: big }} commented={new Set()} onChoose={() => undefined} />));
  const viewport = host.querySelector<HTMLElement>('[data-testid="csv-grid-viewport"]')!;
  viewport.scrollTop = 28 * 3000;
  await act(async () => void viewport.dispatchEvent(new Event("scroll", { bubbles: true })));
  assert.ok(host.querySelector('[data-cell="Table!A3001"]'));
  assert.equal(host.querySelector('[data-cell="Table!A10"]'), null);
  assert.ok(host.querySelector('[data-cell="Table!A1"]'), "header row stays");
  await act(async () => root.unmount());
});
