// Native file checks for the held guest inbox (row 3155). Every path handled here is either a
// Main-owned staging file (read only) or a new disposable copy under the inbox owner's own root.
// Nothing else is read or deleted.
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, rm, stat, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  COLLAB_INBOX_MAX_REQUEST_BYTES,
  collabInboxImageMediaType,
  normalizeCollabInboxMediaType,
  type CollabInboxImageMediaType,
  type CollabInboxStagedFile,
} from "@orvlet/shared/collab-inbox";

export type CollabInboxFileErrorCode = "invalid" | "too_large" | "image_type" | "file_changed";

export class CollabInboxFileError extends Error {
  constructor(
    readonly code: CollabInboxFileErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface InspectedInboxFile {
  mediaType: string;
  imageMediaType: CollabInboxImageMediaType | null;
}

async function imageHeader(path: string): Promise<Uint8Array> {
  const handle = await open(path, "r");
  try {
    const buffer = new Uint8Array(16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Validates the staging file's declared type, magic bytes and byte count before it is copied. */
export async function inspectStagedFile(file: CollabInboxStagedFile): Promise<InspectedInboxFile> {
  if (
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 0 ||
    file.bytes > COLLAB_INBOX_MAX_REQUEST_BYTES
  ) {
    throw new CollabInboxFileError("too_large", "A file is larger than the request limit.");
  }
  let info;
  try {
    info = await lstat(file.path);
  } catch {
    throw new CollabInboxFileError("invalid", "The uploaded file is no longer available.");
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new CollabInboxFileError("invalid", "The uploaded file is not a regular file.");
  }
  if (info.size !== file.bytes) {
    throw new CollabInboxFileError("file_changed", "The uploaded file changed while it was held.");
  }
  const mediaType = normalizeCollabInboxMediaType(file.mediaType);
  const actual = collabInboxImageMediaType(await imageHeader(file.path));
  if (mediaType.startsWith("image/")) {
    if (!actual || actual !== mediaType) {
      throw new CollabInboxFileError(
        "image_type",
        "Images must be PNG, JPEG, GIF or WebP, and the file must match its type.",
      );
    }
  } else if (actual) {
    throw new CollabInboxFileError("image_type", "Images must be PNG, JPEG, GIF or WebP.");
  }
  return { mediaType, imageMediaType: actual };
}

/** Copies one validated staging file to a new inbox-owned path (never overwrites). */
export async function copyOwnedFile(
  source: string,
  directory: string,
  id: string,
  inspected: InspectedInboxFile,
  expectedBytes: number,
): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, id);
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
    await chmod(target, 0o600);
    const copied = await stat(target);
    if (!copied.isFile() || copied.isSymbolicLink() || copied.size !== expectedBytes) {
      throw new CollabInboxFileError("file_changed", "The uploaded file changed while it was held.");
    }
    const actual = collabInboxImageMediaType(await imageHeader(target));
    if (actual !== inspected.imageMediaType) {
      throw new CollabInboxFileError("file_changed", "The uploaded file changed while it was held.");
    }
    return target;
  } catch (error) {
    await unlink(target).catch(() => undefined);
    throw error;
  }
}

/** Deletes one inbox-owned file, refusing anything outside `rootDir`. */
export async function removeOwnedFile(path: string, rootDir: string): Promise<void> {
  const root = resolve(rootDir);
  const target = resolve(path);
  if (target === root || !target.startsWith(`${root}${sep}`)) return;
  const info = await lstat(target).catch(() => null);
  if (!info || !info.isFile()) return;
  await unlink(target).catch(() => undefined);
}

/** Deletes one inbox-owned directory tree, refusing anything outside `rootDir`. */
export async function removeOwnedDirectory(path: string, rootDir: string): Promise<void> {
  const root = resolve(rootDir);
  const target = resolve(path);
  if (target === root || !target.startsWith(`${root}${sep}`)) return;
  await rm(target, { recursive: true, force: true }).catch(() => undefined);
}

/** Startup janitor for a previous process's old request directories; only below our own root. */
export async function removeStaleOwnedDirectories(rootDir: string, olderThanMs: number): Promise<void> {
  const root = resolve(rootDir);
  const held = resolve(root, "held");
  if (!held.startsWith(`${root}${sep}`)) return;
  const entries = await readdir(held, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = resolve(held, entry.name);
    if (!path.startsWith(`${held}${sep}`)) continue;
    const info = await lstat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > olderThanMs) await removeOwnedDirectory(path, root);
  }
}
