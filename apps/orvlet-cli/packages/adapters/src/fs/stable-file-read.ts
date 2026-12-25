import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

interface ReadTransitions {
  /** Internal deterministic filesystem-transition seams; never accepted on the public request. */
  beforeOpen?: () => Promise<void>;
  beforeRead?: () => Promise<void>;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function unchanged(left: BigIntStats, right: BigIntStats): boolean {
  return sameIdentity(left, right) && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** The filesystem owner alone certifies a bounded descriptor read of this exact regular file. */
export async function readStableFileFromNode(path: string, maxBytes: number | undefined,
  transitions: ReadTransitions = {}): Promise<{ bytes: Buffer; info: Stats }> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes === undefined || maxBytes < 0) {
    throw new Error("A stable read requires a bounded byte limit.");
  }
  const hasNoFollow = typeof constants.O_NOFOLLOW === "number";
  if (!hasNoFollow && process.platform !== "win32") throw new Error("Stable file reads are unavailable.");
  const logicalParent = dirname(path);
  const parent = await realpath(logicalParent);
  const directory = await lstat(parent, { bigint: true });
  const leaf = await lstat(path, { bigint: true });
  if (!directory.isDirectory() || directory.isSymbolicLink() || !leaf.isFile() || leaf.isSymbolicLink()) {
    throw new Error("A stable read requires a regular file.");
  }
  const canonicalPath = join(parent, basename(path));
  await transitions.beforeOpen?.();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(canonicalPath, flags);
  try {
    const infoBig = await file.stat({ bigint: true });
    const info = await file.stat();
    const current = await lstat(canonicalPath, { bigint: true });
    if (!infoBig.isFile() || !unchanged(infoBig, leaf) || !unchanged(infoBig, current) || current.isSymbolicLink() ||
      !sameIdentity(directory, await lstat(parent, { bigint: true })) || await realpath(logicalParent) !== parent) {
      throw new Error("File identity changed before the stable read.");
    }
    if (info.size > maxBytes) throw new Error("File exceeds its stable read limit.");
    await transitions.beforeRead?.();
    const chunks: Buffer[] = [];
    let count = 0;
    while (count <= maxBytes) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - count));
      const read = await file.read(buffer, 0, buffer.length, count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
      if (count > maxBytes) throw new Error("File exceeds its stable read limit.");
      chunks.push(buffer.subarray(0, read.bytesRead));
    }
    const after = await file.stat({ bigint: true });
    const remaining = await lstat(canonicalPath, { bigint: true });
    const currentParent = await lstat(parent, { bigint: true });
    if (count !== info.size || !unchanged(infoBig, after) || !unchanged(infoBig, remaining) ||
      remaining.isSymbolicLink() || !unchanged(directory, currentParent) ||
      await realpath(logicalParent) !== parent) {
      throw new Error("File changed during the stable read.");
    }
    return { bytes: Buffer.concat(chunks, count), info };
  } finally {
    await file.close();
  }
}
