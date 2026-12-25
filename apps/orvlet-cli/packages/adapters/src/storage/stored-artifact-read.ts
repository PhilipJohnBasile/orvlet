import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Reads through the existing artifact owner without following a session or file symlink. */
export async function readStoredArtifactBytes(
  root: string,
  sessionDirectory: string,
  fileName: string,
  maxBytes?: number,
): Promise<Buffer> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new Error("Invalid artifact read limit.");
  return withStoredArtifactFile(root, sessionDirectory, fileName, async (file, opened) => {
    if (maxBytes === undefined) return await file.readFile();
    if (opened.size > maxBytes) throw new Error("Artifact exceeds its read limit.");
    const chunks: Buffer[] = [];
    let count = 0;
    while (count <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - count));
      const read = await file.read(chunk, 0, chunk.length, count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
      if (count > maxBytes) throw new Error("Artifact exceeds its read limit.");
      chunks.push(chunk.subarray(0, read.bytesRead));
    }
    return Buffer.concat(chunks, count);
  });
}

/** Executes an owner read against a verified, non-symlink descriptor. */
export async function withStoredArtifactFile<T>(root: string, sessionDirectory: string, fileName: string,
  read: (file: import("node:fs/promises").FileHandle, info: import("node:fs").Stats) => Promise<T>): Promise<T> {
  if (basename(fileName) !== fileName || dirname(resolve(sessionDirectory)) !== resolve(root)) {
    throw new Error("Artifact path is outside its store.");
  }
  const realRoot = await realpath(root);
  const directory = join(realRoot, basename(sessionDirectory));
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) {
    throw new Error("Artifact directory is not a regular store directory.");
  }
  const path = join(directory, fileName);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    const current = await lstat(path);
    if (!opened.isFile() || current.isSymbolicLink() ||
      current.dev !== opened.dev || current.ino !== opened.ino ||
      await realpath(directory) !== directory) {
      throw new Error("Artifact file changed or is not a regular store file.");
    }
    const result = await read(file, opened);
    const after = await file.stat();
    const leaf = await lstat(path);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      leaf.dev !== opened.dev || leaf.ino !== opened.ino || leaf.isSymbolicLink() || await realpath(directory) !== directory) {
      throw new Error("Artifact changed during read.");
    }
    return result;
  } finally { await file.close(); }
}
