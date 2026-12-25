// Narrow-terminal Markdown tables (ledger row 1807, specs/tui-v537-cli-refresh.md): a GFM table wider
// than the terminal is shown as one record per row, a key/value list, instead of wrapped columns.
// Link targets stay: `[text](url)` becomes `text <url>`, an autolink the renderer marks for OSC 8
// like any other link and whose destination stays visible. Pure; applied by prepareTerminalMarkdown.
import { displayWidth } from "./app-terminal-width.js";

const DELIMITER_CELL = /^:?-{1,}:?$/u;
const LINK = /\[([^\]\n]*)\]\(\s*<?([^()\s>]+)>?(?:\s+"[^"]*")?\s*\)/gu;
const MAX_RECORD_ROWS = 200;

/** Cells of a table row; escaped pipes stay in the cell. Undefined when the line is not a table row. */
export function splitTableRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return undefined;
  const body = trimmed.replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "");
  const cells: string[] = [];
  let current = "";
  for (let at = 0; at < body.length; at += 1) {
    const char = body[at]!;
    if (char === "\\" && body[at + 1] === "|") {
      current += "\\|";
      at += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isDelimiterRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => DELIMITER_CELL.test(cell));
}

/** The text a cell shows: link syntax reduced to its text, emphasis and code marks removed. */
function visibleCellText(cell: string): string {
  return cell
    .replace(LINK, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__|~~|`)/gu, "")
    .replace(/\\\|/gu, "|");
}

function recordValue(cell: string): string {
  return cell.replace(/\\\|/gu, "|").replace(LINK, (_match, text: string, url: string) =>
    text.trim() && text.trim() !== url ? `${text} <${url}>` : `<${url}>`,
  );
}

/** The width the table needs drawn as a grid: cell widths plus a border and padding per column. */
export function tableGridWidth(header: readonly string[], rows: readonly (readonly string[])[]): number {
  const columns = header.length;
  let total = columns * 3 + 1;
  for (let column = 0; column < columns; column += 1) {
    let widest = displayWidth(visibleCellText(header[column] ?? ""));
    for (const row of rows) widest = Math.max(widest, displayWidth(visibleCellText(row[column] ?? "")));
    total += widest;
  }
  return total;
}

/**
 * If `lines[index]` starts a complete table that needs more than `width` cells, the table drawn as
 * records and the index after it. Undefined leaves the table to the Markdown renderer.
 */
export function tableAsRecords(
  lines: readonly string[],
  index: number,
  width: number,
): { text: string; next: number } | undefined {
  const header = splitTableRow(lines[index] ?? "");
  const delimiter = splitTableRow(lines[index + 1] ?? "");
  if (!header || !delimiter || header.length < 2 || !isDelimiterRow(delimiter) || delimiter.length !== header.length) {
    return undefined;
  }
  const rows: string[][] = [];
  let next = index + 2;
  while (next < lines.length && rows.length < MAX_RECORD_ROWS) {
    const row = splitTableRow(lines[next]!);
    if (!row || lines[next]!.trim() === "") break;
    rows.push(row);
    next += 1;
  }
  if (tableGridWidth(header, rows) <= width) return undefined;
  const labels = header.map((cell) => visibleCellText(cell) || "-");
  const blocks = rows.map((row, rowIndex) => {
    const fields = labels.map((label, column) => `- ${label}: ${recordValue(row[column] ?? "") || "-"}`);
    return [`**Row ${rowIndex + 1}**`, ...fields].join("\n");
  });
  return { text: blocks.length > 0 ? blocks.join("\n\n") : labels.map((label) => `- ${label}`).join("\n"), next };
}
