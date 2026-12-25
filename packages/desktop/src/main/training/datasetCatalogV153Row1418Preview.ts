import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  datasetCatalogPreviewSchema,
  type DatasetCatalogPreview,
  type DatasetCatalogRequest,
} from "@orvlet/shared/train-and-export";
import { decodeDatasetSource, decodeDelimited } from "./datasetDecode.js";
import {
  datasetFileURL,
  fetchProvider,
  inspectDataset,
  readResponseBytes,
  responseError,
  selectConfigFile,
  StaleTransferError,
} from "./datasetCatalogV153Row1418Providers.js";

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_ROWS = 20;

export async function previewLocalDataset(path: string, request: Extract<DatasetCatalogRequest, { op: "previewDatasetSplit" }>): Promise<DatasetCatalogPreview> {
  const decoded = await decodeDatasetSource(path);
  const rows = decoded.rows.slice(0, MAX_PREVIEW_ROWS).map((row) => row.value
    ? Object.fromEntries(Object.entries(row.value).map(([key, value]) => [key, previewCell(value)]))
    : { __preview_error: row.error ?? "Row could not be decoded." });
  const names = new Set(decoded.inspection.columns);
  if (decoded.rows.slice(0, MAX_PREVIEW_ROWS).some((row) => row.error)) names.add("__preview_error");
  const columns = [...names].slice(0, 256).map((name) => ({
    name,
    type: name === "__preview_error" ? "issue" : inferPreviewType(decoded.rows, name),
  }));
  return datasetCatalogPreviewSchema.parse({ ...request, columns, rows });
}

export async function previewDataset(fetcher: typeof fetch, request: Extract<DatasetCatalogRequest, { op: "previewDatasetSplit" }>): Promise<DatasetCatalogPreview> {
  const inspection = await inspectDataset(fetcher, request.provider, request.repoId, request.revision);
  const file = selectConfigFile(inspection, request.config, request.split, request.filePath);
  const format = extname(file.path).slice(1).toLowerCase();
  if (["parquet", "arrow"].includes(format)) {
    throw new Error("Download this exact revision first to preview Parquet or Arrow data locally.");
  }
  if (!["csv", "tsv", "json", "jsonl", "ndjson"].includes(format)) {
    throw new Error("This dataset file format cannot be previewed. Choose a CSV, TSV, JSON or JSONL file.");
  }

  const response = await fetchProvider(fetcher, request.provider, datasetFileURL(request.provider, request.repoId, inspection.revision, file.path), {
    method: "GET",
    headers: { "Accept-Encoding": "identity", Range: `bytes=0-${MAX_PREVIEW_BYTES - 1}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200 && response.status !== 206) throw await responseError(response, request.provider, "preview");
  if (response.status === 200 && file.sizeBytes !== undefined && file.sizeBytes > MAX_PREVIEW_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The provider does not support bounded range previews for this file. Download the selected file to preview it locally.");
  }
  const range = response.status === 206 ? parsePreviewContentRange(response) : undefined;
  if (range && range.total !== undefined && file.sizeBytes !== undefined && range.total !== file.sizeBytes) {
    throw new StaleTransferError("The preview response size does not match the selected pinned revision.");
  }
  const bytes = await readResponseBytes(response, MAX_PREVIEW_BYTES);
  if (range && range.end - range.start + 1 !== bytes.byteLength) throw new StaleTransferError("The provider returned an incomplete preview range.");
  const totalBytes = range?.total ?? file.sizeBytes;
  if (response.status === 200 && file.sizeBytes !== undefined && bytes.byteLength !== file.sizeBytes) {
    throw new StaleTransferError("The preview response size does not match the selected pinned file.");
  }
  const complete = response.status === 200 || (totalBytes !== undefined && bytes.byteLength === totalBytes);
  if (complete) assertPinnedDigest(bytes, file);
  const textValue = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/u, "");
  const decodedRows = parsePreviewRows(textValue, format, complete);
  const names = new Set<string>();
  for (const row of decodedRows) for (const name of Object.keys(row.value ?? {})) names.add(name);
  if (decodedRows.some((row) => row.error)) names.add("__preview_error");
  const columns = [...names].slice(0, 256).map((name) => ({
    name,
    type: name === "__preview_error" ? "issue" : inferPreviewType(decodedRows, name),
  }));
  const rows = decodedRows.slice(0, MAX_PREVIEW_ROWS).map((row) => row.value
    ? Object.fromEntries(Object.entries(row.value).map(([key, value]) => [key, previewCell(value)]))
    : { __preview_error: row.error ?? "Row could not be decoded." });
  return datasetCatalogPreviewSchema.parse({
    provider: request.provider,
    repoId: request.repoId,
    revision: inspection.revision,
    config: request.config,
    split: request.split,
    filePath: file.path,
    columns,
    rows,
  });
}

/** A whole-file preview must be the exact pinned bytes when the provider listed a digest for them. */
function assertPinnedDigest(bytes: Buffer, file: { sha256?: string; gitBlobSHA1?: string }): void {
  if (file.sha256 && createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
    throw new StaleTransferError("The preview bytes do not match the selected file's pinned SHA-256.");
  }
  if (file.gitBlobSHA1 && createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex") !== file.gitBlobSHA1) {
    throw new StaleTransferError("The preview bytes do not match the selected file's pinned git object id.");
  }
}

function parsePreviewContentRange(response: Response): { start: number; end: number; total?: number } {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(response.headers.get("content-range") ?? "");
  if (!match || Number(match[1]) !== 0 || Number(match[2]) < Number(match[1])) {
    throw new StaleTransferError("The provider returned an invalid preview range.");
  }
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    ...(match[3] === "*" ? {} : { total: Number(match[3]) }),
  };
}

function parsePreviewRows(textValue: string, format: string, complete: boolean): Array<{ row: number; value?: Record<string, unknown>; error?: string }> {
  if (format === "csv" || format === "tsv") {
    const delimiter = format === "csv" ? "," : "\t";
    const bounded = complete ? textValue : completeDelimitedPrefix(textValue, delimiter);
    return decodeDelimited(bounded, delimiter).slice(0, MAX_PREVIEW_ROWS);
  }
  if (format === "json") {
    if (!complete) throw new Error("JSON arrays need the full file for a safe preview. Download this pinned file to continue.");
    let parsed: unknown;
    try { parsed = JSON.parse(textValue) as unknown; } catch { throw new Error("This JSON file is not a complete JSON array preview."); }
    if (!Array.isArray(parsed)) throw new Error("JSON dataset previews must contain an array of objects.");
    return parsed.slice(0, MAX_PREVIEW_ROWS).map((item, index) => ({ row: index + 1, ...previewObject(item) }));
  }
  const lines = textValue.split(/\r?\n/u);
  if (complete && lines.at(-1) === "") lines.pop();
  else if (!complete) lines.pop();
  return lines.slice(0, MAX_PREVIEW_ROWS).map((line, index) => {
    try { return { row: index + 1, ...previewObject(JSON.parse(line) as unknown) }; }
    catch { return { row: index + 1, error: "Not valid JSON." }; }
  });
}

function previewObject(value: unknown): { value?: Record<string, unknown>; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Each preview row must be an object." };
  return { value: value as Record<string, unknown> };
}

function completeDelimitedPrefix(textValue: string, delimiter: string): string {
  let quoted = false;
  let fieldStart = true;
  let completeRows = 0;
  let lastComplete = 0;
  for (let index = 0; index < textValue.length; index += 1) {
    const char = textValue[index]!;
    if (quoted) {
      if (char === '"') {
        if (textValue[index + 1] === '"') index += 1;
        else quoted = false;
      }
      continue;
    }
    if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (char === delimiter) {
      fieldStart = true;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && textValue[index + 1] === "\n") index += 1;
      completeRows += 1;
      lastComplete = index + 1;
      fieldStart = true;
      if (completeRows >= MAX_PREVIEW_ROWS + 1) return textValue.slice(0, lastComplete);
    } else {
      fieldStart = false;
    }
  }
  return textValue.slice(0, lastComplete);
}

function inferPreviewType(rows: readonly { value?: Record<string, unknown> }[], name: string): string {
  const types = new Set(rows.flatMap((row) => row.value && name in row.value ? [previewValueType(row.value[name])] : []));
  return types.size === 1 ? [...types][0]! : types.size === 0 ? "unknown" : "mixed";
}

function previewValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value === "object" ? "object" : typeof value;
}

function previewCell(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 4096);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  let serialized: string;
  try { serialized = JSON.stringify(value, (_key, nested) => typeof nested === "bigint" ? nested.toString() : nested); }
  catch { serialized = "[value could not be previewed]"; }
  return serialized.slice(0, 4096);
}
