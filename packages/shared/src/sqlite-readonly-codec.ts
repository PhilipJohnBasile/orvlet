// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// SQLite 3 binary varint, record decoder, and CREATE TABLE column parser
// (specs/file-preview.md, row 3293).

export const SQLITE_PREVIEW_MAX_COLUMNS = 50;
export const SQLITE_PREVIEW_MAX_CELL_CHARS = 1024;

export type SqliteTextEncoding = "utf-8" | "utf-16le" | "utf-16be";

export function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

export function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

/** Decodes an SQLite big-endian 1..9-byte varint. */
export function readSqliteVarint(
  bytes: Uint8Array,
  start: number,
  limit: number,
): { value: number; next: number } {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    const pos = start + i;
    if (pos >= limit) throw new Error("SQLite record varint is truncated.");
    const byte = bytes[pos]!;
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) return { value: Number(value), next: pos + 1 };
  }
  const pos = start + 8;
  if (pos >= limit) throw new Error("SQLite record varint is truncated.");
  value = (value << 8n) | BigInt(bytes[pos]!);
  return { value: Number(BigInt.asIntN(64, value)), next: pos + 1 };
}

function decodeSignedInt(bytes: Uint8Array, offset: number, width: number): string {
  let value = bytes[offset]! & 0x80 ? -1n : 0n;
  for (let i = 0; i < width; i += 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]!);
  }
  return value.toString();
}

function decodeTextValue(bytes: Uint8Array, encoding: SqliteTextEncoding, maxChars: number): string {
  const decoded = new TextDecoder(encoding, { fatal: false }).decode(bytes);
  return decoded.length <= maxChars ? decoded : `${decoded.slice(0, maxChars)}…`;
}

export function decodeSqliteRecord(
  payload: Uint8Array,
  encoding: SqliteTextEncoding,
  maxColumns: number,
  maxCellChars: number,
): { values: Array<string | null>; rawInts: Array<number | null> } {
  const { value: headerSize, next: serialStart } = readSqliteVarint(payload, 0, payload.length);
  if (headerSize < 1 || headerSize > payload.length) {
    throw new Error("SQLite record header is invalid.");
  }
  const serialTypes: number[] = [];
  let pos = serialStart;
  while (pos < headerSize) {
    const parsed = readSqliteVarint(payload, pos, headerSize);
    serialTypes.push(parsed.value);
    pos = parsed.next;
  }
  let bodyPos = headerSize;
  const values: Array<string | null> = [];
  const rawInts: Array<number | null> = [];
  const count = Math.min(serialTypes.length, maxColumns);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (let i = 0; i < count; i += 1) {
    const st = serialTypes[i]!;
    if (st === 0 || st === 10 || st === 11) {
      values.push(null);
      rawInts.push(null);
    } else if (st >= 1 && st <= 6) {
      const width = st <= 4 ? st : st === 5 ? 6 : 8;
      if (bodyPos + width > payload.length) throw new Error("SQLite integer value is truncated.");
      const str = decodeSignedInt(payload, bodyPos, width);
      values.push(str);
      const asNum = Number(str);
      rawInts.push(Number.isSafeInteger(asNum) ? asNum : null);
      bodyPos += width;
    } else if (st === 7) {
      if (bodyPos + 8 > payload.length) throw new Error("SQLite float value is truncated.");
      const num = view.getFloat64(bodyPos, false);
      values.push(Number.isFinite(num) ? String(num) : "NULL");
      rawInts.push(null);
      bodyPos += 8;
    } else if (st === 8) {
      values.push("0");
      rawInts.push(0);
    } else if (st === 9) {
      values.push("1");
      rawInts.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      if (bodyPos + len > payload.length) throw new Error("SQLite blob value is truncated.");
      values.push(`[blob: ${len} bytes]`);
      rawInts.push(null);
      bodyPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      if (bodyPos + len > payload.length) throw new Error("SQLite text value is truncated.");
      values.push(decodeTextValue(payload.subarray(bodyPos, bodyPos + len), encoding, maxCellChars));
      rawInts.push(null);
      bodyPos += len;
    } else {
      throw new Error(`Unsupported SQLite serial type: ${st}`);
    }
  }
  return { values, rawInts };
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/gu, " ").replace(/\/\*[\s\S]*?\*\//gu, " ");
}

function unquoteSqlIdentifier(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replaceAll('""', '"');
    if (trimmed.startsWith("`") && trimmed.endsWith("`")) return trimmed.slice(1, -1).replaceAll("``", "`");
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

const TABLE_CONSTRAINT_PREFIX = /^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/iu;

/** Extracts column names and optional INTEGER PRIMARY KEY rowid alias index from CREATE TABLE SQL. */
export function parseSqliteCreateTableColumns(sql: string): {
  columns: string[];
  rowIdColumnIndex: number;
} {
  const clean = stripSqlComments(sql);
  const openIdx = clean.indexOf("(");
  const closeIdx = clean.lastIndexOf(")");
  if (openIdx < 0 || closeIdx <= openIdx) return { columns: [], rowIdColumnIndex: -1 };
  const withoutRowId = /\bWITHOUT\s+ROWID\b/iu.test(clean.slice(closeIdx + 1));
  const body = clean.slice(openIdx + 1, closeIdx);
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      if (ch === quote || (quote === "[" && ch === "]")) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`" || ch === "[") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));

  const columns: string[] = [];
  let rowIdColumnIndex = -1;
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part || TABLE_CONSTRAINT_PREFIX.test(part)) continue;
    const match = /^("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|'(?:[^']|'')+'|[A-Za-z_][\w$]*)/u.exec(part);
    if (!match) continue;
    const name = unquoteSqlIdentifier(match[1]!);
    const rest = part.slice(match[0].length);
    if (
      !withoutRowId &&
      rowIdColumnIndex === -1 &&
      /^\s+INTEGER\b[\s\S]*\bPRIMARY\s+KEY\b/iu.test(rest) &&
      !/\bDESC\b/iu.test(rest)
    ) {
      rowIdColumnIndex = columns.length;
    }
    columns.push(name);
    if (columns.length >= SQLITE_PREVIEW_MAX_COLUMNS) break;
  }
  return { columns, rowIdColumnIndex };
}
