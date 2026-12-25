import { randomBytes } from "node:crypto";
import { mkdir, writeFile, rename, rm, readdir, readFile, stat } from "node:fs/promises";
import { acquireFileLock, atomicWritePrivateTextFile, ensureSingleLink } from "@orvlet/shared/node";
import { dirname, basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isInjectedFsFaultError, maybeThrowInjectedFsFault } from "./fsFaultInjection.js";

const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600, 3200] as const;
const DEFAULT_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const DEFAULT_LOCK_OWNERLESS_GRACE_MS = 100;
const DEFAULT_LOCK_MAX_WAIT_MS = 8_000;
const DEFAULT_TEMP_FILE_STALE_MS = 60_000;

interface AtomicWriteTextOptions {
  renameRetryDelaysMs?: readonly number[];
  lockRetryDelaysMs?: readonly number[];
  lockOwnerlessGraceMs?: number;
  lockMaxWaitMs?: number;
  tempFileStaleMs?: number;
  useFileLock?: boolean;
  beforeRename?: () => void | Promise<void>;
  beforeRenameAttempt?: () => void | Promise<void>;
  runRename?: (renameFile: () => Promise<void>) => Promise<void>;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isRetryableAtomicRenameError(error: unknown): boolean {
  if (isInjectedFsFaultError(error)) {
    return false;
  }
  const code = getErrorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithRetry(
  tempFile: string,
  filePath: string,
  retryDelaysMs: readonly number[] = DEFAULT_RENAME_RETRY_DELAYS_MS,
  beforeAttempt?: () => void | Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    // Admission failures are not filesystem failures and must never enter the retry loop.
    if (beforeAttempt) await beforeAttempt();
    try {
      maybeThrowInjectedFsFault({ operation: "rename", path: filePath });
      await rename(tempFile, filePath);
      return;
    } catch (error) {
      const retryDelayMs = retryDelaysMs[attempt];
      if (retryDelayMs === undefined || !isRetryableAtomicRenameError(error)) {
        throw error;
      }

      await sleep(retryDelayMs);
    }
  }
}

async function cleanupStaleTempFilesForTarget(
  filePath: string,
  excludeTempFile: string,
  staleMs: number,
): Promise<void> {
  const dir = dirname(filePath);
  const targetBasename = basename(filePath);
  const tempPrefix = `${targetBasename}.`;
  const now = Date.now();

  try {
    const entries = await readdir(dir);
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.startsWith(tempPrefix) || !entry.endsWith(".tmp")) {
          return;
        }

        const tempPath = join(dir, entry);
        if (tempPath === excludeTempFile) {
          return;
        }

        try {
          const info = await stat(tempPath);
          if (now - info.mtimeMs < staleMs) {
            return;
          }
          await rm(tempPath, { force: true });
        } catch {
          // best-effort cleanup
        }
      }),
    );
  } catch {
    // best-effort cleanup
  }
}

/**
 * Use of temporary documents + rename Atoms are written.
 * rename Atoms in the same file system can be avoided read-modify-write The data when combined covers the risk.
 * The temporary file is written in the target file under the same directory, avoiding Windows crossed rename and failure.
 */
export async function atomicWriteText(
  filePath: string,
  content: string,
  options?: AtomicWriteTextOptions,
): Promise<void> {
  const writeOnce = () => writeTextOnce(filePath, content, options);
  await writeOnce();
  // A file that gained another link through its temporary name is written again to a new inode.
  await ensureSingleLink(filePath, writeOnce);
}

async function writeTextOnce(filePath: string, content: string, options?: AtomicWriteTextOptions): Promise<void> {
  const dir = dirname(filePath);
  const tempFile = join(
    dir,
    `${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  maybeThrowInjectedFsFault({ operation: "mkdir", path: dir });
  await mkdir(dir, { recursive: true });
  // Windows Over several windows/host process It may be kept the same task JSON,
  // within the process writeChains I can’t cover this writing, and at the end rename High frequency when replacing target files EPERM.
  // Use the same catalogue lock Documents to do Orvlet Continuing the process and retaining it rename Repeat to defeat/The short term of the index.
  const releaseLock =
    options?.useFileLock === false
      ? null
      : await acquireFileLock(
          filePath,
          options?.lockRetryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS,
          options?.lockOwnerlessGraceMs ?? DEFAULT_LOCK_OWNERLESS_GRACE_MS,
          options?.lockMaxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS,
        );
  try {
    // Old version or failure after collapse rename will remain config.json.*.tmp.
    // Clean only the same target file and the temporary file that exceeds the curve value, to avoid misleading another process that has just been created active temp.
    await cleanupStaleTempFilesForTarget(
      filePath,
      tempFile,
      options?.tempFileStaleMs ?? DEFAULT_TEMP_FILE_STALE_MS,
    );
    maybeThrowInjectedFsFault({ operation: "writeFile", path: tempFile });
    // Exclusive creation: a name that already exists (a planted link) is never written through.
    await writeFile(tempFile, content, { encoding: "utf-8", flag: "wx" });
    await options?.beforeRename?.();
    // Windows Defender, Indexing services or another window may take a short-term target JSON,
    // Causes the atom replacement rename to throw EPERM/EBUSY/EACCES. There is only a short-term re-examination of such temporary locks
    // Still throw the real authority issue out of the original way, avoiding silence losing the session instant photo.
    const renameFile = () => renameWithRetry(tempFile, filePath, options?.renameRetryDelaysMs, options?.beforeRenameAttempt);
    if (options?.runRename) {
      await options.runRename(renameFile);
    } else {
      await renameFile();
    }
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => {
      // best-effort cleanup
    });
    throw error;
  } finally {
    await releaseLock?.();
  }
}

export async function atomicWriteJson(
  filePath: string,
  data: Record<string, unknown>,
  options?: AtomicWriteTextOptions,
): Promise<void> {
  await atomicWriteText(filePath, JSON.stringify(data, null, 2), options);
}

/**
 * Thrown when an existing JSON config file cannot be read, contains invalid JSON, or does not have
 * a JSON object root. Callers must abort the update so unrelated config fields are never wiped.
 */
export class JsonObjectFileUnreadableError extends Error {
  readonly backupPath?: string;

  constructor(
    readonly filePath: string,
    message: string,
    options?: ErrorOptions & { backupPath?: string },
  ) {
    super(message, options);
    this.name = "JsonObjectFileUnreadableError";
    if (options?.backupPath) {
      this.backupPath = options.backupPath;
    }
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Preserves an exclusive (`flag: "wx"`, mode `0600`) `.corrupt.<timestamp>.bak` safety copy of
 * corrupt/non-object JSON without modifying the original file. Best-effort so it never masks
 * the primary `JsonObjectFileUnreadableError`.
 */
async function preserveCorruptJsonBackup(
  filePath: string,
  rawBytes: Buffer,
): Promise<string | undefined> {
  const timestamp = Date.now();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix =
      attempt === 0 ? `${timestamp}` : `${timestamp}-${randomBytes(4).toString("hex")}`;
    const backupPath = `${filePath}.corrupt.${suffix}.bak`;
    try {
      await writeFile(backupPath, rawBytes, { flag: "wx", mode: 0o600 });
      return backupPath;
    } catch (error) {
      if (getErrorCode(error) === "EEXIST") continue;
      return undefined;
    }
  }
  return undefined;
}

/**
 * Reads a JSON object file prior to an update: ENOENT yields an empty object; any other read
 * failure, JSON syntax error, or non-object root fails closed with JsonObjectFileUnreadableError
 * (saving a `.corrupt.<timestamp>.bak` safety copy for corrupt/non-object JSON without touching
 * the original file).
 */
export async function readJsonObjectFileForUpdate(
  filePath: string,
): Promise<Record<string, unknown>> {
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(filePath);
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") return {};
    throw new JsonObjectFileUnreadableError(filePath, `Failed to read config file ${filePath}`, {
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf-8")) as unknown;
  } catch (error) {
    const backupPath = await preserveCorruptJsonBackup(filePath, rawBytes);
    throw new JsonObjectFileUnreadableError(filePath, `Config file ${filePath} is not valid JSON`, {
      cause: error,
      ...(backupPath ? { backupPath } : {}),
    });
  }
  if (!isJsonObject(parsed)) {
    const backupPath = await preserveCorruptJsonBackup(filePath, rawBytes);
    throw new JsonObjectFileUnreadableError(
      filePath,
      `Config file ${filePath} must contain a JSON object`,
      backupPath ? { backupPath } : undefined,
    );
  }
  return parsed;
}

const jsonObjectUpdateQueues = new Map<string, Promise<void>>();

async function withJsonObjectUpdateQueue<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = resolve(filePath);
  const previous = jsonObjectUpdateQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  jsonObjectUpdateQueues.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (jsonObjectUpdateQueues.get(key) === tail) {
      jsonObjectUpdateQueues.delete(key);
    }
  }
}

/**
 * Serialized, fail-closed atomic read-modify-write for shared JSON object config files (e.g.
 * `~/.orvlet/cli/config.json`). Serializes concurrent writers per path, re-reads immediately
 * before updating only the caller's owned keys, preserves a `.corrupt.<timestamp>.bak` safety copy
 * and aborts on corrupt/unreadable input without touching disk, and replaces the target atomically
 * via `atomicWritePrivateTextFile` (`flag: "wx"`, mode `0600`, temp+rename, and `ensureSingleLink`).
 */
export async function updateJsonObjectFile(
  filePath: string,
  update: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  await withJsonObjectUpdateQueue(filePath, async () => {
    const next = update(await readJsonObjectFileForUpdate(filePath));
    if (!isJsonObject(next)) {
      throw new JsonObjectFileUnreadableError(
        filePath,
        `Updated config for ${filePath} must be a JSON object`,
      );
    }
    await atomicWritePrivateTextFile(filePath, `${JSON.stringify(next, null, 2)}\n`, []);
  });
}
