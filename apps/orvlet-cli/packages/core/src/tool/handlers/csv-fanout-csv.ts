// A small RFC 4180 CSV reader and writer for CsvFanout (specs/subagent-delegation-controls.md).
// Quoted fields may hold commas, quotes ("") and line breaks; a UTF-8 byte order mark is dropped.

export interface ParsedCsv {
  header: string[];
  rows: string[][];
}

export class CsvFormatError extends Error {
  override readonly name = "CsvFormatError";
}

export function parseCsv(text: string): ParsedCsv {
  const source = text.replace(/^﻿/u, "");
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "" && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
      fieldStarted = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      fieldStarted = false;
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (inQuotes) throw new CsvFormatError("The CSV has an unterminated quoted field.");
  if (field !== "" || fieldStarted || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const nonEmpty = records.filter((row) => !(row.length === 1 && row[0] === ""));
  const header = nonEmpty.shift();
  if (!header || header.every((name) => name.trim() === "")) throw new CsvFormatError("The CSV has no header line.");
  const names = header.map((name) => name.trim());
  if (new Set(names).size !== names.length) throw new CsvFormatError("The CSV header has a repeated column name.");
  if (names.some((name) => name === "")) throw new CsvFormatError("The CSV header has an empty column name.");
  return { header: names, rows: nonEmpty.map((row) => names.map((_, column) => row[column] ?? "")) };
}

function csvField(value: string): string {
  return /[",\r\n]/u.test(value) || value !== value.trim() ? `"${value.replace(/"/gu, '""')}"` : value;
}

/**
 * A spreadsheet runs a cell that starts with = + - or @ as a formula; a result copied from a model
 * or a web page must not become one, so such a cell is written with a leading apostrophe.
 */
export function guardSpreadsheetFormula(value: string): string {
  return /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
}

export function serializeCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  return `${[header, ...rows].map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}

/** Replaces `{{column}}` with the row's value; an unknown column is an error, never an empty string. */
export function renderRowTemplate(template: string, header: readonly string[], row: readonly string[]): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/gu, (_match, name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new CsvFormatError(`The template names a column that is not in the CSV: ${name}`);
    return row[index] ?? "";
  });
}

export function templateColumns(template: string): string[] {
  return [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)].map((match) => match[1]!);
}

/** "1m 20s" style remaining time, or undefined before the first row completes. */
export function formatEta(elapsedMs: number, done: number, total: number): string | undefined {
  if (done <= 0 || done >= total) return undefined;
  const remainingMs = (elapsedMs / done) * (total - done);
  const seconds = Math.max(1, Math.round(remainingMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
