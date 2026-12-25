// Safety note: Safari cookie parsing and whole-set writes stay inside Main; cookie values never cross IPC or logs.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChromeBrowserDataImportError } from "@orvlet/shared";
import {
  isMacPrivacyAccessError,
  toSafeBrowserDataError,
  writeCookieDetailsBatch,
  type BrowserDataLogger,
  type CookieTargetSession,
} from "./browserSqliteSnapshot.js";

/** Seconds between Unix epoch (1970-01-01T00:00:00Z) and Core Foundation epoch (2001-01-01T00:00:00Z). */
export const MAC_CFAbsoluteTime_EPOCH_OFFSET_SECONDS = 978_307_200;
const SAFARI_PAGE_HEADER_MAGIC = 0x00000100;
/**
 * Fixed BinaryCookies record header layout (56 bytes, Little-Endian):
 *   0..3   recordSize (uint32)
 *   4..7   version / unknown (uint32)
 *   8..11  flags (uint32: 0x1 = isSecure, 0x4 = isHttpOnly; no documented SameSite field)
 *   12..15 hasPort (uint32: when non-zero, a 2-byte uint16 port follows at bytes 56..57)
 *   16..19 urlOffset (uint32)
 *   20..23 nameOffset (uint32)
 *   24..27 pathOffset (uint32)
 *   28..31 valueOffset (uint32)
 *   32..35 commentOffset (uint32, 0 when absent)
 *   36..39 commentURLOffset (uint32, 0 when absent)
 *   40..47 expiration (float64 CFAbsoluteTime seconds)
 *   48..55 creation (float64 CFAbsoluteTime seconds)
 */
const SAFARI_MIN_COOKIE_RECORD_BYTES = 56;
const SAFARI_FLAG_IS_SECURE = 0x1;
const SAFARI_FLAG_IS_HTTP_ONLY = 0x4;

export interface SafariCookieImportResult {
  cookieFileFound: boolean;
  rowCount: number;
  partitionedSkipped: number;
  stats: {
    imported: number;
    skipped: number;
    failed: number;
  };
  error?: ChromeBrowserDataImportError;
}

function readNullTerminatedUtf8(
  record: Buffer,
  offset: number,
  minOffset: number = SAFARI_MIN_COOKIE_RECORD_BYTES,
): string {
  if (offset < minOffset || offset >= record.length) {
    throw new Error("safari_binarycookies_offset_out_of_bounds");
  }
  const end = record.indexOf(0, offset);
  if (end === -1) {
    throw new Error("safari_binarycookies_unterminated_string");
  }
  return record.subarray(offset, end).toString("utf8");
}

function mapSafariCookieRecord(
  record: Buffer,
  importedAt: number,
): { detail: Electron.CookiesSetDetails | null } {
  if (record.length < SAFARI_MIN_COOKIE_RECORD_BYTES) {
    throw new Error("safari_binarycookies_record_truncated");
  }
  const declaredSize = record.readUInt32LE(0);
  const hasPort = record.readUInt32LE(12);
  const minStringOffset =
    hasPort !== 0 ? SAFARI_MIN_COOKIE_RECORD_BYTES + 2 : SAFARI_MIN_COOKIE_RECORD_BYTES;
  if (declaredSize < minStringOffset || declaredSize > record.length) {
    throw new Error("safari_binarycookies_record_size_invalid");
  }
  const bounded = record.subarray(0, declaredSize);
  const flags = bounded.readUInt32LE(8);
  const urlOffset = bounded.readUInt32LE(16);
  const nameOffset = bounded.readUInt32LE(20);
  const pathOffset = bounded.readUInt32LE(24);
  const valueOffset = bounded.readUInt32LE(28);
  const cfExpirationSeconds = bounded.readDoubleLE(40);

  const rawDomain = readNullTerminatedUtf8(bounded, urlOffset, minStringOffset).trim();
  const name = readNullTerminatedUtf8(bounded, nameOffset, minStringOffset);
  const cookiePath = readNullTerminatedUtf8(bounded, pathOffset, minStringOffset) || "/";
  const value = readNullTerminatedUtf8(bounded, valueOffset, minStringOffset);

  if (!rawDomain || !name || !value) {
    return { detail: null };
  }

  // Safari's Cookies.binarycookies stores persistent cookies with CFAbsoluteTime (seconds since
  // 2001-01-01T00:00:00Z). CFAbsoluteTime <= 0 (including 0 = 2001-01-01 and -978307200 =
  // 1970-01-01 Unix-epoch deletion tombstones) or timestamps <= importedAt are expired and must
  // be skipped rather than promoted into 400-day session cookies.
  if (!Number.isFinite(cfExpirationSeconds) || cfExpirationSeconds <= 0) {
    return { detail: null };
  }
  const expirationDate = Math.floor(cfExpirationSeconds + MAC_CFAbsoluteTime_EPOCH_OFFSET_SECONDS);
  if (expirationDate <= 0 || expirationDate <= importedAt) {
    return { detail: null };
  }

  const host = rawDomain.replace(/^\.+/u, "");
  if (!host) return { detail: null };
  const secure = (flags & SAFARI_FLAG_IS_SECURE) !== 0;
  const httpOnly = (flags & SAFARI_FLAG_IS_HTTP_ONLY) !== 0;
  const normalizedPath = cookiePath.startsWith("/") ? cookiePath : `/${cookiePath}`;

  return {
    detail: {
      url: `${secure ? "https" : "http"}://${host}${normalizedPath}`,
      name,
      value,
      ...(rawDomain.startsWith(".") ? { domain: rawDomain } : {}),
      path: normalizedPath,
      secure,
      httpOnly,
      // Apple's BinaryCookies 56-byte record header defines no documented SameSite field (unlike
      // Chromium cookies.samesite or Firefox moz_cookies.sameSite); "unspecified" delegates to
      // Chromium's Lax-by-default SameSite behavior instead of guessing undocumented CFNetwork bits.
      sameSite: "unspecified",
      expirationDate,
    },
  };
}

export function parseSafariBinaryCookies(
  bytes: Uint8Array,
  importedAt: number,
): { details: Electron.CookiesSetDetails[]; rowCount: number; skipped: number } {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 8 || buffer.subarray(0, 4).toString("ascii") !== "cook") {
    throw new Error("safari_binarycookies_invalid_magic");
  }
  const numPages = buffer.readUInt32BE(4);
  const pageSizesEnd = 8 + numPages * 4;
  if (pageSizesEnd > buffer.length) {
    throw new Error("safari_binarycookies_page_table_truncated");
  }

  const pageSizes: number[] = [];
  for (let i = 0; i < numPages; i += 1) {
    pageSizes.push(buffer.readUInt32BE(8 + i * 4));
  }

  let cursor = pageSizesEnd;
  let rowCount = 0;
  let skipped = 0;
  const details: Electron.CookiesSetDetails[] = [];

  for (const pageSize of pageSizes) {
    if (pageSize < 8 || cursor + pageSize > buffer.length) {
      throw new Error("safari_binarycookies_page_truncated");
    }
    const page = buffer.subarray(cursor, cursor + pageSize);
    cursor += pageSize;

    if (page.readUInt32BE(0) !== SAFARI_PAGE_HEADER_MAGIC) {
      throw new Error("safari_binarycookies_page_header_invalid");
    }
    const numCookies = page.readUInt32LE(4);
    const offsetsEnd = 8 + numCookies * 4;
    if (offsetsEnd > page.length) {
      throw new Error("safari_binarycookies_cookie_offsets_truncated");
    }

    for (let index = 0; index < numCookies; index += 1) {
      rowCount += 1;
      const cookieOffset = page.readUInt32LE(8 + index * 4);
      if (cookieOffset < offsetsEnd || cookieOffset >= page.length) {
        throw new Error("safari_binarycookies_cookie_offset_invalid");
      }
      const mapped = mapSafariCookieRecord(page.subarray(cookieOffset), importedAt);
      if (!mapped.detail) {
        skipped += 1;
        continue;
      }
      details.push(mapped.detail);
    }
  }

  return { details, rowCount, skipped };
}

export function buildStandardSafariCookiePaths(homeDir: string): string[] {
  return [
    join(
      homeDir,
      "Library",
      "Containers",
      "com.apple.Safari",
      "Data",
      "Library",
      "Cookies",
      "Cookies.binarycookies",
    ),
    join(homeDir, "Library", "Cookies", "Cookies.binarycookies"),
  ];
}

async function resolveSafariCandidates(options: {
  cookieFilePath?: string;
  homeDir?: string;
}): Promise<string[]> {
  if (!options.cookieFilePath) {
    return buildStandardSafariCookiePaths(options.homeDir ?? homedir());
  }
  try {
    const info = await stat(options.cookieFilePath);
    if (info.isDirectory()) {
      return [
        join(options.cookieFilePath, "Cookies.binarycookies"),
        ...buildStandardSafariCookiePaths(options.cookieFilePath),
      ];
    }
  } catch {
    // Fall through to reading cookieFilePath directly so EPERM/ENOENT is classified uniformly.
  }
  return [options.cookieFilePath];
}

export async function importSafariCookies(options: {
  cookieFilePath?: string;
  homeDir?: string;
  logger: BrowserDataLogger;
  platform?: NodeJS.Platform;
  readFileBytes?: (path: string) => Promise<Uint8Array>;
  targetSession: CookieTargetSession;
}): Promise<SafariCookieImportResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return {
      cookieFileFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "browser_import_windows_unsupported",
    };
  }
  if (platform !== "darwin") {
    return {
      cookieFileFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "safari_import_not_supported",
    };
  }

  const readBytes = options.readFileBytes ?? ((path: string) => readFile(path));
  const candidates = await resolveSafariCandidates({
    cookieFilePath: options.cookieFilePath,
    homeDir: options.homeDir,
  });

  let bytes: Uint8Array | null = null;
  let privacyBlocked = false;
  for (const candidate of candidates) {
    try {
      bytes = await readBytes(candidate);
      break;
    } catch (error) {
      if (isMacPrivacyAccessError(error, platform)) {
        privacyBlocked = true;
        continue;
      }
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      options.logger.warn("[browser-data] Safari cookie read failed", toSafeBrowserDataError(error));
      return {
        cookieFileFound: false,
        rowCount: 0,
        partitionedSkipped: 0,
        stats: { imported: 0, skipped: 0, failed: 0 },
        error: "chrome_data_import_failed",
      };
    }
  }

  if (!bytes) {
    return {
      cookieFileFound: false,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: privacyBlocked ? "browser_import_full_disk_access_required" : "safari_cookies_not_found",
    };
  }

  try {
    const parsed = parseSafariBinaryCookies(bytes, Math.floor(Date.now() / 1000));
    const written = await writeCookieDetailsBatch(parsed.details, options.targetSession);
    const stats = {
      imported: written.imported,
      skipped: parsed.skipped,
      failed: written.failed,
    };
    options.logger.info("[browser-data] Safari cookie import completed", {
      importedCount: stats.imported,
      skippedCount: stats.skipped,
      failedCount: stats.failed,
    });
    return {
      cookieFileFound: true,
      rowCount: parsed.rowCount,
      partitionedSkipped: 0,
      stats,
    };
  } catch (error) {
    options.logger.warn("[browser-data] Safari binarycookies parse failed", toSafeBrowserDataError(error));
    return {
      cookieFileFound: true,
      rowCount: 0,
      partitionedSkipped: 0,
      stats: { imported: 0, skipped: 0, failed: 0 },
      error: "chrome_data_import_failed",
    };
  }
}
