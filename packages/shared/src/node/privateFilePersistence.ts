import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireFileLock } from "./atomicFileLock.js";

const DEFAULT_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const DEFAULT_LOCK_OWNERLESS_GRACE_MS = 100;
const DEFAULT_LOCK_MAX_WAIT_MS = 8_000;
const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;
const processFileLockTails = new Map<string, Promise<void>>();

export interface SharedFileLockOptions {
  lockRetryDelaysMs?: readonly number[];
  lockOwnerlessGraceMs?: number;
  lockMaxWaitMs?: number;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isRetryableRenameError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithRetry(
  tempFile: string,
  filePath: string,
  retryDelaysMs: readonly number[],
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempFile, filePath);
      return;
    } catch (error) {
      const delayMs = retryDelaysMs[attempt];
      if (delayMs === undefined || !isRetryableRenameError(error)) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}

export async function withFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  options: SharedFileLockOptions = {},
): Promise<T> {
  // A dozen of the same process caller At the same time, the query directory locks will form a shock group, the back-line request may be in
  // Shortly written, it is still striking 8 First time in the process FIFO, Each process allows the team to compete OS The Lock.
  const previousTail = processFileLockTails.get(filePath) ?? Promise.resolve();
  let releaseProcessQueue!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseProcessQueue = resolve;
  });
  processFileLockTails.set(filePath, currentTail);
  await previousTail;

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    await mkdir(dirname(filePath), { recursive: true });
    releaseLock = await acquireFileLock(
      filePath,
      options.lockRetryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS,
      options.lockOwnerlessGraceMs ?? DEFAULT_LOCK_OWNERLESS_GRACE_MS,
      options.lockMaxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS,
    );
    return await operation();
  } finally {
    try {
      await releaseLock?.();
    } finally {
      releaseProcessQueue();
      if (processFileLockTails.get(filePath) === currentTail) {
        processFileLockTails.delete(filePath);
      }
    }
  }
}

export async function atomicWritePrivateTextFile(
  filePath: string,
  content: string,
  renameRetryDelaysMs: readonly number[] = DEFAULT_RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  const writeOnce = () => writePrivateTextFileOnce(filePath, content, renameRetryDelaysMs);
  await writeOnce();
  await ensureSingleLink(filePath, writeOnce);
}

async function writePrivateTextFileOnce(filePath: string, content: string, renameRetryDelaysMs: readonly number[]): Promise<void> {
  const directory = dirname(filePath);
  const tempPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  await mkdir(directory, { recursive: true });
  try {
    // Exclusive creation: a name that already exists (a planted link) is never written through.
    await writeFile(tempPath, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    await renameWithRetry(tempPath, filePath, renameRetryDelaysMs);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * After an atomic write the file must have one link (specs/command-sandbox.md, "Hard links"): a
 * second link means another name was attached to the temporary file before the rename, so the file is
 * written again to a new inode and a warning is emitted. `rewrite` must write once without checking
 * again; after `maxRewrites` rewrites that still end with another link the write fails.
 */
export async function ensureSingleLink(filePath: string, rewrite: () => Promise<void>, maxRewrites = 2): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const info = await stat(filePath).catch(() => undefined);
    if (!info || info.nlink <= 1) return;
    if (attempt >= maxRewrites) {
      throw new Error(`${filePath} still had ${info.nlink} links after ${maxRewrites} rewrites; something keeps linking it, so the write was not completed.`);
    }
    process.emitWarning(`${filePath} had ${info.nlink} links after it was written; it was written again to a new file.`, {
      code: "ORVLET_EXTRA_HARD_LINK",
    });
    await rewrite();
  }
}

export async function backupCorruptFile(filePath: string): Promise<string> {
  const content = await readFile(filePath);
  const contentId = createHash("sha256").update(content).digest("hex").slice(0, 24);
  const backupPath = `${filePath}.corrupt-${contentId}.bak`;
  try {
    // The same damage will be confirmed Desktop, CLI and re-test cycle repeated reading. by content to determine the backup name and
    // Exclusion is created, allowing the path of failure to stabilize into a proof, while avoiding copyFile Heritage of historical relief authority.
    await writeFile(backupPath, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (getErrorCode(error) !== "EEXIST") throw error;
  }
  await chmod(backupPath, 0o600);
  return backupPath;
}
