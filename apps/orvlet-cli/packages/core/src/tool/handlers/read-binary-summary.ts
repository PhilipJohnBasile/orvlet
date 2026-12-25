// Read of archives and SQLite databases (specs/document-reading.md "Archives and SQLite databases"):
// the file's bytes are read through the FileSystemPort (so remote workspaces read on their own
// Host), summarized as text, and returned as a Read text result that never enters the read-file
// state.

import {
  CoreErrorType,
  createCoreError,
  isFileSystemPortError,
  type FileSystemReadBytesResult,
  type ReadTextOutput,
  type TraceContext,
} from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";
import {
  ARCHIVE_READ_MAX_INPUT_BYTES,
  ArchiveReadError,
  archiveListingText,
  archiveSourceNotice,
  type ArchiveKind,
} from "./read-archive.js";
import { derivedTextToReadOutput, readFailure } from "./read-office.js";
import {
  SQLITE_READ_MAX_INPUT_BYTES,
  SqliteReadError,
  hasSqliteHeader,
  sqliteSummaryText,
  sqliteSourceNotice,
} from "./read-sqlite.js";

interface SummaryReadInput {
  filePath: string;
  offset?: number;
  limit?: number;
  trace: TraceContext;
}

async function readBytes(
  input: SummaryReadInput,
  context: ToolExecutionContext,
  maxBytes: number,
  tooLarge: { message: string; code: string },
): Promise<FileSystemReadBytesResult> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for Read tool", {
      context: { toolCallId: context.toolCallId, toolName: "Read" },
      recoverable: false,
    });
  }
  try {
    return await fileSystemPort.readBinaryFile(
      { path: input.filePath, maxBytes, trace: input.trace },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") {
      throw readFailure(tooLarge.message, tooLarge.code, input.filePath, error);
    }
    throw error;
  }
}

function rangeOptions(input: SummaryReadInput): { offset?: number; limit?: number } {
  return {
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  };
}

export async function readArchiveFile(
  input: SummaryReadInput & { kind: ArchiveKind },
  context: ToolExecutionContext,
): Promise<ReadTextOutput> {
  const read = await readBytes(input, context, ARCHIVE_READ_MAX_INPUT_BYTES, {
    message:
      `The archive is larger than ${ARCHIVE_READ_MAX_INPUT_BYTES / 1024 / 1024} MiB, the limit for listing archives with Read. ` +
      "Use `unzip -l` or `tar -tf` in the shell instead.",
    code: "read_archive_too_large",
  });
  let text: string;
  try {
    text = archiveListingText(read.content, input.kind);
  } catch (error) {
    if (error instanceof ArchiveReadError) {
      throw readFailure(error.message, "read_archive_invalid", input.filePath, error);
    }
    throw error;
  }
  return derivedTextToReadOutput({
    filePath: input.filePath,
    text,
    sizeBytes: read.sizeBytes,
    sourceNotice: archiveSourceNotice(input.filePath, input.kind),
    ...rangeOptions(input),
  });
}

/**
 * Summarizes a SQLite database, or returns null when the file does not start with the SQLite
 * header (a `.db` file of another kind is then read as before).
 */
export async function readSqliteFileIfDatabase(
  input: SummaryReadInput,
  context: ToolExecutionContext,
): Promise<ReadTextOutput | null> {
  const read = await readBytes(input, context, SQLITE_READ_MAX_INPUT_BYTES, {
    message:
      `The database is larger than ${SQLITE_READ_MAX_INPUT_BYTES / 1024 / 1024} MiB, the limit for reading SQLite files with Read. ` +
      "Use `sqlite3` in the shell instead.",
    code: "read_sqlite_too_large",
  });
  if (!hasSqliteHeader(read.content)) return null;
  const walPending = await hasPendingWal(input, context);
  let text: string;
  try {
    text = sqliteSummaryText(read.content, { walPending });
  } catch (error) {
    if (error instanceof SqliteReadError) {
      throw readFailure(error.message, "read_sqlite_invalid", input.filePath, error);
    }
    throw error;
  }
  return derivedTextToReadOutput({
    filePath: input.filePath,
    text,
    sizeBytes: read.sizeBytes,
    sourceNotice: sqliteSourceNotice(input.filePath),
    ...rangeOptions(input),
  });
}

async function hasPendingWal(input: SummaryReadInput, context: ToolExecutionContext): Promise<boolean> {
  try {
    const stat = await context.fileSystemPort!.stat(
      { path: `${input.filePath}-wal`, trace: input.trace },
      { signal: context.abortSignal },
    );
    return stat.kind === "file" && stat.sizeBytes > 0;
  } catch {
    return false;
  }
}
