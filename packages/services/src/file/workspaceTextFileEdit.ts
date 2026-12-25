/* eslint-disable max-lines -- The atomic text-file editor keeps read/write/undo/export/delete on one save queue; splitting it would duplicate the safety rules. */
// Editing files in the Files pane (specs/file-editor.md). The Host that owns the workspace reads and
// writes the file: containment is checked on real paths, the SHA-256 of the version the draft is
// based on is the save precondition, the write goes to a temporary file that is renamed over the
// original (keeping its permission bits), and saves of one real path are serialized. Every call
// opens, reads or writes and closes before it returns; nothing is held open.

import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES,
  type DeleteWorkspaceTextFileRequest,
  type DeleteWorkspaceTextFileResult,
  type ExportWorkspaceTextFileRequest,
  type ExportWorkspaceTextFileResult,
  type ReadWorkspaceTextFileResult,
  type UndoWorkspaceTextFileRequest,
  type UndoWorkspaceTextFileResult,
  type WorkspaceTextFileRequest,
  type WorkspaceTextFileVersion,
  type WriteWorkspaceTextFileRequest,
  type WriteWorkspaceTextFileResult,
} from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("workspace-text-file-edit");
const OUTSIDE_MESSAGE = "Only files inside the project can be edited.";
const BINARY_PROBE_BYTES = 8 * 1024;
/** Shared undo history bounds per file (specs/file-editor.md, "Shared undo history and export"). */
const UNDO_MAX_VERSIONS = 50;
const UNDO_MAX_BYTES = 20 * 1024 * 1024;

interface FileHistory {
  /** Replaced contents, oldest first; the next undo restores the last one. */
  past: Buffer[];
  /** Contents an undo replaced, oldest first; the next redo restores the last one. */
  future: Buffer[];
  bytes: number;
}

function trimHistory(history: FileHistory): void {
  while (
    history.past.length + history.future.length > UNDO_MAX_VERSIONS ||
    history.bytes > UNDO_MAX_BYTES
  ) {
    const dropped = history.past.length > 0 ? history.past.shift() : history.future.shift();
    if (!dropped) break;
    history.bytes -= dropped.length;
  }
}

class RefusedError extends Error {}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/** Real path of the file when it is strictly inside the real workspace root and not under `.git`. */
async function resolveContainedFile(request: WorkspaceTextFileRequest): Promise<string> {
  if (
    typeof request.workspaceRoot !== "string" ||
    typeof request.path !== "string" ||
    !isAbsolute(request.workspaceRoot) ||
    !isAbsolute(request.path)
  ) {
    throw new RefusedError(OUTSIDE_MESSAGE);
  }
  const realRoot = await realpath(request.workspaceRoot);
  const realFile = await realpath(request.path);
  const rel = relative(realRoot, realFile);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new RefusedError(OUTSIDE_MESSAGE);
  }
  if (rel.split(sep).includes(".git")) throw new RefusedError(OUTSIDE_MESSAGE);
  return realFile;
}

/** True when the bytes contain NUL early or are not valid UTF-8 (would not survive a round trip). */
function isNotEditableText(bytes: Buffer): boolean {
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return true;
  return !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
}

interface CurrentFile {
  bytes: Buffer;
  version: WorkspaceTextFileVersion;
}

async function readCurrent(realFile: string): Promise<CurrentFile | null> {
  try {
    const fileStat = await stat(realFile);
    if (!fileStat.isFile()) throw new RefusedError("Only regular files can be edited.");
    if (fileStat.size > WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES) {
      return {
        bytes: Buffer.alloc(0),
        version: { sha256: "", size: fileStat.size, mtimeMs: fileStat.mtimeMs },
      };
    }
    const bytes = await readFile(realFile);
    return { bytes, version: { sha256: hash(bytes), size: bytes.length, mtimeMs: fileStat.mtimeMs } };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * The real path an export may write: an existing contained file, or a new file in an existing
 * contained folder. The target name itself is not followed: the atomic rename replaces the name.
 */
async function resolveExportTarget(workspaceRoot: string, targetPath: string): Promise<string> {
  if (typeof workspaceRoot !== "string" || typeof targetPath !== "string" || !isAbsolute(workspaceRoot) || !isAbsolute(targetPath)) {
    throw new RefusedError(OUTSIDE_MESSAGE);
  }
  const realRoot = await realpath(workspaceRoot);
  const contained = (realPath: string, allowRoot: boolean): string => {
    const rel = relative(realRoot, realPath);
    if (rel === "" && allowRoot) return rel;
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new RefusedError(OUTSIDE_MESSAGE);
    }
    if (rel.split(sep).includes(".git")) throw new RefusedError(OUTSIDE_MESSAGE);
    return rel;
  };
  try {
    const realFile = await realpath(targetPath);
    contained(realFile, false);
    return realFile;
  } catch (error) {
    if (error instanceof RefusedError) throw error;
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const name = basename(targetPath);
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    throw new RefusedError(OUTSIDE_MESSAGE);
  }
  let realParent: string;
  try {
    realParent = await realpath(dirname(targetPath));
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new RefusedError("The export folder does not exist.");
    throw error;
  }
  contained(join(realParent, name), false);
  return join(realParent, name);
}

export interface WorkspaceTextFileEditor {
  read(request: WorkspaceTextFileRequest): Promise<ReadWorkspaceTextFileResult>;
  write(request: WriteWorkspaceTextFileRequest): Promise<WriteWorkspaceTextFileResult>;
  undo(request: UndoWorkspaceTextFileRequest): Promise<UndoWorkspaceTextFileResult>;
  redo(request: UndoWorkspaceTextFileRequest): Promise<UndoWorkspaceTextFileResult>;
  exportCopy(request: ExportWorkspaceTextFileRequest): Promise<ExportWorkspaceTextFileResult>;
  remove(request: DeleteWorkspaceTextFileRequest): Promise<DeleteWorkspaceTextFileResult>;
}

/**
 * The real path a create may write: the file when it exists, or a new name in a folder this call
 * creates. Every existing ancestor must resolve inside the real workspace root, and `.git` is
 * refused, so a missing path can never escape the project. Symlinked targets are refused.
 */
async function resolveCreateTarget(workspaceRoot: string, targetPath: string): Promise<string> {
  if (typeof workspaceRoot !== "string" || typeof targetPath !== "string" || !isAbsolute(workspaceRoot) || !isAbsolute(targetPath)) {
    throw new RefusedError(OUTSIDE_MESSAGE);
  }
  const name = basename(targetPath);
  if (!name || name === "." || name === ".." || name.includes("\0")) throw new RefusedError(OUTSIDE_MESSAGE);
  const realRoot = await realpath(workspaceRoot);
  const contained = (realPath: string, allowRoot: boolean): void => {
    const rel = relative(realRoot, realPath);
    if (rel === "" && allowRoot) return;
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new RefusedError(OUTSIDE_MESSAGE);
    if (rel.split(sep).includes(".git")) throw new RefusedError(OUTSIDE_MESSAGE);
  };
  try {
    const realFile = await realpath(targetPath);
    const link = await lstat(targetPath);
    if (link.isSymbolicLink()) throw new RefusedError(OUTSIDE_MESSAGE);
    contained(realFile, false);
    return realFile;
  } catch (error) {
    if (error instanceof RefusedError) throw error;
    if (errorCode(error) !== "ENOENT") throw error;
  }
  let parent = dirname(targetPath);
  const targetParent = parent;
  for (;;) {
    try {
      const realParent = await realpath(parent);
      contained(realParent, true);
      await mkdir(targetParent, { recursive: true });
      const createdParent = await realpath(targetParent);
      contained(createdParent, true);
      const created = join(createdParent, name);
      contained(created, false);
      return created;
    } catch (error) {
      if (error instanceof RefusedError) throw error;
      if (errorCode(error) !== "ENOENT") throw error;
      const next = dirname(parent);
      if (next === parent) throw new RefusedError(OUTSIDE_MESSAGE);
      parent = next;
    }
  }
}

export function createWorkspaceTextFileEditor(): WorkspaceTextFileEditor {
  const saveQueues = new Map<string, Promise<unknown>>();
  const histories = new Map<string, FileHistory>();

  const historyFor = (realFile: string): FileHistory => {
    let history = histories.get(realFile);
    if (!history) {
      history = { past: [], future: [], bytes: 0 };
      histories.set(realFile, history);
    }
    return history;
  };

  /** The one atomic write every operation uses: temporary file in the same folder, renamed over. */
  const writeBytesAtomic = async (realFile: string, bytes: Buffer, mode: number): Promise<WorkspaceTextFileVersion> => {
    const temporary = join(dirname(realFile), `.${basename(realFile)}.orvlet-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode });
      // writeFile applies the umask; restore the intended permission bits exactly.
      await chmod(temporary, mode);
      await rename(temporary, realFile);
    } catch (error) {
      await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
        logger.warn(undefined, "Removing the temporary file after a failed save failed", {
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
      throw error;
    }
    const saved = await stat(realFile);
    return { sha256: hash(bytes), size: bytes.length, mtimeMs: saved.mtimeMs };
  };

  const conflictCurrent = (current: CurrentFile): { version: WorkspaceTextFileVersion; content?: string } => {
    const readable = current.version.size <= WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES && !isNotEditableText(current.bytes);
    return { version: current.version, ...(readable ? { content: current.bytes.toString("utf8") } : {}) };
  };

  const serialize = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = saveQueues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    saveQueues.set(key, settled);
    void settled.then(() => {
      if (saveQueues.get(key) === settled) saveQueues.delete(key);
    });
    return next;
  };

  const read = async (request: WorkspaceTextFileRequest): Promise<ReadWorkspaceTextFileResult> => {
    let realFile: string;
    try {
      realFile = await resolveContainedFile(request);
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      if (errorCode(error) === "ENOENT") return { status: "missing", message: "The file does not exist." };
      throw error;
    }
    try {
      const current = await readCurrent(realFile);
      if (!current) return { status: "missing", message: "The file does not exist." };
      if (current.version.size > WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES) {
        return {
          status: "too-large",
          message: "The file is larger than 2 MB and cannot be edited here.",
          size: current.version.size,
          limit: WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES,
        };
      }
      if (isNotEditableText(current.bytes)) {
        return { status: "binary", message: "The file is not UTF-8 text and cannot be edited here." };
      }
      return {
        status: "ok",
        path: request.path,
        content: current.bytes.toString("utf8"),
        version: current.version,
      };
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      throw error;
    }
  };

  const write = async (request: WriteWorkspaceTextFileRequest): Promise<WriteWorkspaceTextFileResult> => {
    if (typeof request.content !== "string" || typeof request.expectedSha256 !== "string") {
      return { status: "refused", message: "The save request is not valid." };
    }
    const bytes = Buffer.from(request.content, "utf8");
    if (bytes.length > WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES) {
      return { status: "refused", message: "The file is larger than 2 MB and cannot be saved here." };
    }
    let realFile: string;
    try {
      realFile = await resolveContainedFile(request);
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      if (errorCode(error) === "ENOENT" && request.create === true) {
        try {
          realFile = await resolveCreateTarget(request.workspaceRoot, request.path);
        } catch (createError) {
          if (createError instanceof RefusedError) return { status: "refused", message: createError.message };
          throw createError;
        }
      } else if (errorCode(error) === "ENOENT") {
        return { status: "conflict", current: null };
      } else {
        throw error;
      }
    }
    return serialize(realFile, async (): Promise<WriteWorkspaceTextFileResult> => {
      let current: CurrentFile | null;
      try {
        current = await readCurrent(realFile);
      } catch (error) {
        if (error instanceof RefusedError) return { status: "refused", message: error.message };
        throw error;
      }
      if (!current) {
        if (request.create !== true) return { status: "conflict", current: null };
        const created = await writeBytesAtomic(realFile, bytes, 0o644);
        logger.info(undefined, "Created a text file", { path: realFile });
        return { status: "saved", version: created };
      }
      const matches = current.version.sha256 !== "" && current.version.sha256 === request.expectedSha256;
      if (!matches && request.overwrite !== true) {
        return { status: "conflict", current: conflictCurrent(current) };
      }
      const mode = (await stat(realFile)).mode & 0o7777;
      const version = await writeBytesAtomic(realFile, bytes, mode);
      // The shared history records what this save replaced, whoever saved (row 1621). An
      // unchanged save and a version that was never really read (too-large sentinel) record nothing.
      if (current.version.sha256 !== "" && current.version.sha256 !== version.sha256) {
        const history = historyFor(realFile);
        history.past.push(current.bytes);
        history.bytes += current.bytes.length;
        for (const future of history.future) history.bytes -= future.length;
        history.future = [];
        trimHistory(history);
      }
      logger.info(undefined, "Saved an edited file", { path: realFile, overwrite: request.overwrite === true && !matches });
      return { status: "saved", version };
    });
  };

  const step = async (
    direction: "undo" | "redo",
    request: UndoWorkspaceTextFileRequest,
  ): Promise<UndoWorkspaceTextFileResult> => {
    if (typeof request.expectedSha256 !== "string" || request.expectedSha256.length === 0) {
      return { status: "refused", message: "The undo request is not valid." };
    }
    let realFile: string;
    try {
      realFile = await resolveContainedFile(request);
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      if (errorCode(error) === "ENOENT") return { status: "conflict", current: null };
      throw error;
    }
    return serialize(realFile, async (): Promise<UndoWorkspaceTextFileResult> => {
      let current: CurrentFile | null;
      try {
        current = await readCurrent(realFile);
      } catch (error) {
        if (error instanceof RefusedError) return { status: "refused", message: error.message };
        throw error;
      }
      if (!current) return { status: "conflict", current: null };
      if (current.version.sha256 === "" || current.version.sha256 !== request.expectedSha256) {
        return { status: "conflict", current: conflictCurrent(current) };
      }
      const history = historyFor(realFile);
      const from = direction === "undo" ? history.past : history.future;
      const to = direction === "undo" ? history.future : history.past;
      const target = from.pop();
      if (!target) {
        return { status: "nothing", message: direction === "undo" ? "There is nothing to undo." : "There is nothing to redo." };
      }
      history.bytes -= target.length;
      to.push(current.bytes);
      history.bytes += current.bytes.length;
      trimHistory(history);
      const mode = (await stat(realFile)).mode & 0o7777;
      const version = await writeBytesAtomic(realFile, target, mode);
      logger.info(undefined, direction === "undo" ? "Undid a saved change" : "Redid a saved change", { path: realFile });
      return { status: "saved", version };
    });
  };

  const exportCopy = async (request: ExportWorkspaceTextFileRequest): Promise<ExportWorkspaceTextFileResult> => {
    if (
      typeof request.expectedSha256 !== "string" ||
      request.expectedSha256.length === 0 ||
      (request.expectedTargetSha256 !== null && typeof request.expectedTargetSha256 !== "string")
    ) {
      return { status: "refused", message: "The export request is not valid." };
    }
    let sourceFile: string;
    let targetFile: string;
    try {
      sourceFile = await resolveContainedFile(request);
      targetFile = await resolveExportTarget(request.workspaceRoot, request.targetPath);
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      if (errorCode(error) === "ENOENT") return { status: "refused", message: "The file does not exist." };
      throw error;
    }
    if (sourceFile === targetFile) {
      return { status: "refused", message: "The export target is the document itself." };
    }
    return serialize(targetFile, async (): Promise<ExportWorkspaceTextFileResult> => {
      let source: CurrentFile | null;
      let target: CurrentFile | null;
      try {
        source = await readCurrent(sourceFile);
        target = await readCurrent(targetFile);
      } catch (error) {
        if (error instanceof RefusedError) return { status: "refused", message: error.message };
        throw error;
      }
      if (!source || source.version.sha256 === "" || source.version.sha256 !== request.expectedSha256) {
        return { status: "conflict", conflictOn: "source", message: "The document changed since it was read." };
      }
      if (isNotEditableText(source.bytes)) {
        return { status: "refused", message: "The file is not UTF-8 text and cannot be exported here." };
      }
      const targetMatches =
        request.expectedTargetSha256 === null
          ? target === null
          : target !== null && target.version.sha256 !== "" && target.version.sha256 === request.expectedTargetSha256;
      if (!targetMatches) {
        return { status: "conflict", conflictOn: "target", message: "The export target changed on disk." };
      }
      const mode = target ? (await stat(targetFile)).mode & 0o7777 : 0o644;
      const version = await writeBytesAtomic(targetFile, source.bytes, mode);
      logger.info(undefined, "Exported a workspace text file", { path: sourceFile, target: targetFile });
      return { status: "exported", version };
    });
  };

  const remove = async (request: DeleteWorkspaceTextFileRequest): Promise<DeleteWorkspaceTextFileResult> => {
    if (typeof request.expectedSha256 !== "string" || request.expectedSha256.length === 0) {
      return { status: "refused", message: "The delete request is not valid." };
    }
    let realFile: string;
    try {
      const linkStat = await lstat(request.path);
      if (linkStat.isSymbolicLink()) return { status: "refused", message: "Symbolic links are not deleted here." };
      if (!linkStat.isFile()) return { status: "refused", message: "Only regular files can be deleted." };
      realFile = await resolveContainedFile(request);
    } catch (error) {
      if (error instanceof RefusedError) return { status: "refused", message: error.message };
      if (errorCode(error) === "ENOENT") return { status: "conflict", message: "The file is already gone." };
      throw error;
    }
    return serialize(realFile, async (): Promise<DeleteWorkspaceTextFileResult> => {
      let current: CurrentFile | null;
      try {
        current = await readCurrent(realFile);
      } catch (error) {
        if (error instanceof RefusedError) return { status: "refused", message: error.message };
        throw error;
      }
      if (!current) return { status: "conflict", message: "The file is already gone." };
      if (current.version.sha256 === "" || current.version.sha256 !== request.expectedSha256) {
        return { status: "conflict", message: "The file changed since it was read." };
      }
      await unlink(realFile);
      histories.delete(realFile);
      logger.info(undefined, "Deleted a workspace file", { path: realFile });
      return { status: "deleted" };
    });
  };

  return {
    remove,
    read,
    write,
    undo: (request) => step("undo", request),
    redo: (request) => step("redo", request),
    exportCopy,
  };
}
