// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Strict local-file validation for native Finder drag (specs/forge-files-worktree-dx.md).
// Pure Node (no Electron import) so desktop main and unit tests share one authoritative check.
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const REMOTE_OR_URI_PREFIX = /^(?:remote:|ssh:|https?:|file:|sftp:|ftp:)/iu;

export type LocalDragFileValidation =
  | { ok: true; realPath: string }
  | { ok: false; reason: string };

/**
 * Validates that `payload` names an existing local regular file with no traversal segments,
 * control characters, or remote/URI scheme prefix. Returns the resolved real path when valid.
 */
export async function validateLocalDragFilePath(payload: unknown): Promise<LocalDragFileValidation> {
  if (typeof payload !== "string") {
    return { ok: false, reason: "not a string path" };
  }
  if (/[\u0000-\u001f\u007f]/u.test(payload)) {
    return { ok: false, reason: "contains control characters" };
  }
  const trimmed = payload.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty path" };
  }
  if (REMOTE_OR_URI_PREFIX.test(trimmed)) {
    return { ok: false, reason: "remote or URI path is not allowed" };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, reason: "not an absolute path" };
  }
  if (trimmed.split(/[\\/]/u).includes("..")) {
    return { ok: false, reason: "path traversal is not allowed" };
  }
  const normalized = resolve(trimmed);
  try {
    await lstat(normalized);
    const info = await stat(normalized);
    if (!info.isFile()) {
      return { ok: false, reason: "not a regular file" };
    }
    const resolved = await realpath(normalized);
    return { ok: true, realPath: resolved };
  } catch {
    return { ok: false, reason: "the file does not exist" };
  }
}
