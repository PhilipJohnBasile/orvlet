/** Local file adapter for dataset preparation. No URLs, Python, models or implicit downloads. */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { DATASET_MAX_BYTES, DATASET_MAX_EXAMPLES, DATASET_ROW_BYTES, DATASET_COLUMN_LIMIT, type DecodedDatasetRow, type DatasetSourceInspection } from "@orvlet/shared/train-and-export";

const previewJSON = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? `<int64:${item}>` : item);
const MAX_PARQUET_VALUES = 8_000_000n;
export const datasetDigest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export async function readBoundedDatasetFile(path: string, limit = DATASET_MAX_BYTES): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Select a regular dataset file.");
    if (info.size > limit) throw new Error(`Dataset source exceeds the ${limit} byte limit.`);
    const chunks: Buffer[] = [];
    let size = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size));
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > limit) throw new Error("Dataset grew beyond the allowed byte limit while reading.");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, size);
  } finally { await file.close(); }
}

function record(value: unknown, row: number): DecodedDatasetRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { row, error: "Each row must be an object." };
  const object = value as Record<string, unknown>;
  if (Object.keys(object).length > DATASET_COLUMN_LIMIT) throw new Error("A row exceeds 256 columns.");
  return { row, value: object };
}

/** RFC-style delimited records, including multiline fields; no formula evaluation. */
export function decodeDelimited(text: string, delimiter: string): DecodedDatasetRow[] {
  const records: string[][] = [];
  let fields: string[] = [], field = "", quoted = false, closed = false;
  const endField = () => { fields.push(field); field = ""; closed = false; if (fields.length > DATASET_COLUMN_LIMIT) throw new Error("Too many columns."); };
  const endRow = () => { endField(); records.push(fields); fields = []; if (records.length > DATASET_MAX_EXAMPLES + 1) throw new Error("Too many dataset rows."); };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; closed = true; } }
      else field += ch;
    } else if (ch === delimiter) endField();
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; endRow(); }
    else if (ch === '"' && !field && !closed) quoted = true;
    else { if (closed || ch === '"') throw new Error("Malformed quoted field."); field += ch; }
    if (field.length > DATASET_ROW_BYTES) throw new Error("A field exceeds 1 MiB.");
  }
  if (quoted) throw new Error("Unclosed quoted field.");
  if (field || fields.length || closed) endRow();
  const headers = records.shift();
  if (!headers?.length || headers.some((header) => !header || header.length > 256) || new Set(headers).size !== headers.length) throw new Error("Headers must be unique, nonempty column names of at most 256 characters.");
  return records.map((values, i) => values.length === headers.length
    ? { row: i + 1, value: Object.fromEntries(headers.map((header, j) => [header, values[j]])) }
    : { row: i + 1, error: `Expected ${headers.length} fields; found ${values.length}.` });
}

export async function decodeDatasetSource(path: string, limit = DATASET_MAX_BYTES): Promise<{ inspection: DatasetSourceInspection; rows: DecodedDatasetRow[]; decodedBytes: number }> {
  const bytes = await readBoundedDatasetFile(path, limit);
  const format = extname(path).slice(1).toLowerCase();
  let rows: DecodedDatasetRow[];
  if (format === "parquet") {
    const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const metadata = parquetMetadata(file);
    if (metadata.num_rows < 1n || metadata.num_rows > BigInt(DATASET_MAX_EXAMPLES)) throw new Error("Parquet row count is outside the 1–100,000 row limit.");
    if (metadata.row_groups.some((group) => group.num_rows < 0n || group.num_rows > BigInt(DATASET_MAX_EXAMPLES) || group.total_byte_size < 0n || group.total_byte_size > BigInt(DATASET_MAX_BYTES)) || metadata.row_groups.reduce((sum, group) => sum + group.num_rows, 0n) !== metadata.num_rows) throw new Error("Parquet row-group metadata exceeds bounds or disagrees with the file row count.");
    let values = 0n;
    for (const group of metadata.row_groups) for (const column of group.columns) {
      if (column.file_path) throw new Error("External Parquet column files are not supported; select a self-contained file.");
      const meta = column.meta_data;
      if (!meta || meta.num_values < 0n || meta.total_uncompressed_size < 0n || meta.total_uncompressed_size > BigInt(DATASET_MAX_BYTES)) throw new Error("Invalid or oversized Parquet column metadata.");
      values += meta.num_values;
      if (values > MAX_PARQUET_VALUES) throw new Error("Parquet exceeds eight million values.");
    }
    const expanded = metadata.row_groups.reduce((sum, group) => sum + group.total_byte_size, 0n);
    if (expanded < 0n || expanded > BigInt(DATASET_MAX_BYTES)) throw new Error("Parquet uncompressed data exceeds 256 MiB.");
    if (metadata.schema.length > DATASET_COLUMN_LIMIT * 8) throw new Error("Parquet schema is too large.");
    let decodedPageBytes = 0;
    const boundedCompressors = Object.fromEntries(Object.entries(compressors).map(([name, decompress]) => [name, (input: Uint8Array, size: number) => {
      if (!Number.isSafeInteger(size) || size < 0 || size > DATASET_MAX_BYTES) throw new Error("Parquet page is too large.");
      const result = decompress(input, size);
      decodedPageBytes += result.byteLength;
      if (decodedPageBytes > DATASET_MAX_BYTES) throw new Error("Decoded Parquet page is too large.");
      return result;
    }]));
    rows = (await parquetReadObjects({ file, metadata, compressors: boundedCompressors })).map((value, i) => record(value, i + 1));
  } else {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/u, "");
    if (format === "csv" || format === "tsv") rows = decodeDelimited(text, format === "csv" ? "," : "\t");
    else if (format === "json") {
      const value: unknown = JSON.parse(text);
      if (!Array.isArray(value)) throw new Error("JSON datasets must be an array of objects.");
      rows = value.map((row, i) => record(row, i + 1));
    } else if (format === "jsonl" || format === "ndjson") {
      const lines = text.split(/\r?\n/u);
      if (lines.at(-1) === "") lines.pop();
      rows = lines.map((line, i) => { try { return record(JSON.parse(line), i + 1); } catch { return { row: i + 1, error: "Not valid JSON." }; } });
    } else throw new Error("Choose CSV, TSV, JSON, JSONL or Parquet.");
  }
  if (!rows.length || rows.length > DATASET_MAX_EXAMPLES) throw new Error("A source needs 1–100,000 rows.");
  let decodedBytes = 0;
  const columns = new Set<string>();
  for (const row of rows) {
    let encoded: string;
    try { encoded = previewJSON(row.value ?? row.error); } catch { row.error = "Row contains values that cannot be previewed safely."; delete row.value; encoded = row.error; }
    const size = Buffer.byteLength(encoded);
    if (size > DATASET_ROW_BYTES) throw new Error(`Row ${row.row} exceeds 1 MiB.`);
    decodedBytes += size;
    if (decodedBytes > DATASET_MAX_BYTES) throw new Error("Decoded dataset exceeds 256 MiB.");
    for (const key of Object.keys(row.value ?? {})) columns.add(key);
    if (columns.size > DATASET_COLUMN_LIMIT) throw new Error("Dataset exceeds 256 distinct columns.");
  }
  return { rows, decodedBytes, inspection: { path, format, sha256: datasetDigest(bytes), bytes: bytes.length, rows: rows.length, columns: [...columns],
    preview: rows.slice(0, 5).map((row) => ({ row: row.row, text: previewJSON(row.value ?? row.error).slice(0, 400) })),
    errors: rows.filter((row) => row.error).slice(0, 20).map((row) => ({ row: row.row, message: row.error! })) } };
}
