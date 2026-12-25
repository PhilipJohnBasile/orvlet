// CSV and TSV for the file preview table (row 2479, specs/file-preview.md "Tables"): a small RFC 4180 reader with bounds.
export const DELIMITED_MAX_BYTES = 1_048_576;
export const DELIMITED_MAX_ROWS = 1000;
export const DELIMITED_MAX_COLUMNS = 64;
export const DELIMITED_MAX_CELL_CHARS = 512;

export interface DelimitedTable {
  header: string[];
  rows: string[][];
  /** Rows (or columns) left out by the bounds, so the view can say so. */
  truncated: { rows: number; columns: number; cells: boolean };
}

export type DelimitedParse = { ok: true; table: DelimitedTable } | { ok: false; message: string };

export function delimiterForPath(path: string | undefined): "," | "\t" | null {
  if (path === undefined) return null;
  if (/\.csv$/iu.test(path)) return ",";
  if (/\.tsv$/iu.test(path)) return "\t";
  return null;
}

/** Records of fields; quotes may hold the delimiter, line breaks and doubled quotes. An unterminated quote ends the file. */
export function parseDelimited(text: string, delimiter: "," | "\t"): DelimitedParse {
  if (new TextEncoder().encode(text).length > DELIMITED_MAX_BYTES) {
    return { ok: false, message: "This file is larger than 1 MiB, so the table is not shown. Use Source." };
  }
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let sawAny = false;
  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    if (!(record.length === 1 && record[0] === "")) records.push(record);
    record = [];
  };
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    sawAny = true;
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else quoted = false;
      } else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === delimiter) endField();
    else if (char === "\r") {
      if (source[index + 1] === "\n") index += 1;
      endRecord();
    } else if (char === "\n") endRecord();
    else field += char;
  }
  if (sawAny && (field !== "" || record.length > 0)) endRecord();
  if (records.length === 0) return { ok: false, message: "This file has no rows." };
  const widest = Math.max(...records.map((entry) => entry.length));
  const columns = Math.min(widest, DELIMITED_MAX_COLUMNS);
  let cutCells = false;
  const fit = (entry: string[]) =>
    Array.from({ length: columns }, (_, column) => {
      const value = entry[column] ?? "";
      if (value.length > DELIMITED_MAX_CELL_CHARS) {
        cutCells = true;
        return `${value.slice(0, DELIMITED_MAX_CELL_CHARS)}…`;
      }
      return value;
    });
  const [first, ...rest] = records;
  return {
    ok: true,
    table: {
      header: fit(first!),
      rows: rest.slice(0, DELIMITED_MAX_ROWS).map(fit),
      truncated: { rows: Math.max(0, rest.length - DELIMITED_MAX_ROWS), columns: widest - columns, cells: cutCells },
    },
  };
}
