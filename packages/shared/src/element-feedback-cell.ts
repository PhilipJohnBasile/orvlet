// Sheet cell anchoring helpers (specs/element-feedback.md, "Cell"): A1 references, whether a row
// label or column header is unique in the sheet, and the fingerprint of a cell's row or column that
// keeps a position-anchored cell from following an unrelated row. Pure; browser-safe; no imports so
// both the target builder and the resolver can use it without a dependency cycle.

export const ELEMENT_CELL_FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/u;

export function elementCellColumn(reference: string): string {
  return /^[A-Z]+/u.exec(reference)?.[0] ?? "";
}

export function elementCellRow(reference: string): number {
  return Number.parseInt(/[0-9]+$/u.exec(reference)?.[0] ?? "0", 10);
}

/** The 1-based index of a column (`A` = 1, `AA` = 27). */
export function elementColumnIndex(column: string): number {
  let index = 0;
  for (const letter of column) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

/** How many rows of the sheet have this column-A label, or columns this row-1 header. */
export function elementCellLabelCount(cells: Record<string, string>, line: "row" | "column", label: string): number {
  let count = 0;
  for (const [reference, value] of Object.entries(cells)) {
    if (value !== label) continue;
    if (line === "row" ? elementCellColumn(reference) === "A" : elementCellRow(reference) === 1) count += 1;
  }
  return count;
}

function fnv1a(text: string, basis: number): string {
  let hash = basis >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The fingerprint of the row (or column) through `reference`: the non-empty values of that row (or
 * column), each paired with its column (or row) offset from `reference`, the cell itself excluded.
 * The offsets keep two rows with the same values in different columns apart.
 */
export function elementCellFingerprint(cells: Record<string, string>, line: "row" | "column", reference: string): string {
  const row = elementCellRow(reference);
  const column = elementCellColumn(reference);
  const columnIndex = elementColumnIndex(column);
  const entries: Array<[number, string]> = [];
  for (const [other, value] of Object.entries(cells)) {
    if (other === reference || value === "") continue;
    if (line === "row" && elementCellRow(other) === row) entries.push([elementColumnIndex(elementCellColumn(other)) - columnIndex, value]);
    if (line === "column" && elementCellColumn(other) === column) entries.push([elementCellRow(other) - row, value]);
  }
  entries.sort((left, right) => left[0] - right[0]);
  const text = JSON.stringify(entries);
  return fnv1a(text, 0x811c9dc5) + fnv1a(`${text.length}:${text}`, 0x050c5d1f);
}

/** The column letters of a 1-based column index (1 = `A`, 27 = `AA`). */
export function elementColumnName(index: number): string {
  let name = "";
  for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

/** The text of the rectangle between two cells: rows separated by a newline, cells by a tab. */
export function elementRectangleText(cells: Record<string, string>, topLeft: string, bottomRight: string): string {
  const firstRow = elementCellRow(topLeft);
  const lastRow = elementCellRow(bottomRight);
  const firstColumn = elementColumnIndex(elementCellColumn(topLeft));
  const lastColumn = elementColumnIndex(elementCellColumn(bottomRight));
  const rows: string[] = [];
  for (let row = firstRow; row <= lastRow; row += 1) {
    const values: string[] = [];
    for (let column = firstColumn; column <= lastColumn; column += 1) values.push(cells[`${elementColumnName(column)}${row}`] ?? "");
    rows.push(values.join("\t"));
  }
  return rows.join("\n");
}
