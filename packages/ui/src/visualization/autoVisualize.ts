// Autovisualiser (specs/inline-visualization.md): finds a table in text (CSV, TSV or a JSON array of
// flat objects) and proposes a chart in the Orvlet chart subset. Deterministic, local, no model call.
import { CHART_MAX_ROWS, toNumber, toTime } from "./chartSpec.js";

export type Cell = string | number | boolean | null;
export interface DataTable {
  columns: string[];
  rows: Array<Record<string, Cell>>;
}

export type ColumnKind = "number" | "date" | "category" | "id" | "empty";

const MAX_TEXT_CHARS = 512 * 1024;
const MAX_COLUMNS = 50;
const MAX_LINE_SERIES = 6;
const MAX_BAR_CATEGORIES = 60;

/** RFC 4180 parsing of delimited text into rows of fields. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field === "") quoted = true;
    else if (character === delimiter) {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += character;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => !(cells.length === 1 && cells[0]!.trim() === ""));
}

// "     1\tvalue" (Read) or "1→value" line-number prefixes.
const LINE_NUMBER = /^\s*\d+(?:\t|→)/;

function stripLineNumbers(lines: string[]): string[] {
  const numbered = lines.filter((line) => LINE_NUMBER.test(line)).length;
  return numbered >= Math.max(2, lines.length * 0.8) ? lines.map((line) => line.replace(LINE_NUMBER, "")) : lines;
}

function tableFromDelimited(text: string): DataTable | null {
  const lines = stripLineNumbers(text.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim() !== ""));
  for (const delimiter of ["\t", ","]) {
    // The longest run of lines with the same field count (at least a header and two rows).
    const candidates = lines.filter((line) => line.includes(delimiter));
    if (candidates.length < 3) continue;
    const parsed = parseDelimited(candidates.join("\n"), delimiter);
    const width = parsed[0]?.length ?? 0;
    if (width < 2 || width > MAX_COLUMNS) continue;
    const consistent = parsed.filter((cells) => cells.length === width);
    if (consistent.length < 3 || consistent.length < parsed.length * 0.9) continue;
    const header = consistent[0]!.map((name, index) => name.trim() || `column ${index + 1}`);
    if (new Set(header).size !== header.length) continue;
    // A header row is mostly not numbers.
    if (header.filter((name) => toNumber(name) !== null).length > header.length / 2) continue;
    const rows = consistent.slice(1, CHART_MAX_ROWS + 1).map((cells) =>
      Object.fromEntries(header.map((name, index) => [name, cells[index]!.trim()])),
    );
    return { columns: header, rows };
  }
  return null;
}

function isFlatObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => item === null || ["string", "number", "boolean"].includes(typeof item))
  );
}

function tableFromJson(text: string): DataTable | null {
  const trimmed = text.trim();
  let value: unknown;
  for (const candidate of [trimmed, trimmed.slice(Math.max(0, trimmed.search(/[[{]/)))]) {
    try {
      value = JSON.parse(candidate);
      break;
    } catch {
      value = undefined;
    }
  }
  if (value === undefined) return null;
  if (!Array.isArray(value) && typeof value === "object" && value !== null) {
    const arrays = Object.values(value).filter((item) => Array.isArray(item));
    if (arrays.length !== 1) return null;
    value = arrays[0];
  }
  if (!Array.isArray(value) || value.length < 2 || !value.every(isFlatObject)) return null;
  const columns: string[] = [];
  for (const row of value) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  if (columns.length < 1 || columns.length > MAX_COLUMNS) return null;
  const rows = value.slice(0, CHART_MAX_ROWS).map((row) =>
    Object.fromEntries(columns.map((column) => [column, (row[column] ?? null) as Cell])),
  );
  return { columns, rows };
}

/** A table in the text, or null. JSON is tried first, then TSV and CSV. */
export function detectTable(text: string): DataTable | null {
  if (!text || text.length > MAX_TEXT_CHARS) return null;
  return tableFromJson(text) ?? tableFromDelimited(text);
}

const DATE_TEXT = /^\d{4}-\d{2}(?:-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?$/;
const ID_NAME = /(?:^|[_\s-])(?:id|uuid|guid|key|hash|sha)$/i;
const YEAR_NAME = /(?:^|[_\s-])(?:year|yr|date|month|day|time|period)$/i;

export function columnKind(table: DataTable, column: string): ColumnKind {
  const values = table.rows.map((row) => row[column]).filter((value) => value !== null && value !== "");
  if (values.length === 0) return "empty";
  if (ID_NAME.test(column)) return "id";
  const dates = values.filter((value) => typeof value === "string" && DATE_TEXT.test(value.trim()) && toTime(value) !== null);
  if (dates.length >= values.length * 0.8) return "date";
  const numbers = values.map(toNumber).filter((value): value is number => value !== null);
  if (numbers.length >= values.length * 0.8) {
    const years = numbers.every((value) => Number.isInteger(value) && value >= 1900 && value <= 2100);
    if (years && YEAR_NAME.test(column)) return "date";
    return "number";
  }
  return "category";
}

function title(parts: string[]): string {
  const text = parts.join(" ");
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/** A Vega-Lite (Orvlet subset) object for the table, or null when no chart fits. */
export function proposeChart(table: DataTable): Record<string, unknown> | null {
  if (table.rows.length < 2) return null;
  const kinds = new Map(table.columns.map((column) => [column, columnKind(table, column)]));
  const numeric = table.columns.filter((column) => kinds.get(column) === "number");
  const dates = table.columns.filter((column) => kinds.get(column) === "date");
  const categories = table.columns.filter((column) => {
    if (kinds.get(column) !== "category") return false;
    const distinct = new Set(table.rows.map((row) => String(row[column] ?? ""))).size;
    return distinct >= 2 && distinct <= MAX_BAR_CATEGORIES;
  });
  if (numeric.length === 0) return null;

  if (dates.length > 0) {
    const date = dates[0]!;
    const measures = numeric.filter((column) => column !== date).slice(0, MAX_LINE_SERIES);
    if (measures.length === 0) return null;
    const values = table.rows.flatMap((row) =>
      measures.map((measure) => ({ [date]: row[date] ?? null, series: measure, value: toNumber(row[measure]) })),
    );
    return {
      $schema: "https://vega.github.io/schema/vega-lite/v5.json",
      title: title([measures.join(", "), "over", date]),
      data: { values: values.slice(0, CHART_MAX_ROWS) },
      mark: "line",
      encoding: {
        x: { field: date, type: "temporal", title: date },
        y: { field: "value", type: "quantitative", title: measures.length === 1 ? measures[0] : "Value" },
        ...(measures.length > 1 ? { color: { field: "series", title: "Series" } } : {}),
      },
    };
  }
  if (categories.length > 0) {
    const category = categories[0]!;
    const measure = numeric[0]!;
    return {
      $schema: "https://vega.github.io/schema/vega-lite/v5.json",
      title: title([measure, "by", category]),
      data: { values: table.rows.map((row) => ({ [category]: row[category] ?? null, [measure]: toNumber(row[measure]) })) },
      mark: "bar",
      encoding: {
        x: { field: category, type: "nominal", title: category },
        y: { field: measure, type: "quantitative", aggregate: "sum", title: measure },
      },
    };
  }
  if (numeric.length >= 2) {
    const [x, y] = numeric as [string, string];
    return {
      $schema: "https://vega.github.io/schema/vega-lite/v5.json",
      title: title([y, "vs", x]),
      data: { values: table.rows.map((row) => ({ [x]: toNumber(row[x]), [y]: toNumber(row[y]) })) },
      mark: "point",
      encoding: {
        x: { field: x, type: "quantitative", title: x },
        y: { field: y, type: "quantitative", title: y },
      },
    };
  }
  if (table.rows.length > 200) return null;
  const measure = numeric[0]!;
  return {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    title: measure,
    data: { values: table.rows.map((row, index) => ({ row: index + 1, [measure]: toNumber(row[measure]) })) },
    mark: "bar",
    encoding: {
      x: { field: "row", type: "ordinal", title: "Row" },
      y: { field: measure, type: "quantitative", title: measure },
    },
  };
}

/** Detects a table and proposes a chart; the JSON source of the proposal, or null. */
export function proposeChartSource(text: string): string | null {
  const table = detectTable(text);
  if (!table) return null;
  const chart = proposeChart(table);
  return chart ? JSON.stringify(chart, null, 2) : null;
}
