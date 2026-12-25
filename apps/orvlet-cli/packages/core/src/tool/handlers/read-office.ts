// Read for Office Open XML documents (specs/document-reading.md): the text of .docx, .xlsx and
// .pptx files, extracted with the shared bounded ZIP reader and XML scanner
// (`@orvlet/shared/office-text`). The extracted text is not the file's bytes, so it never enters the
// read-file state (Edit/Write stay refused).

import { basename, extname } from "node:path";
import {
  CoreErrorType,
  READ_DEFAULT_MAX_LINES,
  createCoreError,
  isFileSystemPortError,
  type ReadTextOutput,
  type TraceContext,
} from "@orvlet/contracts";
import {
  OFFICE_READ_MAX_INPUT_BYTES,
  OfficeDocumentError,
  extractOfficeDocumentText,
  type OfficeDocumentKind,
} from "@orvlet/shared/office-text";
import { estimateTokens } from "../../context/utils.js";
import type { ToolExecutionContext } from "../types.js";
import { resolveReadMaxOutputTokens } from "./read-text.js";

export * from "@orvlet/shared/office-text";

// ---------------------------------------------------------------------------------------------
// Read tool
// ---------------------------------------------------------------------------------------------

const OFFICE_KIND_LABEL: Readonly<Record<OfficeDocumentKind, string>> = {
  docx: "Word document",
  xlsx: "Excel workbook",
  pptx: "PowerPoint presentation",
};

export function readFailure(message: string, code: string, filePath: string, cause?: unknown): Error {
  return createCoreError(CoreErrorType.ToolExecutionFailed, message, {
    ...(cause instanceof Error ? { cause } : {}),
    context: { code, filePath },
    recoverable: true,
  });
}

/** Lines of extracted text as a Read text result, honoring offset/limit and the token budget. */
export function officeTextToReadOutput(input: {
  filePath: string;
  kind: OfficeDocumentKind;
  text: string;
  sizeBytes: number;
  offset?: number;
  limit?: number;
  contextWindow?: number;
}): ReadTextOutput {
  return derivedTextToReadOutput({
    filePath: input.filePath,
    text: input.text,
    sizeBytes: input.sizeBytes,
    sourceNotice: `Text extracted from ${basename(input.filePath)} (${OFFICE_KIND_LABEL[input.kind]}); formatting, images and embedded objects are not included.`,
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
  });
}

/**
 * Text Orvlet derived from a binary file (Office text, an archive listing, a SQLite summary) as a
 * Read text result, honoring offset/limit and the token budget. The notice says it is not the
 * file's content, and callers never record it in the read-file state (specs/document-reading.md).
 */
export function derivedTextToReadOutput(input: {
  filePath: string;
  text: string;
  sizeBytes: number;
  sourceNotice: string;
  offset?: number;
  limit?: number;
  contextWindow?: number;
}): ReadTextOutput {
  const lines = input.text.split("\n");
  const startLine = input.offset !== undefined && input.offset > 1 ? input.offset : 1;
  const requested = input.limit ?? READ_DEFAULT_MAX_LINES;
  const maxOutputTokens = resolveReadMaxOutputTokens(input.contextWindow);
  let selected = lines.slice(startLine - 1, startLine - 1 + requested);
  let cutByBudget = false;
  while (selected.length > 1 && estimateTokens(selected.join("\n")) > Math.floor(maxOutputTokens * 0.85)) {
    selected = selected.slice(0, Math.max(1, Math.floor(selected.length * 0.8)));
    cutByBudget = true;
  }
  const endLine = startLine + selected.length - 1;
  const notice = [
    input.sourceNotice,
    "This is not the file's content: Edit and Write cannot change this file.",
  ];
  if (selected.length > 0 && (startLine > 1 || endLine < lines.length)) {
    notice.push(
      `Showing lines ${startLine}-${endLine} of ${lines.length}.` +
        (endLine < lines.length ? ` Use Read with offset ${endLine + 1} to continue.` : ""),
    );
  }
  return {
    type: "text",
    filePath: input.filePath,
    content: selected.join("\n"),
    numLines: selected.length,
    startLine,
    totalLines: lines.length,
    sizeBytes: input.sizeBytes,
    ...(cutByBudget || endLine < lines.length ? { truncated: true } : {}),
    partialViewNotice: notice.join(" "),
  };
}

export async function readOfficeDocumentFile(
  input: { filePath: string; kind: OfficeDocumentKind; offset?: number; limit?: number; trace: TraceContext },
  context: ToolExecutionContext,
): Promise<ReadTextOutput> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for Read tool", {
      context: { toolCallId: context.toolCallId, toolName: "Read" },
      recoverable: false,
    });
  }
  let read;
  try {
    read = await fileSystemPort.readBinaryFile(
      { path: input.filePath, maxBytes: OFFICE_READ_MAX_INPUT_BYTES, trace: input.trace },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") {
      throw readFailure(
        `The document is larger than ${OFFICE_READ_MAX_INPUT_BYTES / 1024 / 1024} MiB, the limit for reading Office files.`,
        "read_office_too_large",
        input.filePath,
        error,
      );
    }
    throw error;
  }
  let text: string;
  try {
    text = extractOfficeDocumentText(read.content, input.kind);
  } catch (error) {
    if (error instanceof OfficeDocumentError) {
      throw readFailure(error.message, "read_office_invalid", input.filePath, error);
    }
    throw error;
  }
  return officeTextToReadOutput({
    filePath: input.filePath,
    kind: input.kind,
    text,
    sizeBytes: read.sizeBytes,
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(context.model?.properties.contextWindow !== undefined
      ? { contextWindow: context.model.properties.contextWindow }
      : {}),
  });
}

export function legacyOfficeError(filePath: string, replacement: string): Error {
  return readFailure(
    `${extname(filePath)} files are not supported. Save the file as ${replacement} and read that instead.`,
    "read_office_legacy_format",
    filePath,
  );
}

/** First-line notice for CSV and TSV reads: row count and column names. */
export function delimitedTextNotice(output: Pick<ReadTextOutput, "filePath" | "content" | "startLine" | "totalLines">): string | null {
  const extension = extname(output.filePath).toLowerCase();
  if (extension !== ".csv" && extension !== ".tsv") return null;
  if (output.startLine > 1 || !output.content) return null;
  const firstLine = output.content.split(/\r?\n/u, 1)[0] ?? "";
  const delimiter = extension === ".tsv" ? "\t" : ",";
  const columns = splitDelimitedLine(firstLine, delimiter).map((column) => column.trim());
  const rowCount = Math.max(0, output.totalLines - 1);
  const shown = columns.slice(0, 30).join(", ");
  return (
    `${extension === ".tsv" ? "TSV" : "CSV"} file: ${rowCount} data rows below the header, ` +
    `${columns.length} columns: ${shown}${columns.length > 30 ? ", …" : ""}.`
  );
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else current += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) {
      cells.push(current);
      current = "";
    } else current += char;
  }
  cells.push(current);
  return cells;
}
