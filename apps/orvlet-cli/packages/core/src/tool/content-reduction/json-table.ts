// JSON arrays as tables: first, last, error and outlier rows.
import {
  HEAD_CONTEXT_LINES,
  isCriticalLogLine,
  MAX_ERROR_CELL_CHARS,
  MAX_JSON_PARSE_CHARS,
  MAX_LINE_CHARS,
  MAX_OUTLIER_ROWS,
  MAX_TABLE_CELL_CHARS,
  MAX_TABLE_COLUMNS,
  NOTE_OVERHEAD_CHARS,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
} from "./shared.js";

// JSON arrays as tables
// --------------------------------------------------------------------------------------------

export interface JsonArrayLocation {
  path: string;
  items: unknown[];
}

export function parseJsonArray(content: string): JsonArrayLocation | undefined {
  if (content.length > MAX_JSON_PARSE_CHARS) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (Array.isArray(value)) return value.length > 0 ? { path: "$", items: value } : undefined;
  if (value === null || typeof value !== "object") return undefined;
  // The largest array property at the top level (`{"items": [...], "total": 3}`).
  let best: JsonArrayLocation | undefined;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(child) && child.length > 0 && (!best || child.length > best.items.length)) {
      best = { path: `$.${key}`, items: child };
    }
  }
  return best;
}

export const ERROR_KEY = /^(?:error|errors|err|exception|failure|failures|stack|stacktrace|stderr)$/i;

/** Whether a JSON row reports a failure (exported for the corpus oracle). */
export function isErrorJsonRow(row: unknown): boolean {
  if (row === null || typeof row !== "object") {
    return typeof row === "string" && isCriticalLogLine(row);
  }
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    if (ERROR_KEY.test(key) && value !== null && value !== undefined && value !== false && value !== "" && !(Array.isArray(value) && value.length === 0)) {
      return true;
    }
    if (/^(?:ok|success|passed)$/i.test(key) && value === false) return true;
    if (/^(?:status|statusCode|status_code|code)$/i.test(key) && typeof value === "number" && value >= 400 && value < 600) return true;
    if (/^(?:status|state|result|outcome|level|severity)$/i.test(key) && typeof value === "string" && /^(?:error|errored|fail|failed|failure|fatal|critical|crashed|panic)$/i.test(value)) return true;
    if (typeof value === "string" && /^(?:message|msg|detail|reason)$/i.test(key) && isCriticalLogLine(value)) return true;
  }
  return false;
}

export function reduceJsonTable(
  content: string,
  totalLines: number,
  budget: ToolOutputReductionBudget,
): ToolOutputReducedView | undefined {
  const location = parseJsonArray(content);
  if (!location) return undefined;
  const { items } = location;
  const objectRows = items.filter((item) => item !== null && typeof item === "object" && !Array.isArray(item));
  const tabular = objectRows.length >= items.length / 2;
  const columns: string[] = [];
  if (tabular) {
    for (const row of objectRows) {
      for (const key of Object.keys(row as Record<string, unknown>)) {
        if (!columns.includes(key)) columns.push(key);
      }
    }
  }
  const shownColumns = columns.slice(0, MAX_TABLE_COLUMNS);
  const errorRows: number[] = [];
  items.forEach((item, index) => {
    if (isErrorJsonRow(item)) errorRows.push(index);
  });
  const outliers = tabular ? findOutlierRows(items, columns) : new Map<number, string>();
  const contextRows = new Set<number>();
  for (let i = 0; i < Math.min(HEAD_CONTEXT_LINES, items.length); i += 1) contextRows.add(i);
  for (let i = Math.max(0, items.length - 3); i < items.length; i += 1) contextRows.add(i);

  const renderRow = (index: number, critical: boolean): string => {
    const item = items[index];
    const cap = critical ? MAX_ERROR_CELL_CHARS : MAX_TABLE_CELL_CHARS;
    const note = outliers.get(index);
    if (!tabular || item === null || typeof item !== "object" || Array.isArray(item)) {
      return `| ${index} | ${cell(item, critical ? MAX_LINE_CHARS : cap * 3)} |${note ? ` outlier: ${note}` : ""}`;
    }
    const record = item as Record<string, unknown>;
    const cells = shownColumns.map((column) =>
      column in record ? cell(record[column], ERROR_KEY.test(column) || critical ? cap : MAX_TABLE_CELL_CHARS) : "",
    );
    // Error fields outside the shown columns are appended so the failure is never hidden.
    const extra = critical
      ? columns
          .slice(MAX_TABLE_COLUMNS)
          .filter((column) => column in record && (ERROR_KEY.test(column) || /^(?:message|msg|status|ok|success)$/i.test(column)))
          .map((column) => `${column}=${cell(record[column], MAX_ERROR_CELL_CHARS)}`)
      : [];
    return `| ${index} | ${cells.join(" | ")} |${extra.length > 0 ? ` ${extra.join(" ")}` : ""}${note ? ` outlier: ${note}` : ""}`;
  };

  const shownRows = new Set<number>();
  const omittedErrorRows: number[] = [];
  let criticalUsed = 0;
  for (const index of errorRows) {
    const cost = renderRow(index, true).length + 1 + NOTE_OVERHEAD_CHARS;
    if (criticalUsed + cost > budget.criticalChars) {
      omittedErrorRows.push(index);
      continue;
    }
    criticalUsed += cost;
    shownRows.add(index);
  }
  let contextUsed = 0;
  for (const index of [...contextRows, ...outliers.keys()]) {
    if (shownRows.has(index)) continue;
    const cost = renderRow(index, false).length + 1 + NOTE_OVERHEAD_CHARS;
    if (contextUsed + cost > budget.contextChars) continue;
    contextUsed += cost;
    shownRows.add(index);
  }
  const ordered = [...shownRows].sort((a, b) => a - b);
  const header = tabular
    ? `| # | ${shownColumns.join(" | ")} |${columns.length > shownColumns.length ? ` (+${columns.length - shownColumns.length} more columns: ${columns.slice(MAX_TABLE_COLUMNS, MAX_TABLE_COLUMNS + 8).join(", ")}${columns.length > MAX_TABLE_COLUMNS + 8 ? ", …" : ""})` : ""}`
    : "| # | value |";
  const out = [
    `JSON array at ${location.path}: ${items.length} rows${tabular ? ` x ${columns.length} columns` : ""}; ${errorRows.length} error rows, ${outliers.size} outlier rows.`,
    header,
  ];
  let previous = -1;
  for (const index of ordered) {
    if (index > previous + 1) out.push(`| … ${index - previous - 1} rows (${previous + 1}-${index - 1}) |`);
    out.push(renderRow(index, errorRows.includes(index)));
    previous = index;
  }
  if (previous < items.length - 1) out.push(`| … ${items.length - previous - 1} rows (${previous + 1}-${items.length - 1}) |`);
  if (omittedErrorRows.length > 0) {
    out.push(`[${omittedErrorRows.length} more error rows did not fit: indexes ${omittedErrorRows.slice(0, 40).join(", ")}${omittedErrorRows.length > 40 ? ", …" : ""}. Retrieve the original to see them.]`);
  }
  return {
    kind: "json-table",
    text: out.join("\n"),
    totalLines,
    keptLines: ordered.length,
    criticalLines: errorRows.length,
    omittedCriticalLines: omittedErrorRows.length,
  };
}

export function cell(value: unknown, cap: number): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  text = text.replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/** Rows whose numeric value lies far from its column's median (median absolute deviation). */
export function findOutlierRows(items: readonly unknown[], columns: readonly string[]): Map<number, string> {
  const candidates: { index: number; score: number; note: string }[] = [];
  for (const column of columns) {
    const values: { index: number; value: number }[] = [];
    items.forEach((item, index) => {
      if (item === null || typeof item !== "object") return;
      const value = (item as Record<string, unknown>)[column];
      if (typeof value === "number" && Number.isFinite(value)) values.push({ index, value });
    });
    if (values.length < 10) continue;
    const sorted = values.map((entry) => entry.value).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const deviations = sorted.map((value) => Math.abs(value - median)).sort((a, b) => a - b);
    const mad = deviations[Math.floor(deviations.length / 2)]!;
    for (const { index, value } of values) {
      const distance = Math.abs(value - median);
      const score = mad > 0 ? distance / mad : distance > 0 ? Number.POSITIVE_INFINITY : 0;
      if (score > 6) candidates.push({ index, score, note: `${column}=${value} (median ${median})` });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const result = new Map<number, string>();
  for (const candidate of candidates) {
    if (result.size >= MAX_OUTLIER_ROWS) break;
    if (!result.has(candidate.index)) result.set(candidate.index, candidate.note);
  }
  return result;
}

