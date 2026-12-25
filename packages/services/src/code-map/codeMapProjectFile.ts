// Pieces shared by the code map answers and task context packets (specs/code-map.md): the request
// error, the cached index shape and the bounded re-read of one indexed project file.
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { hardLinkMayExposeSecret, isSecretFilePath } from "@orvlet/shared";
import type { Bm25Document } from "../knowledge/knowledgeRanking.js";
import type { StoredCodeMapIndex } from "./codeMapModel.js";

const SLICE_FILE_MAX_BYTES = 1024 * 1024;

/** A request the user or model can fix; its message is shown as is. */
export class CodeMapRequestError extends Error {}

/** A loaded index with derived data computed on first use. */
export interface CachedIndex {
  mtimeMs: number;
  index: StoredCodeMapIndex;
  documents?: Bm25Document[];
  uniformRank?: Map<string, number>;
  /** Stable per project: the native cosine helper keeps one resident corpus for it across index reloads (row 2836). */
  cosineOwner?: object;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads one indexed project file again for an answer: never a file that may contain secrets or one that
 * now points outside the project (specs/code-map.md, "Scope-aware slice").
 */
export async function readProjectFile(root: string, relativePath: string): Promise<string> {
  const absolute = join(root, relativePath);
  const real = await realpath(absolute).catch(() => undefined);
  const realRoot = await realpath(root).catch(() => root);
  // The file may have been replaced by a link since indexing; a slice never reads outside the project.
  if (real !== undefined && (relative(realRoot, real).startsWith("..") || isAbsolute(relative(realRoot, real)))) {
    throw new CodeMapRequestError(`${relativePath} now points outside the project and is not read.`);
  }
  const info = await stat(real ?? absolute).catch(() => undefined);
  if (
    isSecretFilePath(absolute) ||
    (real !== undefined && isSecretFilePath(real)) ||
    (info !== undefined && hardLinkMayExposeSecret(real ?? absolute, { isFile: info.isFile(), linkCount: info.nlink }))
  ) {
    throw new CodeMapRequestError("This file may contain secrets and is not read by the code map.");
  }
  if (!info?.isFile()) throw new CodeMapRequestError(`${relativePath} no longer exists.`);
  const handle = await open(absolute, "r");
  try {
    const buffer = Buffer.alloc(Math.min(info.size, SLICE_FILE_MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

