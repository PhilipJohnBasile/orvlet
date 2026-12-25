import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_RETRY_DELAY_MS = 50;
const DEFAULT_STALE_LOCK_AGE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const SEED_LOCK_TIMEOUT_ERROR_CODE = "ORVLET_PLUGIN_SEED_LOCK_TIMEOUT";

interface OfficialPluginSeedLockOptions {
  retryDelayMs?: number;
  staleLockAgeMs?: number;
  timeoutMs?: number;
}

export function withOfficialPluginSeedLock<T>(
  targetRoot: string,
  action: () => T,
  options: OfficialPluginSeedLockOptions = {},
): T {
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const staleLockAgeMs = options.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const lockRoot = `${targetRoot}.seed-lock`;
  const startedAt = Date.now();

  mkdirSync(dirname(lockRoot), { recursive: true });
  while (true) {
    try {
      mkdirSync(lockRoot);
      break;
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      tryTakeOverStaleLock(lockRoot, staleLockAgeMs);
      if (Date.now() - startedAt >= timeoutMs) {
        throw Object.assign(
          new Error(`[official-plugin-seed-lock] timed out waiting for ${lockRoot}`),
          { code: SEED_LOCK_TIMEOUT_ERROR_CODE },
        );
      }
      sleepSync(retryDelayMs);
    }
  }

  try {
    writeFileSync(
      join(lockRoot, "owner.json"),
      JSON.stringify({ createdAt: new Date().toISOString(), pid: process.pid }),
    );
    return action();
  } finally {
    removeLockDirectory(lockRoot);
  }
}

/** Stabil error code determination (project specification: not due to error text distribution), for the caller to put the waiting lock overtime under low-level processing. */
export function isOfficialPluginSeedLockTimeoutError(
  error: unknown,
): error is NodeJS.ErrnoException {
  return errorCode(error) === SEED_LOCK_TIMEOUT_ERROR_CODE;
}

function tryTakeOverStaleLock(lockRoot: string, staleLockAgeMs: number): void {
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(lockRoot).mtimeMs;
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }

  const ownerPid = readLockOwnerPid(lockRoot);
  const owner = ownerPid === undefined ? "unknown" : probeProcess(ownerPid);
  // A confirmed live owner is always respected. An owner that cannot be probed (no readable pid, or EPERM
  // because the pid now belongs to another user, such as pid 1 or a recycled pid) is treated as stale once
  // the lock is old enough; otherwise such a lock would hold forever and every start would wait for the
  // full seed budget and fall back.
  if (owner === "alive") return;
  if (owner === "unknown" && ageMs < staleLockAgeMs) return;

  const staleRoot = `${lockRoot}.stale-${process.pid}-${Date.now()}`;
  try {
    // Directly removed stale lock existing TOCTOU, It may be misleading the new lock that has just been created by another process.
    // The first atomic name changes to obtain the ownership of the old lock, only cleanse the successfully changed directory.
    renameSync(lockRoot, staleRoot);
  } catch (error) {
    if (isTransientLockRace(error)) return;
    throw error;
  }
  removeLockDirectory(staleRoot);
}

function readLockOwnerPid(lockRoot: string): number | undefined {
  try {
    const owner = JSON.parse(readFileSync(join(lockRoot, "owner.json"), "utf8")) as {
      pid?: unknown;
    };
    return typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0
      ? owner.pid
      : undefined;
  } catch (error) {
    if (isNotFoundError(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

type ProcessLiveness = "alive" | "dead" | "unknown";

function probeProcess(pid: number): ProcessLiveness {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    // EPERM means some process holds this pid but this user may not signal it. It is not necessarily the
    // lock owner (pids are recycled), so liveness is unknown rather than alive.
    return errorCode(error) === "EPERM" ? "unknown" : "dead";
  }
}

function removeLockDirectory(path: string): void {
  rmSync(path, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: DEFAULT_RETRY_DELAY_MS,
  });
}

function isAlreadyExistsError(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}

function isNotFoundError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isTransientLockRace(error: unknown): boolean {
  return ["EACCES", "EBUSY", "EEXIST", "ENOENT", "ENOTEMPTY", "EPERM"].includes(errorCode(error));
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null
    ? String((error as NodeJS.ErrnoException).code ?? "")
    : "";
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // bootstrap of filesystem seed It is in itself synchronized to launch the border; here shortly blocked the current Agent
  // The process, in exchange for the cross-process version of the cache, only one writer.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
