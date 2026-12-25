import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  READ_MAX_FILE_SIZE_BYTES,
  ReadInputSchema,
  isCoreError,
  isFileSystemPortError,
  type FileSystemPort,
  type FileSystemStatResult,
  type ReadTextOutput,
  type TraceContext,
} from "@orvlet/contracts";
import type { ReadFileStateEntry } from "../types.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { inferVideoMimeFromPath } from "../../runtime/helpers/attachment-video.js";
import { archiveKind } from "./read-archive.js";
import { isReadableAudioPath } from "./read-audio.js";
import { inferImageMimeFromPath } from "./read-image.js";
import { legacyOfficeReplacement, officeDocumentKind } from "./read-office.js";
import { isPdfPath } from "./read-pdf.js";
import { isSqliteCandidatePath } from "./read-sqlite.js";
import { createReadTextFileStateEntry } from "./read-state-support.js";
import { readTextFileForModel } from "./read-text.js";

/** Result of a fresh whole-file disk read performed during post-compact file restoration. */
export type PostCompactFileRead =
  | {
      type: "text";
      output: ReadTextOutput;
      readFileStateEntry: ReadFileStateEntry;
    }
  | { type: "too_large" }
  | { type: "skipped" };

/**
 * Re-reads a file fresh from disk during post-compact file restoration using whole-file Read
 * semantics without touching live ReadFileState. Enforces Read input preflight, non-text
 * exclusions, and an `O_NOFOLLOW | O_NONBLOCK` leaf check on local regular files so leaf symlinks,
 * FIFOs, devices, deleted files, and binary files are cleanly refused.
 */
export async function readFileForCompactRestore(input: {
  abortSignal?: AbortSignal;
  contextWindow?: number;
  filePath: string;
  fileSystemPort: FileSystemPort;
  requestedPath?: string;
  trace?: TraceContext;
  workingDirectory: string;
  workspaceRoot: string;
}): Promise<PostCompactFileRead> {
  if (!ReadInputSchema.safeParse({ file_path: input.filePath }).success) {
    return { type: "skipped" };
  }
  const filePath = resolveWorkspacePath({
    inputPath: input.filePath,
    operation: "read",
    workingDirectory: input.workingDirectory,
    workspaceRoot: input.workspaceRoot,
  });
  if (
    inferImageMimeFromPath(filePath) ||
    isReadableAudioPath(filePath) ||
    inferVideoMimeFromPath(filePath) ||
    isPdfPath(filePath) ||
    officeDocumentKind(filePath) ||
    legacyOfficeReplacement(filePath) ||
    archiveKind(filePath) ||
    isSqliteCandidatePath(filePath)
  ) {
    return { type: "skipped" };
  }

  const localCheck = await verifyLocalRegularLeafNoFollow(filePath);
  if (localCheck === "refused") return { type: "skipped" };
  if (localCheck === "too_large") return { type: "too_large" };

  const { abortSignal, fileSystemPort, trace } = input;
  try {
    const stat = await fileSystemPort.stat({ path: filePath, trace }, { signal: abortSignal });
    if (stat.kind !== "file") return { type: "skipped" };
    if (stat.sizeBytes > READ_MAX_FILE_SIZE_BYTES) return { type: "too_large" };

    let rangeReadRevision: FileSystemStatResult["revision"] | undefined;
    const output = await readTextFileForModel({
      abortSignal,
      contextWindow: input.contextWindow,
      filePath,
      fileSystemPort,
      onRead: (read) => {
        rangeReadRevision = read.revision;
      },
      trace,
    });
    return {
      type: "text",
      output,
      readFileStateEntry: createReadTextFileStateEntry({
        output,
        path: filePath,
        requestedPath: input.requestedPath,
        rangeReadRevision,
        stat,
      }),
    };
  } catch (error) {
    if (isFileSystemPortError(error)) {
      if (error.code === "too_large") return { type: "too_large" };
      if (
        error.code === "binary" ||
        error.code === "not_found" ||
        error.code === "is_directory" ||
        error.code === "not_file"
      ) {
        return { type: "skipped" };
      }
    }
    if (isCoreError(error) && error.context?.code === "read_output_too_many_tokens") {
      return { type: "too_large" };
    }
    throw error;
  }
}

/**
 * Verifies local regular-file leaf safety with `O_NOFOLLOW | O_NONBLOCK` when the path exists on
 * the local filesystem. Returns `"virtual_or_missing"` when `lstat` returns `ENOENT` so in-memory
 * `FileSystemPort` adapters still function while real deleted files fail at `fileSystemPort.stat`.
 */
async function verifyLocalRegularLeafNoFollow(
  filePath: string,
): Promise<"ok" | "refused" | "too_large" | "virtual_or_missing"> {
  let leaf;
  try {
    leaf = await lstat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "virtual_or_missing" : "refused";
  }
  if (leaf.isSymbolicLink() || !leaf.isFile()) return "refused";
  if (leaf.size > READ_MAX_FILE_SIZE_BYTES) return "too_large";
  if (typeof constants.O_NOFOLLOW !== "number") return "ok";

  let canonicalParent: string;
  try {
    canonicalParent = await realpath(dirname(filePath));
  } catch {
    return "refused";
  }
  const canonicalLeaf = join(canonicalParent, basename(filePath));
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(canonicalLeaf, flags);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) return "refused";
    if (fdStat.dev !== leaf.dev || fdStat.ino !== leaf.ino) return "refused";
    if (fdStat.size > READ_MAX_FILE_SIZE_BYTES) return "too_large";
    return "ok";
  } catch {
    return "refused";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
