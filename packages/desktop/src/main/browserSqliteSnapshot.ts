import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const nodeRequire = createRequire(import.meta.url);
// tsup/esbuild rewrites dynamic import("node:sqlite") as import("sqlite"), which fails in Electron.
// createRequire reliably resolves the built-in node:sqlite module.
export const { DatabaseSync, backup: defaultSqliteBackup } = nodeRequire(
  "node:sqlite",
) as typeof import("node:sqlite");

export type BrowserSqliteBackup = typeof defaultSqliteBackup;

export const COOKIE_IMPORT_CONCURRENCY = 32;
const DATABASE_SNAPSHOT_COPY_ATTEMPTS = 3;

export interface BrowserDataLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface CookieTargetSession {
  cookies: {
    set(details: Electron.CookiesSetDetails): Promise<void>;
    flushStore(): Promise<void>;
  };
}

export function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export function toSafeBrowserDataError(error: unknown): { name: string; code?: string } {
  if (!(error instanceof Error)) return { name: "UnknownError" };
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return { name: error.name || "Error", ...(code ? { code } : {}) };
}

export function isMacPrivacyAccessError(error: unknown, platform: NodeJS.Platform): boolean {
  if (platform !== "darwin" || !error || typeof error !== "object") return false;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "EPERM" || code === "EACCES";
}

export function isSqliteBusyOrLockedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  const errstr = "errstr" in error ? String((error as { errstr?: unknown }).errstr ?? "") : "";
  const message = error instanceof Error ? error.message : "";
  const combined = `${code} ${errstr} ${message}`.toLowerCase();
  return combined.includes("database is locked") || combined.includes("sqlite_busy") || combined.includes("sqlite_locked");
}

export async function writeCookieDetailsBatch(
  details: readonly Electron.CookiesSetDetails[],
  targetSession: CookieTargetSession,
): Promise<{ imported: number; failed: number }> {
  let imported = 0;
  let failed = 0;
  for (let offset = 0; offset < details.length; offset += COOKIE_IMPORT_CONCURRENCY) {
    const batch = details.slice(offset, offset + COOKIE_IMPORT_CONCURRENCY);
    const statuses = await Promise.allSettled(
      batch.map((cookie) => targetSession.cookies.set(cookie)),
    );
    for (const status of statuses) {
      if (status.status === "fulfilled") imported += 1;
      else failed += 1;
    }
  }
  await targetSession.cookies.flushStore();
  return { imported, failed };
}

export async function withSqliteDatabaseSnapshot<T>(options: {
  sourcePath: string;
  label: string;
  logger: BrowserDataLogger;
  databaseBackup?: BrowserSqliteBackup;
  run: (snapshotPath: string) => T | Promise<T>;
}): Promise<T> {
  const databaseBackup = options.databaseBackup ?? defaultSqliteBackup;
  const tempDir = await mkdtemp(join(tmpdir(), "orvlet-browser-import-"));
  const snapshotPath = join(tempDir, "database.sqlite");
  let sourceDatabase: import("node:sqlite").DatabaseSync | null = null;
  try {
    try {
      sourceDatabase = new DatabaseSync(options.sourcePath, { readOnly: true });
      await databaseBackup(sourceDatabase, snapshotPath);
      sourceDatabase.close();
      sourceDatabase = null;
    } catch (onlineBackupError) {
      sourceDatabase?.close();
      sourceDatabase = null;
      options.logger.warn(
        `[browser-data] ${options.label} online backup unavailable, falling back to WAL snapshot`,
        toSafeBrowserDataError(onlineBackupError),
      );

      let fallbackError: unknown = onlineBackupError;
      for (let attempt = 1; attempt <= DATABASE_SNAPSHOT_COPY_ATTEMPTS; attempt += 1) {
        const stagedPath = join(tempDir, `source-${attempt}.sqlite`);
        let stagedDatabase: import("node:sqlite").DatabaseSync | null = null;
        try {
          await rm(snapshotPath, { force: true });
          await copyFile(options.sourcePath, stagedPath);
          const sourceWalPath = `${options.sourcePath}-wal`;
          if (await pathExists(sourceWalPath)) {
            await copyFile(sourceWalPath, `${stagedPath}-wal`);
          }
          stagedDatabase = new DatabaseSync(stagedPath, { readOnly: true });
          await databaseBackup(stagedDatabase, snapshotPath);
          stagedDatabase.close();
          stagedDatabase = null;
          options.logger.info(`[browser-data] ${options.label} WAL snapshot succeeded`, { attempt });
          fallbackError = null;
          break;
        } catch (error) {
          fallbackError = error;
        } finally {
          stagedDatabase?.close();
          await rm(stagedPath, { force: true });
          await rm(`${stagedPath}-wal`, { force: true });
          await rm(`${stagedPath}-shm`, { force: true });
        }
      }
      if (fallbackError) {
        options.logger.warn(
          `[browser-data] ${options.label} WAL snapshot failed`,
          toSafeBrowserDataError(fallbackError),
        );
        throw fallbackError;
      }
    }
    return await options.run(snapshotPath);
  } finally {
    const danglingDatabase = sourceDatabase as import("node:sqlite").DatabaseSync | null;
    danglingDatabase?.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}
