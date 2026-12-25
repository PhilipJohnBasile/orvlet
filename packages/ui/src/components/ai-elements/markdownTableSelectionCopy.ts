// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Structured multi-cell copy for rendered chat Markdown tables (row #3404,
// specs/council-cpu-workbench-differentiators.md).
import { serializeChatTable } from "@orvlet/shared/workbench/composer-reclaim-and-scoping";

export interface StructuredTableSelectionPayload {
  readonly tsv: string;
  readonly markdown: string;
  readonly html: string;
  readonly rowCount: number;
  readonly cellCount: number;
}

export interface TableSelectionCellLike {
  readonly tagName: string;
  readonly textContent: string | null;
}

export interface TableSelectionRowLike {
  readonly cells: readonly TableSelectionCellLike[];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function normalizeCellText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\r\n|\r/gu, "\n").replace(/\s*\n\s*/gu, " ").trim();
}

/**
 * Formats a selected matrix of table rows/cells into TSV, aligned Markdown, and minimal HTML.
 * Returns `null` when fewer than 2 cells were selected so single-cell native copy stays intact.
 */
export function formatStructuredTableRowsForCopy(
  selectedRows: readonly TableSelectionRowLike[],
): StructuredTableSelectionPayload | null {
  const nonEmptyRows = selectedRows.filter((row) => row.cells.length > 0);
  const cellCount = nonEmptyRows.reduce((sum, row) => sum + row.cells.length, 0);
  if (cellCount < 2) return null;

  const matrix = nonEmptyRows.map((row) => row.cells.map((cell) => normalizeCellText(cell.textContent)));
  const maxCols = Math.max(...matrix.map((row) => row.length));
  const padded = matrix.map((row) =>
    row.length < maxCols ? [...row, ...Array.from({ length: maxCols - row.length }, () => "")] : row,
  );

  const [firstRow = [], ...restRows] = padded;
  const tsv = serializeChatTable(firstRow, restRows, "tsv");
  const markdown = serializeChatTable(firstRow, restRows, "markdown");
  const htmlRows = nonEmptyRows.map((row) => {
    const cells = row.cells
      .map((cell) => {
        const tag = cell.tagName.toUpperCase() === "TH" ? "th" : "td";
        return `<${tag}>${escapeHtml(normalizeCellText(cell.textContent))}</${tag}>`;
      })
      .join("");
    return `<tr>${cells}</tr>`;
  });
  const html = `<table><tbody>${htmlRows.join("")}</tbody></table>`;

  return { tsv, markdown, html, rowCount: nonEmptyRows.length, cellCount };
}

/**
 * Extracts a structured multi-cell copy payload from the active browser Selection inside `table`.
 * Returns `null` for collapsed or single-cell selections so default browser copy behavior runs.
 */
export function extractStructuredTableSelectionCopy(
  table: HTMLTableElement,
  selection: Selection | null,
): StructuredTableSelectionPayload | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const selectedRows: TableSelectionRowLike[] = [];
  const rows = Array.from(table.querySelectorAll("tr"));
  for (const row of rows) {
    const rowCells: TableSelectionCellLike[] = [];
    for (const cell of Array.from(row.children)) {
      const tag = cell.tagName.toUpperCase();
      if (tag !== "TH" && tag !== "TD") continue;
      if (selection.containsNode(cell, true)) {
        rowCells.push({ tagName: tag, textContent: cell.textContent });
      }
    }
    if (rowCells.length > 0) {
      selectedRows.push({ cells: rowCells });
    }
  }
  return formatStructuredTableRowsForCopy(selectedRows);
}
