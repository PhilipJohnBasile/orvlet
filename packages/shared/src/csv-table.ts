// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CSV and TSV tables for the element-feedback viewer (specs/csv-table-viewer.md): delimiter
// detection from the first rows, an RFC-4180 style parser and the conversion to the sheet cell map
// that cell comments anchor to. Pure; browser-safe.

export const CSV_TABLE_MAX_ROWS = 10_000;
export const CSV_TABLE_MAX_COLUMNS = 200;
export const CSV_TABLE_SHEET_NAME = "Table";

export type CsvDelimiter = "," | "\t" | ";" | "|";
const CANDIDATES: readonly CsvDelimiter[] = [",", "\t", ";", "|"];

/** Splits `text` into records with `delimiter`; quoted fields may hold delimiters, quotes ("") and line breaks. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let touched = false;
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (quoted) {
      if (char === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
      touched = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
      touched = true;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && body[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      touched = false;
    } else {
      field += char;
      touched = true;
    }
  }
  if (touched || field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * The delimiter of the first rows of `text`: the candidate that splits the sampled rows into the same
 * number (more than one) of fields most consistently; commas win ties. A text with no candidate
 * delimiter is read as a single column with a comma.
 */
export function sniffDelimiter(text: string, sampleRows = 20): CsvDelimiter {
  let best: CsvDelimiter = ",";
  let bestScore = 0;
  for (const candidate of CANDIDATES) {
    const rows = parseDelimited(text.slice(0, 200_000), candidate)
      .filter((row) => row.length > 1 || row[0] !== "")
      .slice(0, sampleRows);
    if (rows.length === 0) continue;
    const widths = new Map<number, number>();
    for (const row of rows) widths.set(row.length, (widths.get(row.length) ?? 0) + 1);
    let width = 0;
    let count = 0;
    for (const [candidateWidth, occurrences] of widths) {
      if (occurrences > count || (occurrences === count && candidateWidth > width)) {
        width = candidateWidth;
        count = occurrences;
      }
    }
    if (width < 2) continue;
    const score = count * 1000 + width;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

export function csvColumnName(index: number): string {
  let name = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

export interface CsvTable {
  delimiter: CsvDelimiter;
  rows: string[][];
  rowCount: number;
  columnCount: number;
  truncated: boolean;
}

/** Parses a CSV or TSV file; `.tsv` always uses a tab, every other file sniffs its delimiter. */
export function parseCsvTable(path: string, text: string): CsvTable {
  const delimiter: CsvDelimiter = path.toLowerCase().endsWith(".tsv") ? "\t" : sniffDelimiter(text);
  const all = parseDelimited(text, delimiter);
  let truncated = all.length > CSV_TABLE_MAX_ROWS;
  const rows = all.slice(0, CSV_TABLE_MAX_ROWS).map((row) => {
    if (row.length > CSV_TABLE_MAX_COLUMNS) truncated = true;
    return row.slice(0, CSV_TABLE_MAX_COLUMNS);
  });
  return { delimiter, rows, rowCount: rows.length, columnCount: rows.reduce((max, row) => Math.max(max, row.length), 0), truncated };
}

/** The sheet (A1 cell map) of a table: only non-empty cells, so cell comments use the sheet anchors. */
export function csvTableToSheet(table: CsvTable): { name: string; cells: Record<string, string>; truncated?: true } {
  const cells: Record<string, string> = {};
  table.rows.forEach((row, rowIndex) => {
    row.forEach((value, columnIndex) => {
      if (value !== "") cells[`${csvColumnName(columnIndex)}${rowIndex + 1}`] = value;
    });
  });
  return { name: CSV_TABLE_SHEET_NAME, cells, ...(table.truncated ? { truncated: true as const } : {}) };
}

/** A1 range of a rectangle of cells (zero-based, inclusive), as `B2:D5`, or one cell as `B2`. */
export function csvRectangleLabel(top: number, left: number, bottom: number, right: number): string {
  const first = `${csvColumnName(Math.min(left, right))}${Math.min(top, bottom) + 1}`;
  const last = `${csvColumnName(Math.max(left, right))}${Math.max(top, bottom) + 1}`;
  return first === last ? first : `${first}:${last}`;
}
