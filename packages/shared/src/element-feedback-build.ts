// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Comment-target builders for sheet rectangles, PDF page regions and notebook cells
// (specs/csv-table-viewer.md, specs/pdf-region-comments.md, specs/notebook-viewer.md).
import {
  elementCellColumn,
  elementCellRow,
  elementColumnIndex,
  elementColumnName,
  elementRectangleText,
} from "./element-feedback-cell.js";
import {
  ELEMENT_CELL_REFERENCE_PATTERN,
  ELEMENT_FEEDBACK_VALUE_MAX_CHARS,
  buildCellTarget,
  type CellElementTarget,
  type ElementSnapshot,
  type NotebookCellElementTarget,
  type PdfRegionElementTarget,
} from "./element-feedback.js";

/** A comment target for the rectangle of cells between two corners (any order); one cell gives the plain cell target. */
export function buildCellRangeTarget(sheet: { name: string; cells: Record<string, string>; truncated?: true }, first: string, second: string): CellElementTarget {
  const a = first.toUpperCase();
  const b = second.toUpperCase();
  if (!ELEMENT_CELL_REFERENCE_PATTERN.test(a) || !ELEMENT_CELL_REFERENCE_PATTERN.test(b)) throw new Error("That is not a cell reference.");
  const topRow = Math.min(elementCellRow(a), elementCellRow(b));
  const bottomRow = Math.max(elementCellRow(a), elementCellRow(b));
  const left = Math.min(elementColumnIndex(elementCellColumn(a)), elementColumnIndex(elementCellColumn(b)));
  const right = Math.max(elementColumnIndex(elementCellColumn(a)), elementColumnIndex(elementCellColumn(b)));
  const topLeft = `${elementColumnName(left)}${topRow}`;
  const bottomRight = `${elementColumnName(right)}${bottomRow}`;
  if (topLeft === bottomRight) return buildCellTarget(sheet, topLeft);
  const base = buildCellTarget(sheet, topLeft);
  return { ...base, endCell: bottomRight, value: elementRectangleText(sheet.cells, topLeft, bottomRight).slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) };
}

/** A comment target for a rectangle (fractions of the page) of one PDF page. */
export function buildPdfRegionTarget(snapshot: ElementSnapshot, region: { page: number; x: number; y: number; w: number; h: number }): PdfRegionElementTarget {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const x = clamp(region.x);
  const y = clamp(region.y);
  const w = Math.min(clamp(region.w), 1 - x);
  const h = Math.min(clamp(region.h), 1 - y);
  if (!(w > 0) || !(h > 0)) throw new Error("Draw a rectangle on the page first.");
  return { type: "pdfRegion", pdfSha256: snapshot.sha256, page: region.page, x, y, w, h };
}

/** A comment target for one notebook cell, by id. */
export function buildNotebookCellTarget(snapshot: ElementSnapshot, cellId: string): NotebookCellElementTarget {
  const cell = snapshot.notebook?.cells.find((entry) => entry.id === cellId);
  if (!cell) throw new Error("That cell is not in the notebook.");
  return { type: "notebookCell", cellId: cell.id, cellKind: cell.kind, source: cell.source.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) };
}
