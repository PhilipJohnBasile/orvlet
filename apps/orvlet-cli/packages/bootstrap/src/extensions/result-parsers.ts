import type { ExtensionToolResult, ExtensionInterception } from "@orvlet/core";
import { EXTENSION_RESULT_DISPLAY_LIMITS } from "@orvlet/contracts";
import { safeJson, cloneJson } from "./error-log.js";

/**
 * `display: { markdown }` or `display: { table: { columns, rows } }` (specs/extensions.md, "Result
 * display"). Anything malformed or over the limits is dropped as a whole, never cut into a
 * different table; cells are shown as plain text.
 */
export function readToolDisplay(value: unknown): ExtensionToolResult["display"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { markdown?: unknown; table?: unknown };
  if (typeof record.markdown === "string" && record.table === undefined) {
    return record.markdown.length <= EXTENSION_RESULT_DISPLAY_LIMITS.markdownChars
      ? { format: "markdown", markdown: record.markdown }
      : undefined;
  }
  if (record.markdown !== undefined || record.table === null || typeof record.table !== "object") return undefined;
  const table = record.table as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(table.columns) || !Array.isArray(table.rows)) return undefined;
  const columns = table.columns;
  if (columns.length === 0 || columns.length > EXTENSION_RESULT_DISPLAY_LIMITS.columns) return undefined;
  if (!columns.every((column) => typeof column === "string" && column.length <= 200)) return undefined;
  if (table.rows.length > EXTENSION_RESULT_DISPLAY_LIMITS.rows) return undefined;
  const rows: string[][] = [];
  for (const row of table.rows) {
    if (!Array.isArray(row) || row.length !== columns.length) return undefined;
    const cells = Array.from(row as unknown[], (cell) => (cell === null || cell === undefined ? "" : typeof cell === "object" ? safeJson(cell, 0) : String(cell)));
    if (cells.some((cell) => cell.length > EXTENSION_RESULT_DISPLAY_LIMITS.cellChars)) return undefined;
    rows.push(cells);
  }
  // Copy into this realm: arrays from the extension context have its prototypes.
  return { format: "table", columns: Array.from(columns as unknown[], (column) => String(column)), rows };
}

/** A tool handler's return value as the executor sees it (specs/extensions.md, "registerTool"). */
export function normalizeToolResult(value: unknown): ExtensionToolResult {
  if (typeof value === "string") return { content: value, isError: false };
  if (value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { content?: unknown }).content === "string") {
    const record = value as { content: string; isError?: unknown; display?: unknown };
    const display = record.isError === true ? undefined : readToolDisplay(record.display);
    return { content: record.content, isError: record.isError === true, ...(display ? { display } : {}) };
  }
  if (value === undefined) return { content: "", isError: false };
  return { content: safeJson(value, 2), isError: false };
}

export function readInterception(value: unknown): ExtensionInterception | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { block?: unknown; input?: unknown };
  if (typeof record.block === "string" && record.block.trim()) return { block: record.block.trim().slice(0, 1_000) };
  if (record.input !== null && typeof record.input === "object" && !Array.isArray(record.input)) {
    return { input: cloneJson(record.input) as Record<string, unknown> };
  }
  return undefined;
}
