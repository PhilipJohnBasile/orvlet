// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local data sources (specs/local-semantic-analytics.md, "Sources and access"): CSV, Parquet and
// SQLite read into an in-memory SQLite database. Source files are only ever read.
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { DomainError, sha256File } from "../domain-workspace/store.js";

export type ColumnType = "integer" | "real" | "text" | "date";
export type SourceKind = "csv" | "parquet" | "sqlite";
export interface TableSchema {
  name: string;
  columns: { name: string; type: ColumnType }[];
  rows: number;
}
export interface LoadedTable {
  schema: TableSchema;
  rows: Record<string, unknown>[];
}

export const MAX_ROWS = 1_000_000;
const MAX_BYTES = 512 * 1024 * 1024;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;

export function sourceKind(path: string): SourceKind {
  const ext = extname(path).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".parquet" || ext === ".pq") return "parquet";
  if (ext === ".sqlite" || ext === ".sqlite3" || ext === ".db") return "sqlite";
  throw new DomainError("invalid_input", `${path}: only .csv, .tsv, .parquet, .sqlite, .sqlite3 and .db files are supported.`);
}

/** RFC 4180 rows (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}

function inferType(values: unknown[]): ColumnType {
  const present = values.filter((v) => v !== null && v !== undefined && v !== "");
  if (present.length === 0) return "text";
  if (present.every((v) => typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v)) || (typeof v === "string" && /^-?\d+$/u.test(v)))) return "integer";
  if (present.every((v) => typeof v === "number" || (typeof v === "string" && /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/iu.test(v)))) return "real";
  if (present.every((v) => v instanceof Date || (typeof v === "string" && ISO_DATE.test(v)))) return "date";
  return "text";
}

function normalizeValue(value: unknown, type: ColumnType): string | number | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (type === "integer" || type === "real") {
    const n = typeof value === "bigint" ? Number(value) : Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return String(value);
}

function typed(name: string, columns: string[], raw: Record<string, unknown>[]): LoadedTable {
  if (raw.length > MAX_ROWS) throw new DomainError("invalid_input", `${name} has more than ${MAX_ROWS} rows.`);
  const schema: TableSchema = { name, columns: columns.map((c) => ({ name: c, type: inferType(raw.map((r) => r[c])) })), rows: raw.length };
  const rows = raw.map((r) => Object.fromEntries(schema.columns.map((c) => [c.name, normalizeValue(r[c.name], c.type)])));
  return { schema, rows };
}

export async function readSourceTables(path: string, kind: SourceKind, only: readonly string[] = []): Promise<LoadedTable[]> {
  const info = await stat(path).catch(() => {
    throw new DomainError("not_found", `The source file ${path} is missing.`);
  });
  if (!info.isFile() || info.size > MAX_BYTES) throw new DomainError("invalid_input", `${path} must be a regular file of at most 512 MiB.`);
  if (kind === "csv") {
    const grid = parseCsv(await readFile(path, "utf8"), extname(path).toLowerCase() === ".tsv" ? "\t" : ",");
    const header = (grid[0] ?? []).map((h) => h.trim());
    if (header.length === 0 || header.some((h) => !h) || new Set(header).size !== header.length) {
      throw new DomainError("invalid_input", `${path} needs a header row of unique, non-empty column names.`);
    }
    return [typed("data", header, grid.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]))))];
  }
  if (kind === "parquet") {
    const rows = (await parquetReadObjects({ file: await asyncBufferFromFile(path), compressors })) as Record<string, unknown>[];
    return [typed("data", Object.keys(rows[0] ?? {}), rows)];
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
      .map((r) => r.name)
      .filter((n) => only.length === 0 || only.includes(n));
    const missing = only.filter((n) => !names.includes(n));
    if (missing.length) throw new DomainError("not_found", `${path} has no table ${missing.join(", ")}.`);
    return names.map((n) => {
      const q = `"${n.replace(/"/gu, '""')}"`;
      const cols = (db.prepare(`PRAGMA table_info(${q})`).all() as { name: string }[]).map((c) => c.name);
      return typed(n, cols, db.prepare(`SELECT * FROM ${q}`).all() as Record<string, unknown>[]);
    });
  } finally {
    db.close();
  }
}

export async function describeSource(path: string, kind: SourceKind, only: readonly string[]): Promise<{ sha256: string; bytes: number; tables: TableSchema[] }> {
  const tables = await readSourceTables(path, kind, only);
  const info = await stat(path);
  return { sha256: await sha256File(path), bytes: info.size, tables: tables.map((t) => t.schema) };
}

export const quoteIdent = (name: string): string => `"${name.replace(/"/gu, '""')}"`;

/** Creates one in-memory table and inserts the rows. */
export function loadIntoMemory(db: DatabaseSync, tableName: string, table: LoadedTable): void {
  const cols = table.schema.columns;
  const sqlType = (t: ColumnType) => (t === "integer" ? "INTEGER" : t === "real" ? "REAL" : "TEXT");
  db.exec(`CREATE TABLE ${quoteIdent(tableName)} (${cols.map((c) => `${quoteIdent(c.name)} ${sqlType(c.type)}`).join(", ")})`);
  const insert = db.prepare(`INSERT INTO ${quoteIdent(tableName)} VALUES (${cols.map(() => "?").join(", ")})`);
  db.exec("BEGIN");
  for (const row of table.rows) insert.run(...cols.map((c) => row[c.name] as string | number | null));
  db.exec("COMMIT");
}
