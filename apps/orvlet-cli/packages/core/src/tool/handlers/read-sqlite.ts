// Read for SQLite databases (specs/document-reading.md "Archives and SQLite databases"): the schema
// and the first rows of each table, from a small read-only parser over the file's bytes. No SQL
// engine runs, nothing is written and no lock is taken. The summary is not the file's bytes, so it
// never enters the read-file state.

import { basename } from "node:path";

export const SQLITE_READ_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const SQLITE_SAMPLE_ROWS = 20;
export const SQLITE_MAX_TABLES_WITH_ROWS = 100;
const SQLITE_TEXT_VALUE_MAX_CHARS = 200;
const SQLITE_HEADER = "SQLite format 3\0";

const SQLITE_EXTENSIONS = [".sqlite", ".sqlite3", ".db", ".db3", ".s3db"];

export function isSqliteCandidatePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SQLITE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export function hasSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 100) return false;
  for (let index = 0; index < SQLITE_HEADER.length; index += 1) {
    if (bytes[index] !== SQLITE_HEADER.charCodeAt(index)) return false;
  }
  return true;
}

export class SqliteReadError extends Error {}

type SqliteValue = null | number | bigint | string | { blobBytes: number };

interface SqliteSchemaEntry {
  type: string;
  name: string;
  tableName: string;
  rootPage: number;
  sql: string | null;
}

class SqliteFile {
  readonly pageSize: number;
  readonly usableSize: number;
  readonly pageCount: number;
  private readonly textDecoder: TextDecoder;

  constructor(private readonly bytes: Uint8Array) {
    if (!hasSqliteHeader(bytes)) throw new SqliteReadError("The file is not a SQLite database.");
    const rawPageSize = (bytes[16]! << 8) | bytes[17]!;
    this.pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    if (this.pageSize < 512 || this.pageSize > 65536 || (this.pageSize & (this.pageSize - 1)) !== 0) {
      throw new SqliteReadError("The SQLite database header is damaged (page size).");
    }
    this.usableSize = this.pageSize - bytes[20]!;
    if (this.usableSize < 480) throw new SqliteReadError("The SQLite database header is damaged (reserved space).");
    this.pageCount = Math.floor(bytes.length / this.pageSize);
    const encoding = readUint32BE(bytes, 56);
    this.textDecoder = new TextDecoder(encoding === 2 ? "utf-16le" : encoding === 3 ? "utf-16be" : "utf-8");
  }

  page(pageNumber: number): { data: Uint8Array; headerOffset: number } {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.pageCount) {
      throw new SqliteReadError(`The SQLite database is damaged (page ${pageNumber} is outside the file).`);
    }
    const start = (pageNumber - 1) * this.pageSize;
    return {
      data: this.bytes.subarray(start, start + this.pageSize),
      headerOffset: pageNumber === 1 ? 100 : 0,
    };
  }

  decodeText(bytes: Uint8Array): string {
    return this.textDecoder.decode(bytes);
  }
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 0x1000000 + ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!);
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; length: number } {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    const byte = bytes[offset + index];
    if (byte === undefined) throw new SqliteReadError("The SQLite database is damaged (truncated varint).");
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, length: index + 1 };
  }
  const last = bytes[offset + 8];
  if (last === undefined) throw new SqliteReadError("The SQLite database is damaged (truncated varint).");
  return { value: (value << 8n) | BigInt(last), length: 9 };
}

function smallVarint(bytes: Uint8Array, offset: number): { value: number; length: number } {
  const { value, length } = readVarint(bytes, offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new SqliteReadError("The SQLite database is damaged (size).");
  return { value: Number(value), length };
}

interface TableRow {
  rowid: bigint;
  values: SqliteValue[];
}

/**
 * Walks a table B-tree in rowid order. `visit` returns false to stop collecting rows; counting
 * continues through the whole tree. Each page is visited at most once.
 */
function walkTable(
  file: SqliteFile,
  rootPage: number,
  sampleLimit: number,
): { rows: TableRow[]; count: number } {
  const rows: TableRow[] = [];
  let count = 0;
  const visited = new Set<number>();
  const stack: number[] = [rootPage];
  // Depth-first, left to right: children are pushed in reverse so the leftmost is walked first.
  while (stack.length > 0) {
    const pageNumber = stack.pop()!;
    if (visited.has(pageNumber)) throw new SqliteReadError("The SQLite database is damaged (a page is used twice).");
    visited.add(pageNumber);
    const { data, headerOffset } = file.page(pageNumber);
    const type = data[headerOffset];
    const cellCount = readUint16BE(data, headerOffset + 3);
    if (type === 0x05) {
      const children: number[] = [];
      for (let index = 0; index < cellCount; index += 1) {
        const cellOffset = readUint16BE(data, headerOffset + 12 + index * 2);
        children.push(readUint32BE(data, cellOffset));
      }
      children.push(readUint32BE(data, headerOffset + 8));
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
      continue;
    }
    if (type !== 0x0d) throw new SqliteReadError("The SQLite database is damaged (unexpected page type).");
    for (let index = 0; index < cellCount; index += 1) {
      count += 1;
      if (rows.length >= sampleLimit) continue;
      const cellOffset = readUint16BE(data, headerOffset + 8 + index * 2);
      const payloadSize = smallVarint(data, cellOffset);
      const rowid = readVarint(data, cellOffset + payloadSize.length);
      const payloadStart = cellOffset + payloadSize.length + rowid.length;
      const payload = readPayload(file, data, payloadStart, payloadSize.value);
      const signedRowid = BigInt.asIntN(64, rowid.value);
      rows.push({ rowid: signedRowid, values: decodeRecord(file, payload) });
    }
  }
  return { rows, count };
}

function readPayload(file: SqliteFile, page: Uint8Array, start: number, size: number): Uint8Array {
  const usable = file.usableSize;
  const maxLocal = usable - 35;
  if (size <= maxLocal) return page.subarray(start, start + size);
  const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
  let local = minLocal + ((size - minLocal) % (usable - 4));
  if (local > maxLocal) local = minLocal;
  const payload = new Uint8Array(size);
  payload.set(page.subarray(start, start + local), 0);
  let written = local;
  let overflowPage = readUint32BE(page, start + local);
  const visited = new Set<number>();
  while (written < size) {
    if (overflowPage === 0 || visited.has(overflowPage)) {
      throw new SqliteReadError("The SQLite database is damaged (overflow chain).");
    }
    visited.add(overflowPage);
    const { data } = file.page(overflowPage);
    const chunk = Math.min(usable - 4, size - written);
    payload.set(data.subarray(4, 4 + chunk), written);
    written += chunk;
    overflowPage = readUint32BE(data, 0);
  }
  return payload;
}

function decodeRecord(file: SqliteFile, payload: Uint8Array): SqliteValue[] {
  const headerSize = smallVarint(payload, 0);
  const serialTypes: number[] = [];
  let offset = headerSize.length;
  while (offset < headerSize.value) {
    const serial = smallVarint(payload, offset);
    serialTypes.push(serial.value);
    offset += serial.length;
  }
  let body = headerSize.value;
  const values: SqliteValue[] = [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (const serial of serialTypes) {
    switch (serial) {
      case 0:
        values.push(null);
        break;
      case 1:
        values.push(view.getInt8(body));
        body += 1;
        break;
      case 2:
        values.push(view.getInt16(body));
        body += 2;
        break;
      case 3:
        values.push((view.getInt8(body) << 16) | (payload[body + 1]! << 8) | payload[body + 2]!);
        body += 3;
        break;
      case 4:
        values.push(view.getInt32(body));
        body += 4;
        break;
      case 5:
        values.push(view.getInt16(body) * 0x100000000 + view.getUint32(body + 2));
        body += 6;
        break;
      case 6:
        values.push(view.getBigInt64(body));
        body += 8;
        break;
      case 7:
        values.push(view.getFloat64(body));
        body += 8;
        break;
      case 8:
        values.push(0);
        break;
      case 9:
        values.push(1);
        break;
      default: {
        if (serial < 12) throw new SqliteReadError("The SQLite database is damaged (record type).");
        const length = Math.floor((serial - (serial % 2 === 0 ? 12 : 13)) / 2);
        if (serial % 2 === 0) values.push({ blobBytes: length });
        else values.push(file.decodeText(payload.subarray(body, body + length)));
        body += length;
      }
    }
    if (body > payload.length) throw new SqliteReadError("The SQLite database is damaged (record size).");
  }
  return values;
}

function readSchema(file: SqliteFile): SqliteSchemaEntry[] {
  const { rows } = walkTable(file, 1, Number.MAX_SAFE_INTEGER);
  return rows.map(({ values }) => ({
    type: typeof values[0] === "string" ? values[0] : "",
    name: typeof values[1] === "string" ? values[1] : "",
    tableName: typeof values[2] === "string" ? values[2] : "",
    rootPage: typeof values[3] === "number" ? values[3] : 0,
    sql: typeof values[4] === "string" ? values[4] : null,
  }));
}

/** Column names and the INTEGER PRIMARY KEY column of a CREATE TABLE statement (best effort). */
export function parseCreateTableColumns(sql: string): { columns: string[]; rowidAlias?: number; withoutRowid: boolean } {
  const open = sql.indexOf("(");
  const close = sql.lastIndexOf(")");
  const withoutRowid = /\)\s*(?:strict\s*,\s*)?without\s+rowid\b/iu.test(sql.slice(Math.max(0, close)));
  if (open < 0 || close <= open) return { columns: [], withoutRowid };
  const body = sql.slice(open + 1, close);
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const char of body) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      quote = char === "[" ? "]" : char;
      current += char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  const columns: string[] = [];
  let rowidAlias: number | undefined;
  for (const part of parts) {
    if (/^(constraint|primary\s+key|unique|check|foreign\s+key)\b/iu.test(part)) continue;
    const match = /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|'(?:[^']|'')*'|\S+)(.*)$/su.exec(part);
    if (!match) continue;
    const rawName = match[1]!;
    const name =
      rawName.startsWith('"') || rawName.startsWith("`") || rawName.startsWith("[") || rawName.startsWith("'")
        ? rawName.slice(1, -1).replace(/""/gu, '"').replace(/''/gu, "'")
        : rawName;
    if (/^integer\s+primary\s+key\b/iu.test(match[2]!.trim()) && !/\bdesc\b/iu.test(match[2]!)) {
      rowidAlias = columns.length;
    }
    columns.push(name);
  }
  return { columns, ...(rowidAlias !== undefined ? { rowidAlias } : {}), withoutRowid };
}

function formatValue(value: SqliteValue): string {
  if (value === null) return "NULL";
  if (typeof value === "object") return `<blob ${value.blobBytes} bytes>`;
  const text = String(value);
  const cut = text.length > SQLITE_TEXT_VALUE_MAX_CHARS ? `${text.slice(0, SQLITE_TEXT_VALUE_MAX_CHARS)}…` : text;
  return cut.replace(/\\/gu, "\\\\").replace(/\|/gu, "\\|").replace(/\r?\n/gu, "\\n");
}

const countFormat = new Intl.NumberFormat("en-US");

/** The summary text for a SQLite database's bytes. */
export function sqliteSummaryText(bytes: Uint8Array, options: { walPending?: boolean } = {}): string {
  const file = new SqliteFile(bytes);
  const schema = readSchema(file);
  const tables = schema.filter((entry) => entry.type === "table");
  const others = schema.filter((entry) => entry.type !== "table");
  const kindCount = (type: string) => schema.filter((entry) => entry.type === type).length;
  const lines: string[] = [
    `SQLite database: ${tables.length} tables, ${kindCount("index")} indexes, ${kindCount("view")} views, ` +
      `${kindCount("trigger")} triggers (page size ${file.pageSize}, ${file.pageCount} pages).`,
  ];
  if (options.walPending) {
    lines.push(
      "Changes in the database's -wal file that are not yet written into the database are not included.",
    );
  }
  let tablesWithRows = 0;
  for (const table of tables) {
    const parsed = table.sql ? parseCreateTableColumns(table.sql) : { columns: [], withoutRowid: false };
    lines.push("");
    if (table.rootPage === 0 || parsed.withoutRowid) {
      lines.push(`## Table ${table.name}`, table.sql ?? "", "", parsed.withoutRowid
        ? "Rows are not shown for a WITHOUT ROWID table."
        : "Rows are not shown for a virtual table.");
      continue;
    }
    if (tablesWithRows >= SQLITE_MAX_TABLES_WITH_ROWS) {
      lines.push(`## Table ${table.name}`, table.sql ?? "", "", `Rows are not shown (more than ${SQLITE_MAX_TABLES_WITH_ROWS} tables).`);
      continue;
    }
    tablesWithRows += 1;
    const { rows, count } = walkTable(file, table.rootPage, SQLITE_SAMPLE_ROWS);
    lines.push(`## Table ${table.name} (${countFormat.format(count)} ${count === 1 ? "row" : "rows"})`, table.sql ?? "");
    if (rows.length === 0) continue;
    const width = Math.max(parsed.columns.length, ...rows.map((row) => row.values.length));
    const header = Array.from({ length: width }, (_, index) => parsed.columns[index] ?? `column${index + 1}`);
    lines.push("", `| ${header.map((name) => formatValue(name)).join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`);
    for (const row of rows) {
      const cells = Array.from({ length: width }, (_, index) => {
        const value = row.values[index];
        if (index === parsed.rowidAlias && (value === null || value === undefined)) return formatValue(row.rowid);
        // A column added by ALTER TABLE after the row was written is absent: its default applies.
        return value === undefined ? "" : formatValue(value);
      });
      lines.push(`| ${cells.join(" | ")} |`);
    }
    if (count > rows.length) {
      lines.push(`First ${rows.length} of ${countFormat.format(count)} rows.`);
    }
  }
  if (others.length > 0) {
    lines.push("", "## Indexes, views and triggers");
    for (const entry of others) {
      if (entry.sql) lines.push(`${entry.sql};`);
      else lines.push(`-- ${entry.type} ${entry.name} (created automatically)`);
    }
  }
  return lines.join("\n");
}

export function sqliteSourceNotice(filePath: string): string {
  return (
    `Summary of ${basename(filePath)} (SQLite database): the schema and the first ${SQLITE_SAMPLE_ROWS} rows of each table, ` +
    "read without opening the database. For other queries, use `sqlite3` in the shell."
  );
}
