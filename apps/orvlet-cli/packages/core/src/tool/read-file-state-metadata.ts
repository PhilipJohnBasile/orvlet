import { ReadOutputSchema } from "@orvlet/contracts";
import {
  findReadFileStateEntry,
  hashReadFileStateContent,
  nextReadFileStateSnapshotIndex,
} from "./read-file-state.js";
import type { ReadFileStateEntry, ReadFileStateMap } from "./types.js";

export const READ_FILE_STATE_METADATA_SCHEMA_VERSION = 1;
export type PersistedReadFileStateTool = "Read" | "Write" | "Edit";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;

export interface PersistedReadFileStateMetadata {
  schemaVersion: typeof READ_FILE_STATE_METADATA_SCHEMA_VERSION;
  tool: PersistedReadFileStateTool;
  path: string;
  /**
   * Lowercase hex SHA-256 of the live entry's UTF-16LE encoded content.
   * Raw file text is never persisted in tool-part metadata.
   */
  contentSha256: string;
  /** UTF-16 code-unit length (`content.length`) for O(1) stale mismatch checks. */
  contentLength?: number;
  offset?: number;
  limit?: number;
  isPartialView: boolean;
  readAtMs: number;
  revisionId: string;
  mtimeMs: number;
  sizeBytes: number;
  /**
   * Monotonic sequence assigned synchronously when updating ReadFileState so parallel
   * Read/Edit/Write tool calls in one assistant message replay in exact live write order.
   */
  snapshotIndex?: number;
}

export function createReadFileStateMetadata(input: {
  completedAt: Date;
  entry?: ReadFileStateEntry;
  output: unknown;
  readFileState?: ReadFileStateMap;
  snapshotIndex?: number;
  toolInput: unknown;
  toolName: string;
}): PersistedReadFileStateMetadata | undefined {
  if (input.toolName !== "Read") return undefined;

  const parsedOutput = ReadOutputSchema.safeParse(input.output);
  if (!parsedOutput.success) return undefined;
  const output = parsedOutput.data;
  // Only genuine content reads write snapshots; file_unchanged reuses the earlier read snapshot.
  if (output.type !== "text") return undefined;

  const toolInput = asRecord(input.toolInput);
  const offset = toolInput ? numberField(toolInput, "offset") : undefined;
  const limit = toolInput ? numberField(toolInput, "limit") : undefined;
  const entry =
    input.entry ??
    findReadFileStateEntry(
      input.readFileState,
      output.filePath,
      offset === undefined ? 1 : offset,
      limit,
    );
  return createReadFileStateMetadataFromEntry({
    completedAt: input.completedAt,
    entry,
    readFileState: input.readFileState,
    snapshotIndex: input.snapshotIndex,
    toolName: "Read",
  });
}

export function createReadFileStateMetadataFromEntry(input: {
  completedAt: Date;
  entry?: ReadFileStateEntry;
  readFileState?: ReadFileStateMap;
  snapshotIndex?: number;
  toolName: PersistedReadFileStateTool;
}): PersistedReadFileStateMetadata | undefined {
  const entry = input.entry;
  if (!entry) return undefined;
  if (entry.mtimeMs === undefined || entry.sizeBytes === undefined || !entry.revisionId) {
    // Resume stale guard requires mtimeMs, sizeBytes, and revisionId; incomplete freshness
    // metadata must not be treated as a verifiable prior read.
    return undefined;
  }
  // Only freshly read/written live entries carrying content emit new metadata snapshots.
  if (entry.content === undefined) return undefined;

  const snapshotIndex =
    input.snapshotIndex ??
    entry.snapshotIndex ??
    (input.readFileState ? nextReadFileStateSnapshotIndex(input.readFileState) : undefined);

  return {
    schemaVersion: READ_FILE_STATE_METADATA_SCHEMA_VERSION,
    tool: input.toolName,
    path: entry.path,
    contentSha256: hashReadFileStateContent(entry.content),
    contentLength: entry.content.length,
    ...(entry.offset === undefined ? {} : { offset: entry.offset }),
    ...(entry.limit === undefined ? {} : { limit: entry.limit }),
    isPartialView: entry.isPartialView,
    readAtMs: input.completedAt.getTime(),
    revisionId: entry.revisionId,
    mtimeMs: entry.mtimeMs,
    sizeBytes: entry.sizeBytes,
    ...(snapshotIndex === undefined ? {} : { snapshotIndex }),
  };
}

/**
 * Parses persisted `metadata.readFileState` into a hash-only snapshot.
 * Backward compatible with zero DB migration: legacy snapshots storing raw `content`
 * without `contentSha256` are hashed via UTF-16LE SHA-256 on read and never retain raw text.
 */
export function parseReadFileStateMetadata(
  metadata: unknown,
): PersistedReadFileStateMetadata | undefined {
  const record = asRecord(metadata);
  if (!record) return undefined;
  const readState = asRecord(record.readFileState);
  if (!readState) return undefined;

  if (readState.schemaVersion !== READ_FILE_STATE_METADATA_SCHEMA_VERSION) return undefined;
  const tool = stringField(readState, "tool");
  if (!isPersistedReadFileStateTool(tool)) return undefined;

  const path = stringField(readState, "path");
  const rawHash = stringField(readState, "contentSha256");
  const legacyContent = stringField(readState, "content");

  let contentSha256: string | undefined;
  let contentLength: number | undefined;
  if (rawHash !== undefined) {
    if (!SHA256_HEX_PATTERN.test(rawHash)) return undefined;
    contentSha256 = rawHash.toLowerCase();
    const parsedLength = nonNegativeIntField(readState, "contentLength");
    if (parsedLength !== undefined) {
      contentLength = parsedLength;
    } else if (legacyContent !== undefined) {
      contentLength = legacyContent.length;
    }
  } else if (legacyContent !== undefined) {
    contentSha256 = hashReadFileStateContent(legacyContent);
    contentLength = legacyContent.length;
  }

  const readAtMs = numberField(readState, "readAtMs");
  const isPartialView = booleanField(readState, "isPartialView");
  const revisionId = stringField(readState, "revisionId");
  const mtimeMs = numberField(readState, "mtimeMs");
  const sizeBytes = numberField(readState, "sizeBytes");
  if (
    !path ||
    !contentSha256 ||
    readAtMs === undefined ||
    isPartialView === undefined ||
    !revisionId ||
    mtimeMs === undefined ||
    sizeBytes === undefined
  ) {
    return undefined;
  }
  const offset = numberField(readState, "offset");
  const limit = numberField(readState, "limit");
  const snapshotIndex = nonNegativeIntField(readState, "snapshotIndex");

  return {
    schemaVersion: READ_FILE_STATE_METADATA_SCHEMA_VERSION,
    tool,
    path,
    contentSha256,
    ...(contentLength === undefined ? {} : { contentLength }),
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
    isPartialView,
    readAtMs,
    revisionId,
    mtimeMs,
    sizeBytes,
    ...(snapshotIndex === undefined ? {} : { snapshotIndex }),
  };
}

function isPersistedReadFileStateTool(value: unknown): value is PersistedReadFileStateTool {
  return value === "Read" || value === "Write" || value === "Edit";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeIntField(record: Record<string, unknown>, key: string): number | undefined {
  const value = numberField(record, key);
  if (value === undefined || value < 0 || !Number.isInteger(value)) return undefined;
  return value;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}
