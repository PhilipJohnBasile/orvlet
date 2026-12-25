// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Strictly read-only SQLite 3 B-tree buffer reader (specs/file-preview.md, row 3293).
// Parses SQLite 3 binary pages directly from Uint8Array without executing SQL, triggers,
// or virtual tables, and without requiring native bindings or WASM.

import {
  SQLITE_PREVIEW_MAX_CELL_CHARS,
  SQLITE_PREVIEW_MAX_COLUMNS,
  decodeSqliteRecord,
  parseSqliteCreateTableColumns,
  readSqliteVarint,
  readUint16BE,
  readUint32BE,
  type SqliteTextEncoding,
} from "./sqlite-readonly-codec.js";

export {
  SQLITE_PREVIEW_MAX_CELL_CHARS,
  SQLITE_PREVIEW_MAX_COLUMNS,
  parseSqliteCreateTableColumns,
  type SqliteTextEncoding,
} from "./sqlite-readonly-codec.js";

export const SQLITE_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
export const SQLITE_PREVIEW_MAX_TABLES = 100;
export const SQLITE_PREVIEW_PAGE_SIZE = 50;
const MAX_BTREE_DEPTH = 32;
const MAX_OVERFLOW_PAGES = 2048;
const MAX_RECORD_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_COUNTED_ROWS = 1_000_000;
const SQLITE_MAGIC = "SQLite format 3\0";

export interface SqliteTableSummary {
  readonly name: string;
  readonly rootPage: number;
  readonly sql: string;
  readonly columns: readonly string[];
  readonly rowIdColumnIndex: number;
  readonly rowCount: number;
  readonly rowCountTruncated: boolean;
}

export interface SqliteDatabasePreview {
  readonly pageSize: number;
  readonly pageCount: number;
  readonly encoding: SqliteTextEncoding;
  readonly tables: readonly SqliteTableSummary[];
}

export interface SqliteTablePage {
  readonly table: string;
  readonly page: number;
  readonly pageSize: number;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
}

interface SqliteHeader {
  readonly pageSize: number;
  readonly usableSize: number;
  readonly pageCount: number;
  readonly encoding: SqliteTextEncoding;
}

function parseSqliteHeader(bytes: Uint8Array): SqliteHeader {
  if (bytes.byteLength < 100) throw new Error("This file is too small to be a SQLite 3 database.");
  if (bytes.byteLength > SQLITE_PREVIEW_MAX_BYTES) {
    throw new Error("SQLite previews are limited to 25 MiB.");
  }
  for (let i = 0; i < SQLITE_MAGIC.length; i += 1) {
    if (bytes[i] !== SQLITE_MAGIC.charCodeAt(i)) {
      throw new Error("This file does not have a valid SQLite 3 header.");
    }
  }
  const rawPageSize = readUint16BE(bytes, 16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    throw new Error("The SQLite database page size is invalid.");
  }
  const usableSize = pageSize - bytes[20]!;
  if (usableSize < 480) throw new Error("The SQLite usable page size is invalid.");
  const rawEncoding = readUint32BE(bytes, 56);
  const encoding: SqliteTextEncoding =
    rawEncoding === 2 ? "utf-16le" : rawEncoding === 3 ? "utf-16be" : "utf-8";
  const declaredPages = readUint32BE(bytes, 28);
  const actualPages = Math.floor(bytes.byteLength / pageSize);
  const pageCount = declaredPages > 0 ? Math.min(declaredPages, actualPages) : actualPages;
  if (pageCount < 1) throw new Error("The SQLite database is incomplete.");
  return { pageSize, usableSize, pageCount, encoding };
}

function pageSliceOffset(header: SqliteHeader, pageNumber: number): { start: number; headerOffset: number } {
  if (pageNumber < 1 || pageNumber > header.pageCount) {
    throw new Error(`SQLite page ${pageNumber} is out of bounds.`);
  }
  return { start: (pageNumber - 1) * header.pageSize, headerOffset: pageNumber === 1 ? 100 : 0 };
}

function readCellPayload(
  bytes: Uint8Array,
  header: SqliteHeader,
  payloadOffset: number,
  payloadSize: number,
  pageEnd: number,
): Uint8Array {
  if (payloadSize < 0 || payloadSize > MAX_RECORD_PAYLOAD_BYTES) {
    throw new Error("A SQLite record exceeds preview bounds.");
  }
  const u = header.usableSize;
  const x = u - 35;
  if (payloadSize <= x) {
    if (payloadOffset + payloadSize > pageEnd) throw new Error("SQLite leaf cell is truncated.");
    return bytes.subarray(payloadOffset, payloadOffset + payloadSize);
  }
  const m = Math.floor(((u - 12) * 32) / 255) - 23;
  const k = m + ((payloadSize - m) % (u - 4));
  const localSize = k <= x ? k : m;
  if (payloadOffset + localSize + 4 > pageEnd) throw new Error("SQLite overflow cell is truncated.");
  const out = new Uint8Array(payloadSize);
  out.set(bytes.subarray(payloadOffset, payloadOffset + localSize), 0);
  let written = localSize;
  let overflowPage = readUint32BE(bytes, payloadOffset + localSize);
  const visited = new Set<number>();
  let hops = 0;
  while (written < payloadSize && overflowPage !== 0) {
    if (++hops > MAX_OVERFLOW_PAGES || visited.has(overflowPage)) {
      throw new Error("SQLite overflow chain is cyclic or too deep.");
    }
    visited.add(overflowPage);
    const { start } = pageSliceOffset(header, overflowPage);
    const nextOverflow = readUint32BE(bytes, start);
    const chunkLen = Math.min(payloadSize - written, u - 4);
    out.set(bytes.subarray(start + 4, start + 4 + chunkLen), written);
    written += chunkLen;
    overflowPage = nextOverflow;
  }
  if (written !== payloadSize) throw new Error("SQLite overflow payload is incomplete.");
  return out;
}

function walkTableBTree(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  visitor: (rowId: number, payload: Uint8Array) => boolean,
): void {
  const visited = new Set<number>();
  let stop = false;
  const visit = (pageNumber: number, depth: number) => {
    if (stop) return;
    if (depth > MAX_BTREE_DEPTH || visited.has(pageNumber)) {
      throw new Error("SQLite table B-tree is cyclic or exceeds max depth.");
    }
    visited.add(pageNumber);
    const { start, headerOffset } = pageSliceOffset(header, pageNumber);
    const base = start + headerOffset;
    const pageEnd = start + header.pageSize;
    const pageType = bytes[base]!;
    const cellCount = readUint16BE(bytes, base + 3);
    if (pageType === 0x05) {
      const rightMost = readUint32BE(bytes, base + 8);
      const ptrStart = base + 12;
      for (let i = 0; i < cellCount && !stop; i += 1) {
        const cellOffset = start + readUint16BE(bytes, ptrStart + i * 2);
        if (cellOffset + 4 > pageEnd) throw new Error("SQLite interior cell is out of bounds.");
        visit(readUint32BE(bytes, cellOffset), depth + 1);
      }
      if (!stop && rightMost !== 0) visit(rightMost, depth + 1);
      return;
    }
    if (pageType !== 0x0d) {
      throw new Error(`Unexpected SQLite table B-tree page type 0x${pageType.toString(16)}.`);
    }
    const ptrStart = base + 8;
    for (let i = 0; i < cellCount && !stop; i += 1) {
      const cellOffset = start + readUint16BE(bytes, ptrStart + i * 2);
      if (cellOffset >= pageEnd) throw new Error("SQLite leaf cell pointer is out of bounds.");
      const sizeVarint = readSqliteVarint(bytes, cellOffset, pageEnd);
      const rowIdVarint = readSqliteVarint(bytes, sizeVarint.next, pageEnd);
      const payload = readCellPayload(bytes, header, rowIdVarint.next, sizeVarint.value, pageEnd);
      if (visitor(rowIdVarint.value, payload) === false) stop = true;
    }
  };
  visit(rootPage, 0);
}

function countTableRows(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
): { count: number; truncated: boolean } {
  const visited = new Set<number>();
  let count = 0;
  let truncated = false;
  const visit = (pageNumber: number, depth: number) => {
    if (truncated) return;
    if (depth > MAX_BTREE_DEPTH || visited.has(pageNumber)) {
      throw new Error("SQLite table B-tree is cyclic or exceeds max depth.");
    }
    visited.add(pageNumber);
    const { start, headerOffset } = pageSliceOffset(header, pageNumber);
    const base = start + headerOffset;
    const pageEnd = start + header.pageSize;
    const pageType = bytes[base]!;
    const cellCount = readUint16BE(bytes, base + 3);
    if (pageType === 0x05) {
      const rightMost = readUint32BE(bytes, base + 8);
      const ptrStart = base + 12;
      for (let i = 0; i < cellCount && !truncated; i += 1) {
        const cellOffset = start + readUint16BE(bytes, ptrStart + i * 2);
        if (cellOffset + 4 > pageEnd) throw new Error("SQLite interior cell is out of bounds.");
        visit(readUint32BE(bytes, cellOffset), depth + 1);
      }
      if (!truncated && rightMost !== 0) visit(rightMost, depth + 1);
      return;
    }
    if (pageType === 0x0d) {
      count += cellCount;
      if (count >= MAX_COUNTED_ROWS) {
        count = MAX_COUNTED_ROWS;
        truncated = true;
      }
    }
  };
  visit(rootPage, 0);
  return { count, truncated };
}

/** Reads SQLite 3 metadata and table summaries purely from bytes without executing SQL. */
export function inspectSqliteDatabase(bytes: Uint8Array): SqliteDatabasePreview {
  const header = parseSqliteHeader(bytes);
  const schemaRows: Array<{ name: string; rootPage: number | null; sql: string; isVirtual: boolean }> = [];
  walkTableBTree(bytes, header, 1, (_rowId, payload) => {
    const { values, rawInts } = decodeSqliteRecord(payload, header.encoding, 5, 65_536);
    const entryType = values[0];
    const name = values[1];
    const rootPage = rawInts[3] ?? null;
    const sql = values[4] ?? "";
    if (entryType !== "table" || !name || name.startsWith("sqlite_")) return true;
    schemaRows.push({
      name,
      rootPage,
      sql,
      isVirtual: /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(sql),
    });
    return true;
  });
  const virtualPrefixes = schemaRows.filter((r) => r.isVirtual).map((r) => `${r.name}_`);
  const tables: SqliteTableSummary[] = [];
  for (const row of schemaRows) {
    if (row.isVirtual || virtualPrefixes.some((prefix) => row.name.startsWith(prefix))) continue;
    if (!row.rootPage || row.rootPage < 1 || row.rootPage > header.pageCount) continue;
    if (tables.length >= SQLITE_PREVIEW_MAX_TABLES) {
      throw new Error(`SQLite preview supports at most ${SQLITE_PREVIEW_MAX_TABLES} tables.`);
    }
    const { columns, rowIdColumnIndex } = parseSqliteCreateTableColumns(row.sql);
    const { count, truncated } = countTableRows(bytes, header, row.rootPage);
    tables.push({
      name: row.name,
      rootPage: row.rootPage,
      sql: row.sql,
      columns,
      rowIdColumnIndex,
      rowCount: count,
      rowCountTruncated: truncated,
    });
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));
  return {
    pageSize: header.pageSize,
    pageCount: header.pageCount,
    encoding: header.encoding,
    tables,
  };
}

/** Reads one paginated slice of rows from a named table in a SQLite 3 buffer. */
export function readSqliteTablePage(
  bytes: Uint8Array,
  database: SqliteDatabasePreview,
  tableName: string,
  page = 0,
  pageSize = SQLITE_PREVIEW_PAGE_SIZE,
): SqliteTablePage {
  const header = parseSqliteHeader(bytes);
  const table = database.tables.find((item) => item.name === tableName);
  if (!table) throw new Error(`Table "${tableName}" is unavailable.`);
  if (!Number.isSafeInteger(page) || page < 0) throw new Error("Invalid SQLite page index.");
  const startRow = page * pageSize;
  const endRow = startRow + pageSize;
  const rows: string[][] = [];
  let rowIndex = 0;
  let widest = table.columns.length;
  walkTableBTree(bytes, header, table.rootPage, (rowId, payload) => {
    if (rowIndex >= endRow) return false;
    if (rowIndex >= startRow) {
      const { values } = decodeSqliteRecord(
        payload,
        header.encoding,
        SQLITE_PREVIEW_MAX_COLUMNS,
        SQLITE_PREVIEW_MAX_CELL_CHARS,
      );
      widest = Math.max(widest, values.length);
      const formatted = Array.from({ length: Math.max(table.columns.length, values.length) }, (_, col) => {
        if (col === table.rowIdColumnIndex && values[col] === null) return String(rowId);
        return values[col] ?? "NULL";
      });
      rows.push(formatted);
    }
    rowIndex += 1;
    return true;
  });
  const columns =
    table.columns.length >= widest
      ? table.columns
      : [
          ...table.columns,
          ...Array.from({ length: widest - table.columns.length }, (_, idx) => `col_${table.columns.length + idx + 1}`),
        ];
  return { table: table.name, page, pageSize, columns, rows, totalRows: table.rowCount };
}
