// Resolution of a sheet cell anchor (specs/element-feedback.md, "Cell"): a dimension with a key
// (a row label or column header that was unique when the comment was made) is located by that key
// and must still be unique; a dimension without one stays at its position and must keep its
// fingerprint. Anything that cannot be located without guessing is stale, never moved. Pure.
import { elementCellColumn, elementCellFingerprint, elementCellRow, elementColumnIndex, elementColumnName, elementRectangleText } from "./element-feedback-cell.js";
import { ELEMENT_FEEDBACK_VALUE_MAX_CHARS, type CellElementTarget, type ElementResolution, type ElementSnapshot } from "./element-feedback.js";

function lineWithLabel(cells: Record<string, string>, line: "row" | "column", label: string): number | string | null | "ambiguous" {
  let found: number | string | null = null;
  for (const [reference, value] of Object.entries(cells)) {
    if (value !== label) continue;
    const here = line === "row" ? (elementCellColumn(reference) === "A" ? elementCellRow(reference) : null) : elementCellRow(reference) === 1 ? elementCellColumn(reference) : null;
    if (here === null) continue;
    if (found !== null) return "ambiguous";
    found = here;
  }
  return found;
}

export function resolveCellTarget(target: CellElementTarget, snapshot: ElementSnapshot): ElementResolution {
  const sheet = snapshot.sheets?.find((entry) => entry.name === target.sheet);
  if (!sheet) return { state: "deleted", detail: `The sheet "${target.sheet}" no longer exists.` };
  const valueAt = (reference: string) => sheet.cells[reference] ?? "";
  // Anchors without fingerprints predate the uniqueness check: their keys may have been duplicates.
  const legacy = target.rowFingerprint === undefined && target.columnFingerprint === undefined;
  let row = elementCellRow(target.cell);
  let column = elementCellColumn(target.cell);
  if (sheet.truncated && (target.rowKey !== undefined || target.columnKey !== undefined)) {
    return {
      state: "stale",
      detail: `The sheet "${target.sheet}" is too large to read in full, so the comment's row or column label cannot be checked as unique. Choose the cell again.`,
    };
  }
  if (target.rowKey !== undefined) {
    const found = lineWithLabel(sheet.cells, "row", target.rowKey);
    if (found === null) return { state: "deleted", detail: `The row "${target.rowKey}" is no longer in the sheet.` };
    if (found === "ambiguous") return { state: "stale", detail: `More than one row is labelled "${target.rowKey}". Choose the cell again.` };
    row = found as number;
  }
  if (target.columnKey !== undefined) {
    const found = lineWithLabel(sheet.cells, "column", target.columnKey);
    if (found === null) return { state: "deleted", detail: `The column "${target.columnKey}" is no longer in the sheet.` };
    if (found === "ambiguous") return { state: "stale", detail: `More than one column is labelled "${target.columnKey}". Choose the cell again.` };
    column = found as string;
  }
  const reference = `${column}${row}`;
  // A rectangle keeps its size: its bottom-right corner follows the (possibly moved) top-left cell.
  const endReference = target.endCell
    ? `${elementColumnName(elementColumnIndex(column) + elementColumnIndex(elementCellColumn(target.endCell)) - elementColumnIndex(elementCellColumn(target.cell)))}${row + elementCellRow(target.endCell) - elementCellRow(target.cell)}`
    : undefined;
  const value = endReference ? elementRectangleText(sheet.cells, reference, endReference) : valueAt(reference);
  const label = `${target.sheet}!${endReference ? `${reference}:${endReference}` : reference}`;
  const location: CellElementTarget = {
    ...target,
    cell: reference,
    ...(endReference ? { endCell: endReference } : {}),
    value: value.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
  };
  if (!value.replace(/[\t\n]/gu, "")) return { state: "deleted", detail: `The cell ${label} is now empty.` };
  for (const line of ["row", "column"] as const) {
    const key = line === "row" ? target.rowKey : target.columnKey;
    const fingerprint = line === "row" ? target.rowFingerprint : target.columnFingerprint;
    if (key !== undefined || fingerprint === undefined || elementCellFingerprint(sheet.cells, line, reference) === fingerprint) continue;
    return {
      state: "stale",
      detail: `The ${line} at ${label} changed since the comment. Its label was not unique, so the comment is anchored by position; check that this is still the right ${line}.`,
      location,
    };
  }
  const moved = reference !== target.cell;
  const sameValue = value.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) === target.value;
  if (moved && legacy) {
    return { state: "stale", detail: `The comment's labels may not have been unique when it was made; check that ${label} is the right cell.`, location };
  }
  if (sameValue) {
    return moved ? { state: "moved", detail: `The cell moved to ${label}.`, location } : { state: "current", detail: "The cell is unchanged.", location: target };
  }
  return {
    state: "stale",
    detail: moved ? `The cell moved to ${label} and its value changed from "${target.value}" to "${value}".` : `The value changed from "${target.value}" to "${value}".`,
    location,
  };
}

/** The anchor fields an EditDocumentElements cell edit may carry (from the feedback item's edit target). */
export interface CellEditAnchor {
  sheet: string;
  cell: string;
  value?: string;
  row_key?: string;
  column_key?: string;
  row_fingerprint?: string;
  column_fingerprint?: string;
}

/**
 * Why a cell edit with anchor fields may not be applied (null: it may). The edit's cell must resolve
 * as current: a key that is no longer unique, a changed fingerprint or a moved cell is refused.
 */
export function cellEditAnchorProblem(snapshot: ElementSnapshot, edit: CellEditAnchor): string | null {
  if (edit.row_key === undefined && edit.column_key === undefined && edit.row_fingerprint === undefined && edit.column_fingerprint === undefined) return null;
  const resolution = resolveCellTarget(
    {
      type: "cell",
      sheet: edit.sheet,
      cell: edit.cell,
      value: edit.value ?? snapshot.sheets?.find((entry) => entry.name === edit.sheet)?.cells[edit.cell] ?? "",
      ...(edit.row_key !== undefined ? { rowKey: edit.row_key } : {}),
      ...(edit.column_key !== undefined ? { columnKey: edit.column_key } : {}),
      ...(edit.row_fingerprint !== undefined ? { rowFingerprint: edit.row_fingerprint } : {}),
      ...(edit.column_fingerprint !== undefined ? { columnFingerprint: edit.column_fingerprint } : {}),
    },
    snapshot,
  );
  if (resolution.state === "current") return null;
  return `The cell ${edit.sheet}!${edit.cell} cannot be edited without guessing (${resolution.detail}) Re-read the workbook and ask for a re-anchored comment.`;
}
