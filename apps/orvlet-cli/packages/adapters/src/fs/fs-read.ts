import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { createFileSystemError, type FileSystemReadBytesRequest, type FileSystemReadBytesResult, type FileSystemReadTextRequest, type FileSystemReadTextRangeRequest, type FileSystemReadTextRangeResult, type FileSystemReadTextResult, type FileSystemListDirectoryRequest, type FileSystemListDirectoryResult, type FileSystemStatRequest, type FileSystemStatResult } from "@orvlet/contracts";
import { decodeTextBuffer, detectLineEndings, normalizeLineEndings, shouldNormalizeLineEndings } from "./text-metadata.js";
import { readTextFileRangeFromNode as readTextRangeFromNode } from "./text-range-reader.js";
import { readFirstBytes, readAtMostBytes } from "./fs-io.js";
import { nodeKind, direntKind, revisionId, resolveAbsoluteRequestPath, hashBuffer, formatByteCount } from "./fs-paths.js";
import { toFileSystemError, throwIfAborted } from "./fs-errors.js";
import { readStableFileFromNode } from "./stable-file-read.js";

export async function statFromNode(request: FileSystemStatRequest): Promise<FileSystemStatResult> {
  const path = resolveAbsoluteRequestPath(request.path);
  try {
    const info = await stat(path);
    const kind = nodeKind(info);
    const realPath = await realpath(path).catch(() => undefined);
    return {
      path,
      ...(realPath ? { realPath } : {}),
      fileId: `${info.dev}:${info.ino}`,
      linkCount: info.nlink,
      kind,
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
      revision:
        kind === "file"
          ? {
              id: revisionId(info.mtimeMs, info.size),
              mtimeMs: info.mtimeMs,
              sizeBytes: info.size,
            }
          : undefined,
    };
  } catch (error) {
    throw toFileSystemError(error, path);
  }
}

export async function readTextFileFromNode(request: FileSystemReadTextRequest): Promise<FileSystemReadTextResult> {
  const path = resolveAbsoluteRequestPath(request.path);

  try {
    const info = await stat(path);
    if (info.isDirectory()) {
      throw createFileSystemError({
        code: "is_directory",
        path,
        message: `Cannot read directory as text file: ${path}`,
      });
    }
    if (!info.isFile()) {
      throw createFileSystemError({
        code: "not_file",
        path,
        message: `Cannot read non-file path as text: ${path}`,
      });
    }

    const maxBytes = request.maxBytes;
    const truncated = maxBytes !== undefined && info.size > maxBytes;
    const buffer = truncated ? await readFirstBytes(path, maxBytes) : await readFile(path);
    const decoded = decodeTextBuffer({ buffer, encoding: request.encoding, path });
    const rawContent = decoded.content;
    const encoding = decoded.encoding;
    const isText = shouldNormalizeLineEndings(encoding);
    const lineEndings = isText ? detectLineEndings(rawContent) : undefined;
    const content = isText ? normalizeLineEndings(rawContent) : rawContent;

    return {
      path,
      content,
      encoding,
      lineEndings,
      bytesRead: buffer.byteLength,
      sizeBytes: info.size,
      truncated,
      revision: {
        id: revisionId(info.mtimeMs, info.size),
        mtimeMs: info.mtimeMs,
        sizeBytes: info.size,
        hash: hashBuffer(buffer),
      },
    };
  } catch (error) {
    throw toFileSystemError(error, path);
  }
}

export async function readBinaryFileFromNode(request: FileSystemReadBytesRequest): Promise<FileSystemReadBytesResult> {
  const path = resolveAbsoluteRequestPath(request.path);

  try {
    if (request.requireStableIdentity === true) {
      const { bytes, info } = await readStableFileFromNode(path, request.maxBytes);
      return { path, content: bytes, bytesRead: bytes.byteLength, sizeBytes: info.size,
        stableIdentityVerified: true,
        revision: { id: revisionId(info.mtimeMs, info.size), mtimeMs: info.mtimeMs,
          sizeBytes: info.size, hash: hashBuffer(bytes) } };
    }
    const info = await stat(path);
    if (info.isDirectory()) {
      throw createFileSystemError({
        code: "is_directory",
        path,
        message: `Cannot read directory as binary file: ${path}`,
      });
    }
    if (!info.isFile()) {
      throw createFileSystemError({
        code: "not_file",
        path,
        message: `Cannot read non-file path as binary: ${path}`,
      });
    }
    if (request.maxBytes !== undefined && info.size > request.maxBytes) {
      throw createFileSystemError({
        code: "too_large",
        path,
        message: `File content (${formatByteCount(info.size)}) exceeds maximum allowed size (${formatByteCount(request.maxBytes)}). Use a smaller file.`,
      });
    }

    const buffer =
      request.maxBytes === undefined
        ? await readFile(path)
        : await readAtMostBytes(path, request.maxBytes + 1, info.size);
    if (request.maxBytes !== undefined && buffer.byteLength > request.maxBytes) {
      // stat and readFile Between the file may grow; the actual reading must also be limited,
      // otherwise maxBytes They cannot either stop the excess content, nor stop the one-time large memory distribution.
      throw createFileSystemError({
        code: "too_large",
        path,
        message: `File content exceeds maximum allowed size (${formatByteCount(request.maxBytes)}). Use a smaller file.`,
      });
    }
    return {
      path,
      content: buffer,
      bytesRead: buffer.byteLength,
      sizeBytes: info.size,
      revision: {
        id: revisionId(info.mtimeMs, info.size),
        mtimeMs: info.mtimeMs,
        sizeBytes: info.size,
        hash: hashBuffer(buffer),
      },
    };
  } catch (error) {
    throw toFileSystemError(error, path);
  }
}

export async function readTextFileRangeFromNode(
  request: FileSystemReadTextRangeRequest,
  options?: { signal?: AbortSignal },
): Promise<FileSystemReadTextRangeResult> {
  const path = resolveAbsoluteRequestPath(request.path);

  try {
    const info = await stat(path);
    if (info.isDirectory()) {
      throw createFileSystemError({
        code: "is_directory",
        path,
        message: `Cannot read directory as text file: ${path}`,
      });
    }
    if (!info.isFile()) {
      throw createFileSystemError({
        code: "not_file",
        path,
        message: `Cannot read non-file path as text: ${path}`,
      });
    }

    return await readTextRangeFromNode({ ...request, path }, info, options?.signal);
  } catch (error) {
    throw toFileSystemError(error, path);
  }
}

export async function listDirectoryFromNode(
  request: FileSystemListDirectoryRequest,
  options?: { signal?: AbortSignal },
): Promise<FileSystemListDirectoryResult> {
  const path = resolveAbsoluteRequestPath(request.path);
  const startedAt = Date.now();

  try {
    throwIfAborted(options?.signal);
    const info = await stat(path);
    if (!info.isDirectory()) {
      throw createFileSystemError({
        code: "not_file",
        path,
        message: `Directory listing path must be a directory: ${path}`,
      });
    }

    const entries = await readdir(path, { withFileTypes: true });
    throwIfAborted(options?.signal);
    const mapped = entries
      .map((entry) => ({
        kind: direntKind(entry),
        name: entry.name,
        path: join(path, entry.name),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));

    return {
      path,
      durationMs: Math.max(0, Date.now() - startedAt),
      entries: mapped,
      numEntries: mapped.length,
    };
  } catch (error) {
    throw toFileSystemError(error, path);
  }
}
