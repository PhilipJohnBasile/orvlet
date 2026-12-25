// Safety note: cookie decryption and whole-set writes must stay within the same transaction/audit boundary.
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { join } from "node:path";
import type { ChromeBrowserDataImportError } from "@orvlet/shared";
import {
  DatabaseSync,
  defaultSqliteBackup,
  pathExists,
  withSqliteDatabaseSnapshot,
  writeCookieDetailsBatch,
  type BrowserDataLogger,
  type BrowserSqliteBackup,
  type CookieTargetSession,
} from "./browserSqliteSnapshot.js";
import {
  hasNonEmptyChromePartitionKey,
  toCookieDetails,
  type ChromeCookieRow,
} from "./chromeCookieMapping.js";
import {
  ChromeCookieAccessDeniedError,
  readMacChromeSafeStorageSecret,
  type MacChromeSafeStorageSecretReader,
} from "./chromeCredentialManager.js";

type CookieDecryptor = (encrypted: Uint8Array, hostKey: string, schemaVersion: number) => string;
export type ChromeCookieDatabaseBackup = BrowserSqliteBackup;

interface CookieDecryptorResource {
  decrypt: CookieDecryptor;
  dispose(): void;
}

export interface ChromeCookieImportResult {
  databaseFound: boolean;
  issues: ChromeBrowserDataImportError[];
  rowCount: number;
  partitionedSkipped: number;
  stats: {
    imported: number;
    skipped: number;
    failed: number;
  };
  error?: ChromeBrowserDataImportError;
}

function stripChromeHostDigest(value: Buffer, schemaVersion: number): Buffer {
  // Chrome cookie schema 24+ prepends SHA-256(host_key) before encryption; only a fixed-length digest is stripped.
  return schemaVersion >= 24 && value.length >= 32 ? value.subarray(32) : value;
}

/** AES-128-CBC with one PBKDF2 key per version prefix ("v10", "v11"), as Chrome encrypts cookies. */
function createCbcDecryptor(secrets: Record<string, string>, iterations: number): CookieDecryptorResource {
  const keys = new Map(
    Object.entries(secrets).map(([prefix, secret]) => [prefix, pbkdf2Sync(secret, "saltysalt", iterations, 16, "sha1")]),
  );
  return {
    decrypt: (encrypted, _hostKey, schemaVersion) => {
      const buffer = Buffer.from(encrypted);
      const key = keys.get(buffer.subarray(0, 3).toString("ascii"));
      if (!key) {
        throw new Error("chrome_cookie_encryption_unsupported");
      }
      const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
      const decrypted = Buffer.concat([decipher.update(buffer.subarray(3)), decipher.final()]);
      try {
        return stripChromeHostDigest(decrypted, schemaVersion).toString("utf8");
      } finally {
        decrypted.fill(0);
      }
    },
    dispose: () => {
      for (const key of keys.values()) key.fill(0);
    },
  };
}

export interface ChromeCookieSecretReaders {
  platform?: NodeJS.Platform;
  macChromeSafeStorageSecretReader?: MacChromeSafeStorageSecretReader;
  profilePath?: string;
}

async function createCookieDecryptor(readers: ChromeCookieSecretReaders): Promise<CookieDecryptorResource> {
  const platform = readers.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("chrome_import_not_supported");
  }
  return createCbcDecryptor({ v10: await readMacChromeSafeStorageSecret(readers.macChromeSafeStorageSecretReader) }, 1003);
}

function buildNonEmptySqliteColumnExpr(columnName: string): string {
  return `CASE WHEN ${columnName} IS NULL THEN NULL WHEN TYPEOF(${columnName}) = 'blob' THEN CASE WHEN LENGTH(${columnName}) > 0 THEN ${columnName} ELSE NULL END WHEN LENGTH(TRIM(CAST(${columnName} AS TEXT))) > 0 THEN ${columnName} ELSE NULL END`;
}

export async function readChromeCookies(databasePath: string): Promise<{
  rows: ChromeCookieRow[];
  schemaVersion: number;
  totalRowCount: number;
  partitionedSkipped: number;
}> {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    let schemaVersion = 0;
    try {
      const versionRow = database.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      schemaVersion = Number(versionRow?.value ?? 0);
    } catch {
      schemaVersion = 0;
    }
    const columns = new Set(
      (database.prepare("PRAGMA table_info(cookies)").all() as Array<{ name?: string }>)
        .map((col) => col.name)
        .filter((name): name is string => typeof name === "string"),
    );
    const nonEmptyPartitionColumns: string[] = [];
    if (columns.has("partition_key")) {
      nonEmptyPartitionColumns.push(buildNonEmptySqliteColumnExpr("partition_key"));
    }
    if (columns.has("top_frame_site_key")) {
      nonEmptyPartitionColumns.push(buildNonEmptySqliteColumnExpr("top_frame_site_key"));
    }
    const effectivePartitionExpr =
      nonEmptyPartitionColumns.length === 0
        ? "NULL"
        : nonEmptyPartitionColumns.length === 1
          ? nonEmptyPartitionColumns[0]!
          : `COALESCE(${nonEmptyPartitionColumns.join(", ")})`;

    // Count total and partitioned rows without reading value or encrypted_value columns.
    const countsRow = database
      .prepare(
        `SELECT COUNT(*) AS totalCount, COALESCE(SUM(CASE WHEN (${effectivePartitionExpr}) IS NOT NULL THEN 1 ELSE 0 END), 0) AS partitionedCount FROM cookies`,
      )
      .get() as { totalCount?: number | bigint; partitionedCount?: number | bigint } | undefined;
    const totalRowCount = Number(countsRow?.totalCount ?? 0);
    const partitionedSkipped = Number(countsRow?.partitionedCount ?? 0);

    const statement = database.prepare(
      `SELECT host_key, name, path, expires_utc, is_secure, is_httponly, samesite, value, encrypted_value, '' AS partition_key FROM cookies WHERE (${effectivePartitionExpr}) IS NULL`,
    );
    statement.setReadBigInts(true);
    return {
      rows: statement.all() as unknown as ChromeCookieRow[],
      schemaVersion,
      totalRowCount,
      partitionedSkipped,
    };
  } finally {
    database.close();
  }
}

async function resolveChromeCookieDatabasePath(profilePath: string): Promise<string | null> {
  for (const candidate of [join(profilePath, "Network", "Cookies"), join(profilePath, "Cookies")]) {
    if (await pathExists(candidate)) return candidate;
  }
  return null;
}

async function collectCookieDetails(options: {
  importedAt: number;
  issues: Set<ChromeBrowserDataImportError>;
  logger: BrowserDataLogger;
  readers: ChromeCookieSecretReaders;
  rows: ChromeCookieRow[];
  schemaVersion: number;
}): Promise<{ details: Electron.CookiesSetDetails[]; skipped: number; partitionedSkipped: number }> {
  let legacyDecryptor: CookieDecryptorResource | null = null;
  const needsLegacyDecryptor = options.rows.some(
    (row) =>
      !hasNonEmptyChromePartitionKey(row.partition_key) &&
      !row.value &&
      row.encrypted_value.length > 0,
  );
  if (needsLegacyDecryptor) {
    try {
      legacyDecryptor = await createCookieDecryptor(options.readers);
    } catch (error) {
      if (error instanceof ChromeCookieAccessDeniedError) throw error;
      options.issues.add("chrome_cookie_protection_unsupported");
      options.logger.warn("[browser-data] Chrome Cookie System disclosure materials are not available");
    }
  }

  const details: Electron.CookiesSetDetails[] = [];
  let skipped = 0;
  let partitionedSkipped = 0;
  let protectedCookieSkipped = false;
  try {
    for (const row of options.rows) {
      if (hasNonEmptyChromePartitionKey(row.partition_key)) {
        partitionedSkipped += 1;
        skipped += 1;
        continue;
      }
      let value = row.value;
      if (!value && row.encrypted_value.length > 0) {
        const decryptor = legacyDecryptor;
        if (!decryptor) {
          skipped += 1;
          protectedCookieSkipped = true;
          continue;
        }
        try {
          value = decryptor.decrypt(row.encrypted_value, row.host_key, options.schemaVersion);
        } catch {
          skipped += 1;
          protectedCookieSkipped = true;
          continue;
        }
      }
      if (!value) {
        skipped += 1;
        continue;
      }
      details.push(toCookieDetails(row, value, options.importedAt));
    }
  } finally {
    legacyDecryptor?.dispose();
  }
  if (protectedCookieSkipped && options.issues.size === 0) {
    options.issues.add("chrome_cookie_protection_unsupported");
  }
  return { details, skipped, partitionedSkipped };
}

export async function importChromeCookies(options: {
  databaseBackup?: ChromeCookieDatabaseBackup;
  logger: BrowserDataLogger;
  macChromeSafeStorageSecretReader?: MacChromeSafeStorageSecretReader;
  platform?: NodeJS.Platform;
  profilePath: string;
  targetSession: CookieTargetSession;
}): Promise<ChromeCookieImportResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return {
      databaseFound: false,
      issues: [],
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "browser_import_windows_unsupported",
    };
  }
  if (platform !== "darwin") {
    return {
      databaseFound: false,
      issues: [],
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "chrome_import_not_supported",
    };
  }

  const cookieDatabasePath = await resolveChromeCookieDatabasePath(options.profilePath);
  if (!cookieDatabasePath) {
    return {
      databaseFound: false,
      issues: [],
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
    };
  }
  return withSqliteDatabaseSnapshot({
    sourcePath: cookieDatabasePath,
    label: "Chrome Cookies",
    logger: options.logger,
    databaseBackup: options.databaseBackup ?? defaultSqliteBackup,
    run: async (snapshotPath) => {
      const {
        rows,
        schemaVersion,
        totalRowCount,
        partitionedSkipped: prefilteredPartitionedSkipped,
      } = await readChromeCookies(snapshotPath);
      options.logger.info("[browser-data] Chrome Cookie Read to complete", {
        sourceCount: totalRowCount,
      });
      const issues = new Set<ChromeBrowserDataImportError>();
      const collected = await collectCookieDetails({
        importedAt: Math.floor(Date.now() / 1000),
        issues,
        logger: options.logger,
        readers: {
          platform,
          ...(options.macChromeSafeStorageSecretReader
            ? { macChromeSafeStorageSecretReader: options.macChromeSafeStorageSecretReader }
            : {}),
          profilePath: options.profilePath,
        },
        rows,
        schemaVersion,
      });
      const written = await writeCookieDetailsBatch(collected.details, options.targetSession);
      const partitionedSkipped = prefilteredPartitionedSkipped + collected.partitionedSkipped;
      const stats = {
        imported: written.imported,
        skipped: prefilteredPartitionedSkipped + collected.skipped,
        failed: written.failed,
      };
      options.logger.info("[browser-data] Chrome Cookie Write to finish", {
        importedCount: stats.imported,
        skippedCount: stats.skipped,
        partitionedSkippedCount: partitionedSkipped,
        failedCount: stats.failed,
      });
      return {
        databaseFound: true,
        issues: [...issues],
        rowCount: totalRowCount,
        partitionedSkipped,
        stats,
      };
    },
  });
}
