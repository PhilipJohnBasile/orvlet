/**
 * Delimited dataset decoding for the reconciliation review (specs/qualitative-research-coding.md,
 * "Reconciliation"): CSV, TSV, JSON (array of objects) or JSON lines into string rows with
 * per-row errors. Pure; the CLI reads the file and checks its size first.
 */
import { RESEARCH_RECONCILE_MAX_ROWS, type ReconcileFormat } from "./research-reconcile-schema.js";

export interface DelimitedDecodeError {
  row: number;
  message: string;
}

export interface DecodedDataset {
  columns: string[];
  rows: Record<string, string>[];
  errors: DelimitedDecodeError[];
}

const stripBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Splits delimited text into records of raw fields (quotes may contain the separator and newlines). */
function splitRecords(text: string, separator: string): { fields: string[]; row: number }[] {
  const records: { fields: string[]; row: number }[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let row = 1;
  let startRow = 1;
  const push = () => {
    fields.push(field);
    field = "";
  };
  const endRecord = () => {
    push();
    records.push({ fields, row: startRow });
    fields = [];
    startRow = row;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else inQuotes = false;
      } else {
        if (char === "\n") row += 1;
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") inQuotes = true;
    else if (char === separator) push();
    else if (char === "\r") {
      if (text[index + 1] === "\n") index += 1;
      row += 1;
      endRecord();
    } else if (char === "\n") {
      row += 1;
      endRecord();
    } else field += char;
  }
  if (inQuotes) {
    throw new DelimitedDecodeFailure(startRow, "a quoted field is not closed");
  }
  if (field !== "" || fields.length > 0) endRecord();
  return records;
}

class DelimitedDecodeFailure extends Error {
  constructor(
    readonly row: number,
    readonly detail: string,
  ) {
    super(detail);
  }
}

/** JSON and JSON lines rows are normalized to string values. */
function objectToStringRow(value: Record<string, unknown>): Record<string, string> {
  const row: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    row[key] = entry === null || entry === undefined ? "" : typeof entry === "string" ? entry : JSON.stringify(entry);
  }
  return row;
}

/**
 * Decodes CSV, TSV, JSON (array of objects) or JSON lines. Quoted fields, embedded newlines, CRLF
 * and a BOM are handled; malformed quoting and duplicate headers refuse the file (one error, no
 * rows). JSON-lines rows that are not objects are decode errors for that row.
 */
export function decodeDelimited(input: {
  text: string;
  format: ReconcileFormat;
  maxRows?: number;
}): DecodedDataset {
  const maxRows = input.maxRows ?? RESEARCH_RECONCILE_MAX_ROWS;
  const text = stripBom(input.text);
  if (input.format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { columns: [], rows: [], errors: [{ row: 1, message: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` }] };
    }
    if (!Array.isArray(parsed)) return { columns: [], rows: [], errors: [{ row: 1, message: "a JSON dataset must be an array of objects" }] };
    const rows: Record<string, string>[] = [];
    const errors: DelimitedDecodeError[] = [];
    const columns = new Set<string>();
    for (const [index, entry] of parsed.entries()) {
      if (rows.length >= maxRows) {
        errors.push({ row: index + 1, message: `more than ${maxRows} rows` });
        break;
      }
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        errors.push({ row: index + 1, message: "a JSON row is not an object" });
        continue;
      }
      const row = objectToStringRow(entry as Record<string, unknown>);
      for (const key of Object.keys(row)) columns.add(key);
      rows.push(row);
    }
    return { columns: [...columns], rows, errors };
  }
  if (input.format === "jsonl") {
    const rows: Record<string, string>[] = [];
    const errors: DelimitedDecodeError[] = [];
    const columns = new Set<string>();
    for (const [index, line] of text.split("\n").entries()) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      if (rows.length >= maxRows) {
        errors.push({ row: index + 1, message: `more than ${maxRows} rows` });
        break;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        errors.push({ row: index + 1, message: "a JSON-lines row is not valid JSON" });
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        errors.push({ row: index + 1, message: "a JSON-lines row is not an object" });
        continue;
      }
      const row = objectToStringRow(parsed as Record<string, unknown>);
      for (const key of Object.keys(row)) columns.add(key);
      rows.push(row);
    }
    return { columns: [...columns], rows, errors };
  }
  let records: { fields: string[]; row: number }[];
  try {
    records = splitRecords(text, input.format === "tsv" ? "\t" : ",");
  } catch (error) {
    const failure = error instanceof DelimitedDecodeFailure ? error : new DelimitedDecodeFailure(1, String(error));
    return { columns: [], rows: [], errors: [{ row: failure.row, message: failure.detail }] };
  }
  const header = records[0];
  if (!header) return { columns: [], rows: [], errors: [] };
  const seen = new Set<string>();
  for (const name of header.fields) {
    if (seen.has(name)) return { columns: [], rows: [], errors: [{ row: header.row, message: `duplicate column ${JSON.stringify(name)} in the header` }] };
    seen.add(name);
  }
  const columns = header.fields;
  const rows: Record<string, string>[] = [];
  const errors: DelimitedDecodeError[] = [];
  for (const record of records.slice(1)) {
    if (record.fields.length !== columns.length) {
      errors.push({ row: record.row, message: `expected ${columns.length} fields, found ${record.fields.length}` });
      continue;
    }
    if (rows.length >= maxRows) {
      errors.push({ row: record.row, message: `more than ${maxRows} rows` });
      break;
    }
    const row: Record<string, string> = {};
    for (const [index, name] of columns.entries()) row[name] = record.fields[index]!;
    rows.push(row);
  }
  return { columns, rows, errors };
}
