// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// File-based Kitty graphics transmissions (specs/terminal-kitty-graphics.md, row 2445). A terminal program may name a
// file instead of sending the pixels (`t=f` file, `t=t` temporary file that the terminal deletes after reading). A
// hostile program could name any file, so both are confined to the temporary directory: a path outside it, a symbolic
// link that leads outside, a non-regular file, an oversized file or (for `t=t`) a file whose name lacks the protocol's
// marker is refused, and only a confined `t=t` file is ever deleted.
import { constants } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, sep } from "node:path";
import { sanitizeTerminalPtyReply } from "./terminalReplySecurity.js";

export const KITTY_FILE_MAX_BYTES = 96 * 1024 * 1024;
/** A temporary file is deleted only when its name contains this marker (the protocol's own rule). */
export const KITTY_TEMP_FILE_MARKER = "tty-graphics-protocol";

export interface KittyFileRequest {
  path: string;
  medium: "f" | "t";
  offset: number;
  /** Bytes to read; 0 means the rest of the file. */
  size: number;
}

export type KittyFileResult = { ok: true; base64: string } | { ok: false; error: string };

async function roots(allowed: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of allowed) {
    try {
      resolved.push(await realpath(root));
    } catch {
      // A root that does not exist allows nothing.
    }
  }
  return resolved;
}

export async function readKittyGraphicsFile(
  request: KittyFileRequest,
  options: { allowedRoots?: readonly string[]; maxBytes?: number } = {},
): Promise<KittyFileResult> {
  const maxBytes = options.maxBytes ?? KITTY_FILE_MAX_BYTES;
  const refuse = (error: string): KittyFileResult => ({ ok: false, error });
  if (!isAbsolute(request.path) || request.path.includes("\0") || sanitizeTerminalPtyReply(request.path, "drag-drop").strippedCharacters > 0) {
    return refuse("Only an absolute file path is allowed.");
  }
  if (!Number.isSafeInteger(request.offset) || request.offset < 0 || !Number.isSafeInteger(request.size) || request.size < 0) return refuse("The offset or size is not valid.");
  const allowed = await roots(options.allowedRoots ?? [tmpdir(), "/tmp"]);
  let real: string;
  try {
    real = await realpath(request.path);
  } catch {
    return refuse("The file does not exist.");
  }
  if (!allowed.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
    return refuse("Only files in the temporary directory can be used.");
  }
  if (request.medium === "t" && !basename(real).includes(KITTY_TEMP_FILE_MARKER)) {
    return refuse("A temporary graphics file must have tty-graphics-protocol in its name.");
  }
  let handle;
  let regular = false;
  try {
    // O_NOFOLLOW: the path was already resolved, so a link swapped in afterwards is refused rather than followed.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return refuse("Only a regular file can be used.");
    const linkInfo = await lstat(real);
    if (!linkInfo.isFile()) return refuse("Only a regular file can be used.");
    regular = true;
    if (info.size > maxBytes && request.size === 0) return refuse("The file is too large.");
    const length = request.size > 0 ? request.size : Math.max(0, info.size - request.offset);
    if (length > maxBytes) return refuse("The file is too large.");
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, request.offset);
    return { ok: true, base64: buffer.subarray(0, bytesRead).toString("base64") };
  } catch {
    return refuse("The file could not be read.");
  } finally {
    await handle?.close().catch(() => undefined);
    // Only a confined, marked temporary file is deleted, and only after a read was attempted.
    if (request.medium === "t" && regular) await unlink(real).catch(() => undefined);
  }
}
