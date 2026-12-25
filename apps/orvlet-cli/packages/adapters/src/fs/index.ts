import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { assertNotHardLinked, assertParentUnchanged, assertPrivateStateWriteAllowed, guardedFileRequest, guardedWriteFile, usesGuardedWriter } from "@orvlet/shared/command-sandbox-spawn";
import { createFileSystemError, isFileSystemPortError, type FileSystemPort, type FileSystemCreateDirectoryRequest, type FileSystemCreateDirectoryResult, type FileSystemReadBytesRequest, type FileSystemReadBytesResult, type FileSystemReadTextRequest, type FileSystemReadTextRangeRequest, type FileSystemReadTextRangeResult, type FileSystemReadTextResult, type FileSystemListDirectoryRequest, type FileSystemListDirectoryResult, type FileSystemRemoveFileRequest, type FileSystemRemoveFileResult, type FileSystemTrashFileRequest, type FileSystemTrashFileResult, type FileSystemRevision, type FileSystemSearchFilesRequest, type FileSystemSearchFilesResult, type FileSystemSearchTextRequest, type FileSystemSearchTextResult, type FileSystemStatRequest, type FileSystemStatResult, type FileSystemWriteTextRequest, type FileSystemWriteTextResult, type FileSystemWriteBytesRequest, type FileSystemWriteBytesResult } from "@orvlet/contracts";
import { applyRequestedLineEndings, encodeTextContent } from "./text-metadata.js";
import { maybeThrowStorageFsFault } from "../storage/fs-fault-injection.js";
import { statFromNode, readTextFileFromNode, readBinaryFileFromNode, readTextFileRangeFromNode, listDirectoryFromNode } from "./fs-read.js";
import { restoreStagedPath, atomicWrite } from "./fs-io.js";
import { assertPerforceFileEditable } from "./perforce-workspace.js";
import { revisionId, resolveAbsoluteRequestPath, hashBuffer, walkFiles, createGlobMatcher, toPosixRelative } from "./fs-paths.js";
import { getNodeErrorCode, toFileSystemError, RipgrepRuntimeFailure, throwIfAborted } from "./fs-errors.js";
import { DEFAULT_GLOB_MAX_RESULTS } from "./fs-policy.js";
import { searchTextWithRipgrep, searchTextWithJavaScript } from "./text-search.js";

export interface NodeFileSystemAdapterOptions {
  textSearchEngine?: "ripgrep" | "javascript";
  /** Trash folder for trashFile; defaults to the operating system user trash (macOS and Linux). */
  trashDirectory?: string;
}

function defaultTrashDirectory(): string | null {
  if (process.platform === "darwin") return join(homedir(), ".Trash");
  if (process.platform === "linux") return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "Trash", "files");
  return null;
}

export class NodeFileSystemAdapter implements FileSystemPort {
  readonly supportsConditionalMutations = true as const;
  readonly supportsConditionalRemove = process.platform !== "darwin";

  constructor(private readonly adapterOptions: NodeFileSystemAdapterOptions = {}) {}

  async createDirectory(
    request: FileSystemCreateDirectoryRequest,
  ): Promise<FileSystemCreateDirectoryResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    try {
      maybeThrowStorageFsFault({ operation: "mkdir", path });
      if (usesGuardedWriter(path)) {
        await assertPrivateStateWriteAllowed(path);
        await guardedFileRequest({ op: "mkdir", path, recursive: true });
      } else {
        await mkdir(path, { recursive: true });
      }
      return { path };
    } catch (error) {
      throw toFileSystemError(error, path);
    }
  }

  async stat(request: FileSystemStatRequest): Promise<FileSystemStatResult> {
    return statFromNode(request);
  }

  async readTextFile(request: FileSystemReadTextRequest): Promise<FileSystemReadTextResult> {
    return readTextFileFromNode(request);
  }

  async readBinaryFile(request: FileSystemReadBytesRequest): Promise<FileSystemReadBytesResult> {
    return readBinaryFileFromNode(request);
  }

  async readTextFileRange(
    request: FileSystemReadTextRangeRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemReadTextRangeResult> {
    return readTextFileRangeFromNode(request, options);
  }

  async writeTextFile(request: FileSystemWriteTextRequest): Promise<FileSystemWriteTextResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    const encoding = request.encoding ?? "utf8";
    const textContent = applyRequestedLineEndings(request.content, request.lineEndings);
    const content = encodeTextContent({ content: textContent, encoding, path });

    try {
      if (request.expectedRevision) {
        await this.assertExpectedRevision(path, request.expectedRevision);
      }
      // A read-only file in a Perforce workspace needs `p4 edit`, not a replaced file (row 1928).
      if (!request.exclusive) await assertPerforceFileEditable(path);

      if (usesGuardedWriter(path)) {
        // The kernel enforces it (specs/tool-approvals.md): the write runs under the guard profile;
        // the check before it gives the clear error.
        await assertPrivateStateWriteAllowed(path);
        if (request.createParents) maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(path) });
        if (request.atomic === false) maybeThrowStorageFsFault({ operation: "writeFile", path });
        await guardedWriteFile(path, content, {
          atomic: request.atomic ?? true,
          ...(request.exclusive ? { exclusive: true } : {}),
          ...(request.createParents ? { createParents: true } : {}),
        });
      } else {
        if (request.createParents) {
          maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(path) });
          await mkdir(dirname(path), { recursive: true });
        }
        if (request.atomic ?? true) {
          await atomicWrite(path, content, request.exclusive === true);
        } else {
          const checkedParent = await assertPrivateStateWriteAllowed(path);
          await assertNotHardLinked(path);
          await assertParentUnchanged(path, checkedParent);
          maybeThrowStorageFsFault({ operation: "writeFile", path });
          await writeFile(path, content, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW });
        }
      }

      const info = await stat(path);
      return {
        path,
        bytesWritten: content.byteLength,
        revision: {
          id: revisionId(info.mtimeMs, info.size),
          mtimeMs: info.mtimeMs,
          sizeBytes: info.size,
          hash: hashBuffer(content),
        },
      };
    } catch (error) {
      throw toFileSystemError(error, path);
    }
  }

  /** A binary file; `exclusive` refuses an existing file (and a link in its place) instead of replacing it. */
  async writeBinaryFile(request: FileSystemWriteBytesRequest): Promise<FileSystemWriteBytesResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    const content = request.content;
    try {
      if (!request.exclusive) await assertPerforceFileEditable(path);
      if (usesGuardedWriter(path)) {
        await assertPrivateStateWriteAllowed(path);
        maybeThrowStorageFsFault({ operation: "writeFile", path });
        await guardedWriteFile(path, content, {
          ...(request.exclusive ? { exclusive: true } : {}),
          ...(request.createParents ? { createParents: true } : {}),
        }).catch((error: unknown) => {
          if (request.exclusive && getNodeErrorCode(error) === "EEXIST") {
            throw createFileSystemError({ code: "already_exists", path, message: `A file already exists at ${path}.`, cause: error });
          }
          throw error;
        });
      } else if (request.createParents) {
        maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(path) });
        await mkdir(dirname(path), { recursive: true });
      }
      if (usesGuardedWriter(path)) {
        // Written above.
      } else if (request.exclusive) {
        await assertPrivateStateWriteAllowed(path);
        maybeThrowStorageFsFault({ operation: "writeFile", path });
        const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644).catch(
          (error: unknown) => {
            if (getNodeErrorCode(error) === "EEXIST") {
              throw createFileSystemError({ code: "already_exists", path, message: `A file already exists at ${path}.`, cause: error });
            }
            throw error;
          },
        );
        try {
          await handle.writeFile(content);
        } finally {
          await handle.close();
        }
      } else {
        await atomicWrite(path, Buffer.from(content.buffer, content.byteOffset, content.byteLength));
      }
      const info = await stat(path);
      return {
        path,
        bytesWritten: content.byteLength,
        revision: {
          id: revisionId(info.mtimeMs, info.size),
          mtimeMs: info.mtimeMs,
          sizeBytes: info.size,
          hash: hashBuffer(Buffer.from(content.buffer, content.byteOffset, content.byteLength)),
        },
      };
    } catch (error) {
      throw toFileSystemError(error, path);
    }
  }

  async removeFile(
    request: FileSystemRemoveFileRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemRemoveFileResult> {
    const path = resolveAbsoluteRequestPath(request.path);

    try {
      throwIfAborted(options?.signal);
      maybeThrowStorageFsFault({ operation: "rm", path });
      if (request.expectedRevision) {
        await this.removeFileAtRevision(path, request.expectedRevision, options?.signal);
      } else if (usesGuardedWriter(path)) {
        await assertPrivateStateWriteAllowed(path);
        await guardedFileRequest({ op: "remove", path });
      } else {
        await unlink(path);
      }
      return { path, removed: true };
    } catch (error) {
      const normalized = toFileSystemError(error, path);
      if (
        request.missingOk === true &&
        isFileSystemPortError(normalized) &&
        normalized.code === "not_found"
      ) {
        return { path, removed: false };
      }
      throw normalized;
    }
  }

  async trashFile(
    request: FileSystemTrashFileRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemTrashFileResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    try {
      throwIfAborted(options?.signal);
      const trashDirectory = this.adapterOptions.trashDirectory ?? defaultTrashDirectory();
      if (!trashDirectory) {
        throw createFileSystemError({ code: "unsupported", path, message: "This platform has no user trash folder, so the file was not removed." });
      }
      if (usesGuardedWriter(path)) await assertPrivateStateWriteAllowed(path);
      const info = await lstat(path);
      if (info.isDirectory()) throw createFileSystemError({ code: "is_directory", path, message: "Only files can be moved to the trash." });
      await mkdir(trashDirectory, { recursive: true });
      const name = basename(path);
      const trashPath = join(trashDirectory, `${name}.${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
      // rename stays on one volume; a cross-volume move fails closed instead of copying then deleting.
      await rename(path, trashPath);
      return { path, trashPath };
    } catch (error) {
      throw toFileSystemError(error, path);
    }
  }

  async listDirectory(
    request: FileSystemListDirectoryRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemListDirectoryResult> {
    return listDirectoryFromNode(request, options);
  }

  async searchFiles(
    request: FileSystemSearchFilesRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemSearchFilesResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    const pattern = request.pattern.trim();
    const startedAt = Date.now();

    if (pattern.length === 0) {
      throw createFileSystemError({
        code: "invalid_pattern",
        path,
        message: "Glob pattern must not be empty",
      });
    }

    try {
      throwIfAborted(options?.signal);
      const rootInfo = await stat(path);
      if (!rootInfo.isDirectory()) {
        throw createFileSystemError({
          code: "not_file",
          path,
          message: `Glob search path must be a directory: ${path}`,
        });
      }

      const matcher = createGlobMatcher(pattern);
      const matches: Array<{ path: string; mtimeMs: number }> = [];

      await walkFiles(path, options?.signal, async (filePath, info) => {
        const relativePath = toPosixRelative(path, filePath);
        if (matcher(relativePath, basename(filePath))) {
          matches.push({ path: filePath, mtimeMs: Number(info.mtimeMs) });
        }
      });

      matches.sort((left, right) => {
        const timeComparison = right.mtimeMs - left.mtimeMs;
        return timeComparison === 0 ? left.path.localeCompare(right.path) : timeComparison;
      });

      const offset = request.offset ?? 0;
      const maxResults = request.maxResults ?? DEFAULT_GLOB_MAX_RESULTS;
      const files = matches.slice(offset, offset + maxResults).map((match) => match.path);

      return {
        path,
        pattern,
        durationMs: Math.max(0, Date.now() - startedAt),
        files,
        numFiles: files.length,
        truncated: matches.length > offset + maxResults,
      };
    } catch (error) {
      throw toFileSystemError(error, path);
    }
  }

  async searchText(
    request: FileSystemSearchTextRequest,
    options?: { signal?: AbortSignal },
  ): Promise<FileSystemSearchTextResult> {
    const path = resolveAbsoluteRequestPath(request.path);
    const normalizedRequest = request.path === path ? request : { ...request, path };

    if (this.adapterOptions.textSearchEngine === "javascript") {
      return searchTextWithJavaScript(normalizedRequest, options?.signal);
    }

    try {
      return await searchTextWithRipgrep(normalizedRequest, options?.signal);
    } catch (error) {
      if (error instanceof RipgrepRuntimeFailure) {
        return searchTextWithJavaScript(normalizedRequest, options?.signal);
      }
      throw toFileSystemError(error, path);
    }
  }

  private async assertExpectedRevision(path: string, expected: FileSystemRevision): Promise<void> {
    const info = await stat(path);
    const buffer = expected.hash === undefined ? undefined : await readFile(path);
    const actual = revisionId(info.mtimeMs, info.size);
    if (
      actual !== expected.id ||
      (expected.sizeBytes !== undefined && info.size !== expected.sizeBytes) ||
      (expected.hash !== undefined && (!buffer || hashBuffer(buffer) !== expected.hash))
    ) {
      throw createFileSystemError({
        code: "stale_write",
        path,
        message: `File changed since it was read: ${path}`,
      });
    }
  }

  private async removeFileAtRevision(
    path: string,
    expected: FileSystemRevision,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!expected.hash || expected.sizeBytes === undefined) {
      throw createFileSystemError({
        code: "stale_write",
        path,
        message: `Cannot safely remove ${path} without a content hash and size revision.`,
      });
    }

    if (usesGuardedWriter(path)) {
      throw createFileSystemError({
        code: "stale_write",
        path,
        message: `Conditional removal is unavailable for guarded path ${path}; the file was preserved for manual recovery.`,
      });
    }

    const checkedParent = await assertPrivateStateWriteAllowed(path);
    const targetInfo = await lstat(path);
    if (targetInfo.isSymbolicLink()) {
      throw createFileSystemError({
        code: "stale_write",
        path,
        message: `Cannot safely conditionally remove a symbolic link: ${path}`,
      });
    }
    await assertParentUnchanged(path, checkedParent);
    const stagedPath = `${path}.orvlet-remove.${process.pid}.${randomBytes(6).toString("hex")}`;
    await rename(path, stagedPath);
    try {
      throwIfAborted(signal);
      await assertParentUnchanged(path, checkedParent);
      const stagedInfo = await lstat(stagedPath);
      if (stagedInfo.isSymbolicLink() || !stagedInfo.isFile()) {
        throw createFileSystemError({
          code: "stale_write",
          path,
          message: `File type changed before conditional removal: ${path}`,
        });
      }
      await this.assertExpectedRevision(stagedPath, expected);
      await this.beforeConditionalRemoveCommit(path);
      await this.assertExpectedRevision(stagedPath, expected);
      await assertParentUnchanged(path, checkedParent);
      await unlink(stagedPath);
    } catch (error) {
      await restoreStagedPath(stagedPath, path);
      throw error;
    }
  }

  /** Test seam for a concurrent writer at the last conditional-remove boundary. */
  protected async beforeConditionalRemoveCommit(_path: string): Promise<void> {}
}

export function createNodeFileSystemAdapter(
  options: NodeFileSystemAdapterOptions = {},
): NodeFileSystemAdapter {
  return new NodeFileSystemAdapter(options);
}

export { setRipgrepWorkerFactoryForTests, setRipgrepTimeoutMsForTests } from "./text-search-worker.js";
