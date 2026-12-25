import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { PrivateStateWriteRefusedError, assertNotHardLinked, assertParentUnchanged, assertPrivateStateWriteAllowed } from "@orvlet/shared/command-sandbox-spawn";
import { createFileSystemError } from "@orvlet/contracts";
import { SymlinkWriteRefusedError, getNodeErrorCode } from "./fs-errors.js";

export async function readFirstBytes(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function readAtMostBytes(
  path: string,
  maxBytes: number,
  initialSizeBytes: number,
): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    // Stable documentation stat The size is one-time read; only the documents are in stat After growth, the blocks continue to follow to the hard top.
    const firstBuffer = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(1, initialSizeBytes + 1)));
    const chunks: Buffer[] = [];
    let bytesReadTotal = 0;
    while (bytesReadTotal < maxBytes) {
      const chunk =
        bytesReadTotal === 0
          ? firstBuffer
          : Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - bytesReadTotal));
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, bytesReadTotal);
      // FileHandle.read The short reading is not the same EOF; Only clearly returned 0 The bits can stop.
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      bytesReadTotal += bytesRead;
    }
    if (chunks.length === 0) return Buffer.alloc(0);
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bytesReadTotal);
  } finally {
    await handle.close();
  }
}

export async function restoreStagedPath(stagedPath: string, originalPath: string): Promise<void> {
  try {
    await link(stagedPath, originalPath);
    await unlink(stagedPath);
  } catch (error) {
    if (getNodeErrorCode(error) === "EEXIST") {
      throw createFileSystemError({
        code: "stale_write",
        path: originalPath,
        message: `A concurrent file was preserved at ${originalPath}; the moved file remains recoverable at ${stagedPath}.`,
        cause: error,
      });
    }
    throw error;
  }
}

export async function atomicWrite(path: string, content: Buffer, exclusive = false): Promise<void> {
  let existingMode: number | undefined;
  // Checked again here, right before the write (specs/tool-approvals.md): the approval came earlier.
  const checkedParent = await assertPrivateStateWriteAllowed(path);

  try {
    const targetInfo = await lstat(path);
    if (targetInfo.isSymbolicLink()) {
      throw new SymlinkWriteRefusedError(
        `Refusing to write through symlink: ${path}. Resolve the symlink and pass the real target path explicitly.`,
      );
    }
    existingMode = targetInfo.mode;
  } catch (error) {
    if (getNodeErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  const tempPath = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;

  try {
    const handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    );
    try {
      await handle.writeFile(content);
      if (existingMode !== undefined) {
        // Atomic writing will be used by temporary documents inode Overwrite target file; the original file must be copied before the script is erased.
        await handle.chmod(existingMode);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    // The folder must still be the one that was checked (a folder swapped for a link loses).
    await assertParentUnchanged(path, checkedParent);
    if (exclusive) {
      await link(tempPath, path);
      await unlink(tempPath).catch(() => undefined);
      return;
    }
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    if (exclusive || error instanceof PrivateStateWriteRefusedError) throw error;
    // The in-place fallback never rewrites a hard-linked file and re-checks the folder first.
    await assertNotHardLinked(path);
    await assertParentUnchanged(path, checkedParent);
    const fallbackHandle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    ).catch((error: unknown) => {
      if (getNodeErrorCode(error) === "ELOOP") {
        throw new SymlinkWriteRefusedError(`Refusing to write through symlink: ${path} (O_NOFOLLOW)`);
      }
      throw error;
    });

    try {
      await fallbackHandle.writeFile(content);
      await fallbackHandle.sync();
    } finally {
      await fallbackHandle.close();
    }
  }
}
