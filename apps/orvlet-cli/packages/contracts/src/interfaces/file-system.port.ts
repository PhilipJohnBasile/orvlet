// ============================================================
// FileSystem Port - file I/O boundary
// ============================================================

import type { ExecutionContext, TraceContext } from "../tracing/tracer.js";

export type FileSystemErrorCode =
  | "not_found"
  | "permission_denied"
  | "is_directory"
  | "not_file"
  | "too_large"
  | "stale_write"
  | "already_exists"
  | "invalid_path"
  | "invalid_pattern"
  | "unsupported"
  | "binary"
  | "cancelled"
  | "io_error";

export interface FileSystemErrorDetails {
  code: FileSystemErrorCode;
  path?: string;
  message: string;
  cause?: unknown;
}

export class FileSystemPortError extends Error {
  readonly code: FileSystemErrorCode;
  readonly path?: string;
  override readonly cause?: unknown;

  constructor(details: FileSystemErrorDetails) {
    super(details.message);
    this.name = "FileSystemPortError";
    this.code = details.code;
    this.path = details.path;
    this.cause = details.cause;
  }
}

export function createFileSystemError(details: FileSystemErrorDetails): FileSystemPortError {
  return new FileSystemPortError(details);
}

export function isFileSystemPortError(error: unknown): error is FileSystemPortError {
  return error instanceof FileSystemPortError;
}

export type FileSystemNodeKind = "file" | "directory" | "symlink" | "other" | "missing";

export interface FileSystemRevision {
  id: string;
  mtimeMs?: number;
  sizeBytes?: number;
  hash?: string;
}

export type FileSystemLineEndings = "LF" | "CRLF";
export type FileSystemTextEncoding = BufferEncoding | "gb2312" | "gbk" | "gb18030";

export interface FileSystemStatRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  trace?: TraceContext;
}

export interface FileSystemStatResult {
  path: string;
  /** The path after resolving symbolic links, when the adapter can tell. */
  realPath?: string;
  /** Identity of the file on its volume (`device:inode`), when the adapter can tell. */
  fileId?: string;
  /** Number of hard links to the file, when the adapter can tell. */
  linkCount?: number;
  kind: FileSystemNodeKind;
  sizeBytes: number;
  mtimeMs?: number;
  revision?: FileSystemRevision;
}

export interface FileSystemCreateDirectoryRequest {
  /** Normalized absolute path. Parent directories are created recursively. */
  path: string;
  trace?: TraceContext;
}

export interface FileSystemCreateDirectoryResult {
  path: string;
}

export interface FileSystemReadTextRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  encoding?: FileSystemTextEncoding;
  maxBytes?: number;
  trace?: TraceContext;
}

export interface FileSystemReadTextResult {
  path: string;
  /**
   * Text content normalized to LF line endings for tool/core consumption.
   * The original dominant file line ending is reported via `lineEndings`.
   */
  content: string;
  encoding: FileSystemTextEncoding;
  /** Dominant line ending style observed before LF normalization. */
  lineEndings?: FileSystemLineEndings;
  bytesRead: number;
  sizeBytes: number;
  truncated: boolean;
  revision?: FileSystemRevision;
}

export interface FileSystemReadBytesRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  /** Optional total file size guard. Exceeding it fails with `too_large`; it does not truncate. */
  maxBytes?: number;
  /** Opt-in bounded read that refuses symlinks, replacement and mutation. */
  requireStableIdentity?: boolean;
  trace?: TraceContext;
}

export interface FileSystemReadBytesResult {
  path: string;
  content: Uint8Array;
  bytesRead: number;
  sizeBytes: number;
  revision?: FileSystemRevision;
  /** Present only when the filesystem owner completed the requested stable-read checks. */
  stableIdentityVerified?: true;
}

export interface FileSystemReadTextRangeRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  encoding?: FileSystemTextEncoding;
  /** Zero-based logical line offset. Tool-facing one-based offsets are translated before this port. */
  offsetLine?: number;
  /** Number of logical lines to return. Omit to return from offset through EOF. */
  limitLines?: number;
  /** Optional total file size guard. Exceeding it fails with `too_large`; it does not truncate. */
  maxBytes?: number;
  trace?: TraceContext;
}

export interface FileSystemReadTextRangeResult {
  path: string;
  /**
   * Selected text content normalized to LF line endings for tool/core consumption.
   * The original dominant file line ending is reported via `lineEndings`.
   */
  content: string;
  encoding: FileSystemTextEncoding;
  /** Dominant line ending style observed before LF normalization. */
  lineEndings?: FileSystemLineEndings;
  /** Number of bytes consumed by the adapter while producing this range. */
  bytesRead: number;
  /** Total file size in bytes. */
  sizeBytes: number;
  /** True only for adapters that intentionally truncate range reads. Node adapter range reads fail instead. */
  truncated: boolean;
  /** One-based line number of the first returned/requested line. */
  startLine: number;
  /** Number of lines returned in `content`. */
  lineCount: number;
  /** Total logical line count in the file. */
  totalLines: number;
  revision?: FileSystemRevision;
}

export interface FileSystemWriteTextRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  content: string;
  encoding?: FileSystemTextEncoding;
  /** Restore this line ending style while writing logical LF-normalized text. */
  lineEndings?: FileSystemLineEndings;
  createParents?: boolean;
  atomic?: boolean;
  /** Refuse to replace a path that already exists. Mutually exclusive with expectedRevision. */
  exclusive?: boolean;
  expectedRevision?: FileSystemRevision;
  trace?: TraceContext;
}

export interface FileSystemWriteTextResult {
  path: string;
  bytesWritten: number;
  revision?: FileSystemRevision;
}

/** A new binary file (GenerateImage, specs/orvlet-engine-images.md). */
export interface FileSystemWriteBytesRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  content: Uint8Array;
  createParents?: boolean;
  /** Fail with `already_exists` instead of replacing an existing file. */
  exclusive?: boolean;
  trace?: TraceContext;
}

export interface FileSystemWriteBytesResult {
  path: string;
  bytesWritten: number;
  revision?: FileSystemRevision;
}

export interface FileSystemRemoveFileRequest {
  /** Normalized absolute path. Relative paths are resolved by the tool layer. */
  path: string;
  /** Treat a missing file as a completed no-op. */
  missingOk?: boolean;
  /** Refuse to remove the file if its revision changed since it was read. */
  expectedRevision?: FileSystemRevision;
  trace?: TraceContext;
}

export interface FileSystemRemoveFileResult {
  path: string;
  removed: boolean;
}

export interface FileSystemTrashFileRequest {
  /** Normalized absolute path of the file to move to the operating system trash. */
  path: string;
  trace?: TraceContext;
}

export interface FileSystemTrashFileResult {
  path: string;
  /** Where the file now lives in the trash. */
  trashPath: string;
}

export interface FileSystemListDirectoryRequest {
  /** Normalized absolute directory path. Relative paths are resolved by the caller. */
  path: string;
  trace?: TraceContext;
}

export interface FileSystemListDirectoryEntry {
  kind: FileSystemNodeKind;
  name: string;
  path: string;
}

export interface FileSystemListDirectoryResult {
  durationMs: number;
  entries: FileSystemListDirectoryEntry[];
  numEntries: number;
  path: string;
}

export interface FileSystemSearchFilesRequest {
  /** Normalized absolute directory path. Relative paths are resolved by the tool layer. */
  path: string;
  /** Glob pattern relative to path unless the adapter documents additional support. */
  pattern: string;
  maxResults?: number;
  offset?: number;
  trace?: TraceContext;
}

export interface FileSystemSearchFilesResult {
  path: string;
  pattern: string;
  durationMs: number;
  files: string[];
  numFiles: number;
  truncated: boolean;
}

export type FileSystemTextSearchOutputMode = "content" | "files_with_matches" | "count";

export interface FileSystemSearchTextRequest {
  /** Normalized absolute file or directory path. Relative paths are resolved by the tool layer. */
  path: string;
  pattern: string;
  glob?: string;
  outputMode?: FileSystemTextSearchOutputMode;
  beforeContext?: number;
  afterContext?: number;
  context?: number;
  showLineNumbers?: boolean;
  onlyMatching?: boolean;
  ignoreCase?: boolean;
  type?: string;
  headLimit?: number;
  offset?: number;
  multiline?: boolean;
  trace?: TraceContext;
}

export interface FileSystemSearchTextEntry {
  path: string;
  lineNumber?: number;
  text?: string;
  count?: number;
  matched?: boolean;
}

export interface FileSystemSearchTextResult {
  path: string;
  pattern: string;
  mode: FileSystemTextSearchOutputMode;
  durationMs: number;
  files: string[];
  entries: FileSystemSearchTextEntry[];
  numMatches: number;
  truncated: boolean;
  appliedLimit?: number;
  appliedOffset?: number;
}

export interface FileSystemOperationOptions {
  signal?: AbortSignal;
  context?: ExecutionContext;
}

export interface FileSystemPort {
  /** True only when text writes enforce exclusive and expectedRevision requests. */
  readonly supportsConditionalMutations?: true;
  /** True only when expectedRevision removals are safe at the filesystem mutation boundary. */
  readonly supportsConditionalRemove?: boolean;
  createDirectory(
    request: FileSystemCreateDirectoryRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemCreateDirectoryResult>;
  stat(
    request: FileSystemStatRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemStatResult>;
  readTextFile(
    request: FileSystemReadTextRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemReadTextResult>;
  readBinaryFile(
    request: FileSystemReadBytesRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemReadBytesResult>;
  readTextFileRange(
    request: FileSystemReadTextRangeRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemReadTextRangeResult>;
  writeTextFile(
    request: FileSystemWriteTextRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemWriteTextResult>;
  /** Writes a binary file; optional so hosts without it fail the tool that needs it clearly. */
  writeBinaryFile?(
    request: FileSystemWriteBytesRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemWriteBytesResult>;
  removeFile(
    request: FileSystemRemoveFileRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemRemoveFileResult>;
  /**
   * Moves a file to the operating system trash instead of deleting it (specs/recoverable-deletes.md).
   * Optional so hosts without a trash fail closed or keep removeFile; never falls back to a permanent delete.
   */
  trashFile?(
    request: FileSystemTrashFileRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemTrashFileResult>;
  listDirectory(
    request: FileSystemListDirectoryRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemListDirectoryResult>;
  searchFiles(
    request: FileSystemSearchFilesRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemSearchFilesResult>;
  searchText(
    request: FileSystemSearchTextRequest,
    options?: FileSystemOperationOptions,
  ): Promise<FileSystemSearchTextResult>;
}
