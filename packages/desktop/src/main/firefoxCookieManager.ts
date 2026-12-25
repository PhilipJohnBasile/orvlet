// Safety note: Firefox cookie reads and writes stay inside Main; cookie values and profile paths never cross IPC or logs.
import type { ChromeBrowserDataImportError } from "@orvlet/shared";
import { IMPORTED_SESSION_COOKIE_MAX_AGE_SECONDS } from "./chromeCookieMapping.js";
import {
  DatabaseSync,
  isMacPrivacyAccessError,
  isSqliteBusyOrLockedError,
  toSafeBrowserDataError,
  withSqliteDatabaseSnapshot,
  writeCookieDetailsBatch,
  type BrowserDataLogger,
  type BrowserSqliteBackup,
  type CookieTargetSession,
} from "./browserSqliteSnapshot.js";
import {
  buildStandardFirefoxRootPaths,
  parseFirefoxProfilesIni,
  resolveFirefoxCookieDatabase,
} from "./firefoxProfileDiscovery.js";

export { buildStandardFirefoxRootPaths, parseFirefoxProfilesIni };

export interface FirefoxCookieImportResult {
  databaseFound: boolean;
  rowCount: number;
  partitionedSkipped: number;
  stats: {
    imported: number;
    skipped: number;
    failed: number;
  };
  error?: ChromeBrowserDataImportError;
}

interface FirefoxCookieRow {
  host: string;
  name: string;
  path: string;
  value: string;
  expiry: bigint;
  isSecure: bigint;
  isHttpOnly: bigint;
  sameSite: bigint;
  originAttributes: string;
}

function normalizeFirefoxExpiration(expiry: bigint, importedAt: number): number | null {
  if (expiry <= 0n) {
    return importedAt + IMPORTED_SESSION_COOKIE_MAX_AGE_SECONDS;
  }
  let unixSeconds: number;
  if (expiry > 100_000_000_000_000n) {
    unixSeconds = Number(expiry / 1_000_000n);
  } else if (expiry > 100_000_000_000n) {
    unixSeconds = Number(expiry / 1_000n);
  } else {
    unixSeconds = Number(expiry);
  }
  if (unixSeconds <= importedAt) return null;
  return unixSeconds;
}

function toFirefoxSameSite(
  sameSite: bigint,
  secure: boolean,
): Electron.CookiesSetDetails["sameSite"] {
  if (sameSite === 0n) {
    return secure ? "no_restriction" : "unspecified";
  }
  if (sameSite === 1n) return "lax";
  if (sameSite === 2n) return "strict";
  return "unspecified";
}

function hasFirefoxPartitionKey(originAttributes: string): boolean {
  const normalized = originAttributes.trim();
  if (!normalized) return false;
  return /(?:^|\^|&)partitionKey=[^&]+/u.test(normalized);
}

export function readFirefoxCookieSnapshot(snapshotPath: string): {
  rows: FirefoxCookieRow[];
  totalRowCount: number;
  partitionedSkipped: number;
  nonDefaultOriginSkipped: number;
} {
  const database = new DatabaseSync(snapshotPath, { open: true, readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 2000");
    const columns = database
      .prepare("PRAGMA table_info(moz_cookies)")
      .all() as Array<{ name?: string }>;
    const columnSet = new Set(columns.map((col) => (col.name ?? "").toLowerCase()));
    const hasOriginAttributes = columnSet.has("originattributes");
    const sameSiteExpr = columnSet.has("samesite")
      ? "COALESCE(sameSite, 256) AS sameSite"
      : "256 AS sameSite";

    const countRow = database
      .prepare("SELECT COUNT(*) AS totalCount FROM moz_cookies")
      .get() as { totalCount?: number | bigint } | undefined;
    const totalRowCount = Number(countRow?.totalCount ?? 0);

    let partitionedSkipped = 0;
    let nonDefaultOriginSkipped = 0;
    if (hasOriginAttributes) {
      // Inspect non-empty originAttributes metadata without reading the cookie value column.
      const isolatedRows = database
        .prepare(
          "SELECT COALESCE(originAttributes, '') AS originAttributes FROM moz_cookies WHERE LENGTH(TRIM(COALESCE(originAttributes, ''))) > 0",
        )
        .all() as Array<{ originAttributes?: string }>;
      for (const isolatedRow of isolatedRows) {
        nonDefaultOriginSkipped += 1;
        if (hasFirefoxPartitionKey(isolatedRow.originAttributes ?? "")) {
          partitionedSkipped += 1;
        }
      }
    }

    const whereUnpartitioned = hasOriginAttributes
      ? " WHERE LENGTH(TRIM(COALESCE(originAttributes, ''))) = 0"
      : "";
    const statement = database.prepare(
      `SELECT host, name, path, value, expiry, isSecure, isHttpOnly, ${sameSiteExpr}, '' AS originAttributes FROM moz_cookies${whereUnpartitioned}`,
    );
    statement.setReadBigInts(true);
    return {
      rows: statement.all() as unknown as FirefoxCookieRow[],
      totalRowCount,
      partitionedSkipped,
      nonDefaultOriginSkipped,
    };
  } finally {
    database.close();
  }
}

export async function importFirefoxCookies(options: {
  databaseBackup?: BrowserSqliteBackup;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  logger: BrowserDataLogger;
  platform?: NodeJS.Platform;
  profilePath?: string;
  targetSession: CookieTargetSession;
}): Promise<FirefoxCookieImportResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return {
      databaseFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "browser_import_windows_unsupported",
    };
  }
  if (platform !== "darwin") {
    return {
      databaseFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "chrome_import_not_supported",
    };
  }

  const { cookieDbPath, privacyBlocked, ambiguous } = await resolveFirefoxCookieDatabase({
    profilePath: options.profilePath,
    homeDir: options.homeDir,
    platform,
    ...(options.env ? { env: options.env } : {}),
  });
  if (!cookieDbPath) {
    return {
      databaseFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: privacyBlocked
        ? "browser_import_full_disk_access_required"
        : ambiguous
          ? "firefox_profile_ambiguous"
          : "firefox_profile_not_found",
    };
  }

  try {
    return await withSqliteDatabaseSnapshot({
      sourcePath: cookieDbPath,
      label: "Firefox cookies.sqlite",
      logger: options.logger,
      databaseBackup: options.databaseBackup,
      run: async (snapshotPath) => {
        const snapshot = readFirefoxCookieSnapshot(snapshotPath);
        const importedAt = Math.floor(Date.now() / 1000);
        const details: Electron.CookiesSetDetails[] = [];
        let skipped = snapshot.nonDefaultOriginSkipped;
        let partitionedSkipped = snapshot.partitionedSkipped;

        for (const row of snapshot.rows) {
          const originAttributes = (row.originAttributes ?? "").trim();
          if (hasFirefoxPartitionKey(originAttributes)) {
            partitionedSkipped += 1;
            skipped += 1;
            continue;
          }
          if (originAttributes.length > 0) {
            skipped += 1;
            continue;
          }
          const rawHost = (row.host ?? "").trim();
          const host = rawHost.replace(/^\.+/u, "");
          if (!host || !row.name || !row.value) {
            skipped += 1;
            continue;
          }
          const expirationDate = normalizeFirefoxExpiration(BigInt(row.expiry ?? 0n), importedAt);
          if (expirationDate === null) {
            skipped += 1;
            continue;
          }
          const secure = BigInt(row.isSecure ?? 0n) === 1n;
          const cookiePath = row.path?.startsWith("/") ? row.path : `/${row.path ?? ""}`;
          details.push({
            url: `${secure ? "https" : "http"}://${host}${cookiePath}`,
            name: row.name,
            value: row.value,
            ...(rawHost.startsWith(".") ? { domain: rawHost } : {}),
            path: cookiePath,
            secure,
            httpOnly: BigInt(row.isHttpOnly ?? 0n) === 1n,
            sameSite: toFirefoxSameSite(BigInt(row.sameSite ?? 256n), secure),
            expirationDate,
          });
        }

        const written = await writeCookieDetailsBatch(details, options.targetSession);
        const stats = {
          imported: written.imported,
          skipped,
          failed: written.failed,
        };
        options.logger.info("[browser-data] Firefox cookie import completed", {
          importedCount: stats.imported,
          skippedCount: stats.skipped,
          partitionedSkippedCount: partitionedSkipped,
          failedCount: stats.failed,
        });
        return {
          databaseFound: true,
          rowCount: snapshot.totalRowCount,
          partitionedSkipped,
          stats,
        };
      },
    });
  } catch (error) {
    if (isMacPrivacyAccessError(error, platform)) {
      return {
        databaseFound: false,
        rowCount: 0,
        partitionedSkipped: 0,
        stats: { imported: 0, skipped: 0, failed: 0 },
        error: "browser_import_full_disk_access_required",
      };
    }
    if (isSqliteBusyOrLockedError(error)) {
      return {
        databaseFound: true,
        rowCount: 0,
        partitionedSkipped: 0,
        stats: { imported: 0, skipped: 0, failed: 0 },
        error: "firefox_profile_locked",
      };
    }
    options.logger.warn("[browser-data] Firefox cookie import failed", toSafeBrowserDataError(error));
    return {
      databaseFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "chrome_data_import_failed",
    };
  }
}
