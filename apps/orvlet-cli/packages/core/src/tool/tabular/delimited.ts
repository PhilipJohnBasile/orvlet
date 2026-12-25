// ============================================================
// Delimited text (CSV/TSV) reader shared by campaign_report and merchant_feeds
// (specs/campaign-workbench.md, specs/merchant-feed-cart.md). Pure: bytes or text in, rows with
// their 1-based source line out, so every figure derived from a row can cite where it came from.
// ============================================================

export interface DelimitedRow {
  /** 1-based line of the file where the row starts. */
  line: number;
  cells: string[];
}

/** Decodes an export: UTF-8 (with or without BOM) or UTF-16 LE/BE with a BOM. */
export function decodeExportBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** Tab when the first non-empty line has tabs and no commas, otherwise a comma. */
export function detectDelimiter(text: string): "," | "\t" {
  const firstLines = text.split(/\r\n|\n|\r/u).filter((line) => line.trim() !== "").slice(0, 12);
  const tabby = firstLines.filter((line) => line.includes("\t")).length;
  const commas = firstLines.filter((line) => line.includes(",") && !line.includes("\t")).length;
  return tabby > commas ? "\t" : ",";
}

/**
 * RFC 4180 rows: doubled quotes, delimiters and line breaks inside quotes. Blank rows are dropped.
 * Each row records the line it starts on.
 */
export function parseDelimited(text: string, delimiter: "," | "\t" = detectDelimiter(text)): DelimitedRow[] {
  const rows: DelimitedRow[] = [];
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const pushRow = () => {
    row.push(field);
    field = "";
    if (row.some((cell) => cell.trim() !== "")) rows.push({ line: rowLine, cells: row });
    row = [];
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === "\n" || (ch === "\r" && src[i + 1] !== "\n")) line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.trim() === "") {
      field = "";
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      pushRow();
      line += 1;
      rowLine = line;
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) pushRow();
  return rows;
}

/** Lower-cased header name with a trailing parenthesised part removed, plus that part. */
export function normalizeHeader(raw: string): { name: string; suffix?: string } {
  const trimmed = raw.replace(/\s+/gu, " ").trim();
  const match = /^(.*?)\s*\(([^()]*)\)\s*$/u.exec(trimmed);
  if (match && match[1]) return { name: match[1].toLowerCase(), suffix: match[2]!.trim() };
  return { name: trimmed.toLowerCase() };
}

/** Escapes one CSV cell (RFC 4180). */
export function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}
