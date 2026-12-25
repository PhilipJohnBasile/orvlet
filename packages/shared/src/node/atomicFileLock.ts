import { ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE } from "../errors.js";
import { mkdir, readFile, readdir, rmdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createLockInstanceObserver, type ObserveLockInstance } from "./lockInstanceObserver.js";

const MAX_LOCK_METADATA_CLOCK_SKEW_MS = 5 * 60_000;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isFileExistsError(error: unknown): boolean {
  return getErrorCode(error) === "EEXIST";
}

interface FileLockMetadata {
  createdAt: number | null;
  pid: number | null;
}

function parseLockTimestamp(value: unknown, observedAt: number): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= observedAt + MAX_LOCK_METADATA_CLOCK_SKEW_MS
    ? value
    : null;
}

function parseLockMetadata(raw: string, observedAt: number): FileLockMetadata {
  try {
    const parsed = JSON.parse(raw) as { createdAt?: unknown; pid?: unknown };
    return {
      // An unlimited, negative, or far-future createdAt yields an ownerless lock that is not permanently stale.
      // Metadata illegally passed to the caller returns the same mtime as the tested document.
      createdAt: parseLockTimestamp(parsed.createdAt, observedAt),
      // A 0, negative, small, or non-finite PID passed to process.kill may be misinterpreted as a live process.
      // A damaged lock cannot be reclaimed; only the operating system can provide a positive safe-integer owner token.
      pid:
        typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : null,
    };
  } catch {
    return { createdAt: null, pid: null };
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) !== "ESRCH";
  }
}

interface LockRemovalAttempt {
  removed: boolean;
  error?: unknown;
}

async function isOwnerFileReclaimable(
  ownerFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
  maxHoldMs?: number,
): Promise<boolean> {
  const observedAt = Date.now();
  const raw = await readFile(ownerFile, "utf-8");
  const metadata = parseLockMetadata(raw, observedAt);
  let createdAt = metadata.createdAt;
  if (createdAt === null) {
    const ownerStat = await stat(ownerFile);
    createdAt =
      parseLockTimestamp(ownerStat.mtimeMs, observedAt) ??
      observeLockInstance(ownerFile, ownerStat, observedAt);
  }
  const ownerExited = metadata.pid !== null && !isProcessAlive(metadata.pid);
  const ownerlessLockIsStale = metadata.pid === null && observedAt - createdAt >= ownerlessGraceMs;
  // A caller whose critical section is short can bound how long any owner may hold the lock, so a
  // crashed holder whose process id was reused by a live process cannot wedge it.
  const heldTooLong = maxHoldMs !== undefined && observedAt - createdAt >= maxHoldMs;
  return ownerExited || ownerlessLockIsStale || heldTooLong;
}

async function removeAbandonedLock(
  lockFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
  maxHoldMs?: number,
): Promise<LockRemovalAttempt> {
  try {
    const lockStat = await stat(lockFile);
    if (lockStat.isDirectory()) {
      const entries = await readdir(lockFile);
      const owners = entries.filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (owners.length === 1) {
        const ownerFile = join(lockFile, owners[0]!);
        if (!(await isOwnerFileReclaimable(ownerFile, ownerlessGraceMs, observeLockInstance, maxHoldMs))) {
          return { removed: false };
        }

        // Deleting the file is the ownership check performed by the sole owner. After the old lock directory is replaced, the new owner of
        // The file name is different, so the current rm does not remove new locks; rmdir will also refuse to delete because the directory is not empty.
        await rm(ownerFile, { force: true });
        await rmdir(lockFile);
        return { removed: true };
      }

      const observedAt = Date.now();
      const directoryTimestamp =
        parseLockTimestamp(lockStat.mtimeMs, observedAt) ??
        observeLockInstance(lockFile, lockStat, observedAt);
      if (observedAt - directoryTimestamp < ownerlessGraceMs) {
        return { removed: false };
      }
      for (const owner of owners) {
        if (
          !(await isOwnerFileReclaimable(
            join(lockFile, owner),
            ownerlessGraceMs,
            observeLockInstance,
            maxHoldMs,
          ))
        ) {
          return { removed: false };
        }
      }

      // After mkdir succeeds, an owner crash before the file is created leaves the directory empty; the directory may also be damaged
      // Contains several owners. Only cleaning stale entries observed later will allow rmdir; adding another owner will otherwise fail.
      await Promise.all(entries.map((entry) => rm(join(lockFile, entry), { force: true })));
      await rmdir(lockFile);
      return { removed: true };
    }

    const raw = await readFile(lockFile, "utf-8");
    if (!(await isOwnerFileReclaimable(lockFile, ownerlessGraceMs, observeLockInstance, maxHoldMs))) {
      return { removed: false };
    }

    // Compatible with upgrading existing single-file locks; the new implementation creates locks in the non-push directory, so removing the old path cannot remove the new owner.
    if ((await readFile(lockFile, "utf-8")) !== raw) {
      return { removed: false };
    }
    await rm(lockFile, { force: true });
    return { removed: true };
  } catch (error) {
    if (getErrorCode(error) === "ENOENT" || getErrorCode(error) === "ENOTEMPTY") {
      return { removed: false };
    }
    return { removed: false, error };
  }
}

function createFileLockTimeoutError(
  filePath: string,
  lockFile: string,
  waitedMs: number,
  cause?: unknown,
): NodeJS.ErrnoException {
  const error = new Error(
    `Timed out after ${waitedMs}ms waiting for the Orvlet file lock: ${lockFile}`,
  ) as NodeJS.ErrnoException & { cause?: unknown };
  error.code = ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE;
  error.path = filePath;
  error.syscall = "mkdir";
  error.cause = cause;
  return error;
}

export async function acquireFileLock(
  filePath: string,
  retryDelaysMs: readonly number[],
  ownerlessGraceMs: number,
  maxWaitMs: number,
  options: {
    /** An owner record older than this is reclaimable even if its process id is alive (pid reuse). */
    maxHoldMs?: number;
  } = {},
): Promise<() => Promise<void>> {
  const lockFile = `${filePath}.lock`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerFile = join(lockFile, `owner-${token}.json`);
  const payload = `${JSON.stringify({
    pid: process.pid,
    createdAt: Date.now(),
    token,
  })}\n`;
  const startedAt = Date.now();
  const effectiveOwnerlessGraceMs = Math.min(
    Math.max(ownerlessGraceMs, 0),
    Math.max(Math.floor(maxWaitMs / 2), 0),
  );
  const observeLockInstance = createLockInstanceObserver();
  let lastRemovalError: unknown;

  for (let attempt = 0; ; attempt += 1) {
    let createdLock = false;
    try {
      await mkdir(lockFile, { mode: 0o700 });
      createdLock = true;
      const createdLockStat = await stat(lockFile);
      await writeFile(ownerFile, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      const currentLockStat = await stat(lockFile);
      const currentOwners = (await readdir(lockFile)).filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (
        currentLockStat.dev !== createdLockStat.dev ||
        currentLockStat.ino !== createdLockStat.ino ||
        currentOwners.length !== 1 ||
        currentOwners[0] !== `owner-${token}.json`
      ) {
        throw Object.assign(new Error("Orvlet file lock ownership changed during acquire"), {
          code: "EEXIST",
        });
      }
      return async () => {
        // Only remove the book writer The only owner The file; the lock will not be touched later when it has been taken writer of token.
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {
          // best-effort cleanup
        });
      };
    } catch (error) {
      if (createdLock) {
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {});
      }
      const lostCreatedLock = createdLock && getErrorCode(error) === "ENOENT";
      if (!isFileExistsError(error) && !lostCreatedLock) {
        throw error;
      }

      // The waiter's own elapsed waiting time does not prove the current lock stale, Otherwise the old lock may be deleted after release
      // later writer New locks. here only recycled owner Disappeared or no PID More than short grace The Lock,
      // The rest of the competition is waiting maxWaitMs, And retain clear authorization errors or overtime lock.
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= maxWaitMs) {
        // The old order will come maxWaitMs Then do it once stale and recycling.
        // damages ownerless The lock may be just passed through this check grace, Causes overtime waiter Over the
        // Wait for the limit to be deleted later writer The lock. reach the upper limit directly after overtime, avoid the inter-instance errors.
        const removalErrorCode = getErrorCode(lastRemovalError);
        if (removalErrorCode === "EACCES" || removalErrorCode === "EPERM") {
          throw lastRemovalError;
        }
        throw createFileLockTimeoutError(filePath, lockFile, elapsedMs, error);
      }
      const removalAttempt = await removeAbandonedLock(
        lockFile,
        effectiveOwnerlessGraceMs,
        observeLockInstance,
        options.maxHoldMs,
      );
      if (removalAttempt.removed) {
        continue;
      }
      if (removalAttempt.error) {
        lastRemovalError = removalAttempt.error;
      }

      const remainingMs = Math.max(maxWaitMs - elapsedMs, 0);
      if (retryDelaysMs.length === 0 || remainingMs === 0) {
        const removalErrorCode = getErrorCode(lastRemovalError);
        if (removalErrorCode === "EACCES" || removalErrorCode === "EPERM") {
          throw lastRemovalError;
        }
        throw createFileLockTimeoutError(filePath, lockFile, elapsedMs, lastRemovalError ?? error);
      }

      const retryDelayMs =
        retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? remainingMs;
      await sleep(Math.min(retryDelayMs, remainingMs));
    }
  }
}
