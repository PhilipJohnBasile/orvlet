import { session as electronSession } from "electron";
import { isManagedFeatureAllowed } from "@orvlet/shared/managed-requirements";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import type {
  BrowserCookieImportSource,
  ChromeBrowserDataImportError,
  ChromeBrowserDataImportResult,
  EmbeddedBrowserDataClearResult,
} from "@orvlet/shared";
import {
  pathExists,
  toSafeBrowserDataError,
  type BrowserDataLogger,
} from "./browserSqliteSnapshot.js";
import { importChromeCookies, type ChromeCookieDatabaseBackup } from "./chromeCookieManager.js";
import {
  ChromeCookieAccessDeniedError,
  type MacChromeSafeStorageSecretReader,
} from "./chromeCredentialManager.js";
import {
  emptyChromeLocalStorageImportStats,
  importChromeLocalStorage,
  type ChromeLocalStorageImportStats,
} from "./chromeLocalStorageManager.js";
import {
  discoverChromeProfile,
  resolveChromeExecutablePath,
  type ChromeProfileDiscoveryResult,
} from "./chromeProfileDiscovery.js";
import { EMBEDDED_BROWSER_PARTITION } from "./embeddedBrowserPartition.js";
import { importFirefoxCookies } from "./firefoxCookieManager.js";
import { importSafariCookies } from "./safariCookieManager.js";

export { EMBEDDED_BROWSER_PARTITION };
const CACHE_STORAGE_TYPES: Electron.ClearStorageDataOptions["storages"] = [
  "shadercache",
  "serviceworkers",
  "cachestorage",
];

interface BrowserSessionLike {
  clearCache(): Promise<void>;
  clearStorageData(options?: Electron.ClearStorageDataOptions): Promise<void>;
  cookies: {
    set(details: Electron.CookiesSetDetails): Promise<void>;
    flushStore(): Promise<void>;
  };
}

async function administratorAllowsCookieImport(): Promise<boolean> {
  return isManagedFeatureAllowed((await loadAdministratorRequirements()).requirements, "cookieImport");
}

function emptyImportResult(
  error?: ChromeBrowserDataImportError,
  source: BrowserCookieImportSource = "chromium",
): ChromeBrowserDataImportResult {
  return {
    success: false,
    source,
    cookies: { imported: 0, skipped: 0, failed: 0, partitionedSkipped: 0 },
    localStorage: emptyChromeLocalStorageImportStats(),
    ...(error ? { error } : {}),
  };
}

async function runSafariBrowserImport(options: {
  homeDir?: string;
  logger: BrowserDataLogger;
  platform: NodeJS.Platform;
  safariCookieFilePath?: string;
  safariReadFileBytes?: (path: string) => Promise<Uint8Array>;
  targetSession: BrowserSessionLike;
}): Promise<ChromeBrowserDataImportResult> {
  const safariImport = await importSafariCookies({
    ...(options.safariCookieFilePath ? { cookieFilePath: options.safariCookieFilePath } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.safariReadFileBytes ? { readFileBytes: options.safariReadFileBytes } : {}),
    logger: options.logger,
    platform: options.platform,
    targetSession: options.targetSession,
  });
  if (safariImport.error) {
    return {
      success: false,
      source: "safari",
      cookies: {
        ...safariImport.stats,
        partitionedSkipped: safariImport.partitionedSkipped,
      },
      localStorage: emptyChromeLocalStorageImportStats(),
      error: safariImport.error,
    };
  }
  const success =
    (safariImport.cookieFileFound && safariImport.rowCount === 0) ||
    safariImport.stats.imported > 0;
  return {
    success,
    source: "safari",
    cookies: {
      ...safariImport.stats,
      partitionedSkipped: safariImport.partitionedSkipped,
    },
    localStorage: emptyChromeLocalStorageImportStats(),
    ...(!success
      ? {
          error:
            safariImport.stats.failed > 0
              ? "chrome_data_import_failed"
              : "chrome_browser_data_import_unavailable",
        }
      : {}),
  };
}

async function runFirefoxBrowserImport(options: {
  databaseBackup?: ChromeCookieDatabaseBackup;
  firefoxEnv?: NodeJS.ProcessEnv;
  firefoxProfilePath?: string;
  homeDir?: string;
  logger: BrowserDataLogger;
  platform: NodeJS.Platform;
  targetSession: BrowserSessionLike;
}): Promise<ChromeBrowserDataImportResult> {
  const firefoxImport = await importFirefoxCookies({
    ...(options.databaseBackup ? { databaseBackup: options.databaseBackup } : {}),
    ...(options.firefoxEnv ? { env: options.firefoxEnv } : {}),
    ...(options.firefoxProfilePath ? { profilePath: options.firefoxProfilePath } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    logger: options.logger,
    platform: options.platform,
    targetSession: options.targetSession,
  });
  if (firefoxImport.error) {
    return {
      success: false,
      source: "firefox",
      cookies: {
        ...firefoxImport.stats,
        partitionedSkipped: firefoxImport.partitionedSkipped,
      },
      localStorage: emptyChromeLocalStorageImportStats(),
      error: firefoxImport.error,
    };
  }
  const success =
    (firefoxImport.databaseFound && firefoxImport.rowCount === 0) ||
    firefoxImport.stats.imported > 0 ||
    (firefoxImport.databaseFound &&
      firefoxImport.partitionedSkipped > 0 &&
      firefoxImport.stats.failed === 0);
  return {
    success,
    source: "firefox",
    cookies: {
      ...firefoxImport.stats,
      partitionedSkipped: firefoxImport.partitionedSkipped,
    },
    localStorage: emptyChromeLocalStorageImportStats(),
    ...(!success
      ? {
          error:
            firefoxImport.stats.failed > 0
              ? "chrome_data_import_failed"
              : "chrome_browser_data_import_unavailable",
        }
      : {}),
  };
}

export async function importChromeBrowserData(options: {
  source?: BrowserCookieImportSource;
  chromeCookieDatabaseBackup?: ChromeCookieDatabaseBackup;
  chromeExecutableDiscovery?: () => Promise<string | null>;
  chromeExecutablePath?: string;
  chromeProfileDiscovery?: () => Promise<ChromeProfileDiscoveryResult>;
  homeDir?: string;
  safariCookieFilePath?: string;
  safariReadFileBytes?: (path: string) => Promise<Uint8Array>;
  firefoxEnv?: NodeJS.ProcessEnv;
  firefoxProfilePath?: string;
  logger: BrowserDataLogger;
  macChromeSafeStorageSecretReader?: MacChromeSafeStorageSecretReader;
  platform?: NodeJS.Platform;
  profilePath?: string;
  targetSession?: BrowserSessionLike;
  localStorageImporter?: (options: {
    profilePath: string;
    targetSession: Electron.Session;
    logger: BrowserDataLogger;
    chromeExecutablePath?: string;
  }) => Promise<ChromeLocalStorageImportStats>;
  /** Test seam: whether the administrator allows importing browser cookies; default reads managed requirements. */
  importAllowed?: () => Promise<boolean>;
}): Promise<ChromeBrowserDataImportResult> {
  const source: BrowserCookieImportSource = options.source ?? "chromium";
  const platform = options.platform ?? process.platform;

  // The administrator may turn cookie import off (specs/managed-policy.md, row 3125). Nothing of the source browser is read.
  const allowed = await (options.importAllowed ?? administratorAllowsCookieImport)();
  if (!allowed) return emptyImportResult("chrome_import_blocked_by_administrator", source);

  if (platform === "win32") {
    return emptyImportResult("browser_import_windows_unsupported", source);
  }
  if (source === "safari" && platform !== "darwin") {
    return emptyImportResult("safari_import_not_supported", source);
  }
  if (platform !== "darwin") {
    return emptyImportResult("chrome_import_not_supported", source);
  }

  if (source === "safari") {
    const targetSession =
      options.targetSession ?? electronSession.fromPartition(EMBEDDED_BROWSER_PARTITION);
    return runSafariBrowserImport({
      homeDir: options.homeDir,
      logger: options.logger,
      platform,
      safariCookieFilePath: options.safariCookieFilePath ?? options.profilePath,
      safariReadFileBytes: options.safariReadFileBytes,
      targetSession,
    });
  }

  if (source === "firefox") {
    const targetSession =
      options.targetSession ?? electronSession.fromPartition(EMBEDDED_BROWSER_PARTITION);
    return runFirefoxBrowserImport({
      databaseBackup: options.chromeCookieDatabaseBackup,
      firefoxEnv: options.firefoxEnv,
      firefoxProfilePath: options.firefoxProfilePath ?? options.profilePath,
      homeDir: options.homeDir,
      logger: options.logger,
      platform,
      targetSession,
    });
  }

  let detectedChromeExecutablePath = options.chromeExecutablePath;
  if (!options.profilePath && !detectedChromeExecutablePath) {
    detectedChromeExecutablePath =
      (await (options.chromeExecutableDiscovery ?? (() => resolveChromeExecutablePath()))()) ??
      undefined;
    if (!detectedChromeExecutablePath) {
      // We first scan the default Profile, so that "Chrome Not installed" is not erroneously caused by a missing Profile,
      // It also cannot identify browsers registered in a non-default directory. The executable file lookup is completed first; when it fails, the source data is not accessed.
      return emptyImportResult("chrome_executable_not_found", source);
    }
  }
  const discovered = options.profilePath
    ? null
    : await (options.chromeProfileDiscovery ?? (() => discoverChromeProfile()))();
  if (discovered && !discovered.success) return emptyImportResult(discovered.error, source);

  const profilePath = options.profilePath ?? discovered?.source.profilePath;
  if (!profilePath || !(await pathExists(profilePath))) {
    return emptyImportResult("chrome_profile_not_found", source);
  }
  const chromeExecutablePath =
    options.chromeExecutablePath ??
    discovered?.source.executablePath ??
    detectedChromeExecutablePath;
  const targetSession =
    options.targetSession ?? electronSession.fromPartition(EMBEDDED_BROWSER_PARTITION);
  const result: ChromeBrowserDataImportResult = {
    success: false,
    source,
    cookies: { imported: 0, skipped: 0, failed: 0, partitionedSkipped: 0 },
    localStorage: emptyChromeLocalStorageImportStats(),
  };
  const issues = new Set<ChromeBrowserDataImportError>();

  try {
    options.logger.info("[browser-data] Begin to import Chrome The browser data", {
      browser: discovered?.source.browser ?? "explicit-profile",
      profile: discovered?.source.profileDirectory ?? "explicit-profile",
    });
    const cookieImport = await importChromeCookies({
      databaseBackup: options.chromeCookieDatabaseBackup,
      logger: options.logger,
      macChromeSafeStorageSecretReader: options.macChromeSafeStorageSecretReader,
      platform,
      profilePath,
      targetSession,
    });
    result.cookies = {
      ...cookieImport.stats,
      partitionedSkipped: cookieImport.partitionedSkipped,
    };
    for (const issue of cookieImport.issues) issues.add(issue);

    const localStorageImporter = options.localStorageImporter ?? importChromeLocalStorage;
    options.logger.info("[browser-data] Begin to import Chrome LocalStorage");
    result.localStorage = await localStorageImporter({
      profilePath,
      targetSession: targetSession as Electron.Session,
      logger: options.logger,
      chromeExecutablePath,
    });
    if (result.localStorage.error) issues.add(result.localStorage.error);

    result.success =
      (cookieImport.databaseFound && cookieImport.rowCount === 0) ||
      result.cookies.imported > 0 ||
      result.localStorage.originsImported > 0 ||
      (cookieImport.databaseFound &&
        cookieImport.partitionedSkipped > 0 &&
        result.cookies.failed === 0 &&
        !issues.has("chrome_cookie_protection_unsupported"));
    if (!result.success) {
      result.error = issues.has("chrome_cookie_protection_unsupported")
        ? "chrome_cookie_protection_unsupported"
        : undefined;
      result.error ??= result.localStorage.error ?? "chrome_browser_data_import_unavailable";
    }
    if (issues.size > 0) result.issues = [...issues];
    options.logger.info("[browser-data] Chrome Data imports are completed", {
      importedCount: result.cookies.imported,
      skippedCount: result.cookies.skipped,
      partitionedSkippedCount: cookieImport.partitionedSkipped,
      failedCount: result.cookies.failed,
      importedLocalStorageOrigins: result.localStorage.originsImported,
      importedLocalStorageEntries: result.localStorage.entriesImported,
      skippedLocalStorageOrigins: result.localStorage.originsSkipped,
      failedLocalStorageOrigins: result.localStorage.originsFailed,
    });
    return result;
  } catch (error) {
    if (error instanceof ChromeCookieAccessDeniedError) {
      // On macOS, after the user denies Keychain authorization, the import must be stopped entirely, with no further access.
      // LocalStorage stage; return a stable error code to the renderer to show a clear indication.
      options.logger.warn("[browser-data] Chrome Data imports have been cancelled: macOS The keys are rejected");
      return {
        ...result,
        error: "chrome_cookie_access_denied",
      };
    }
    // Only record the error type/error code, not Cookie, LocalStorage values, or absolute profile paths.
    options.logger.warn("[browser-data] Chrome Data imports fail", toSafeBrowserDataError(error));
    return {
      ...result,
      ...(issues.size > 0 ? { issues: [...issues] } : {}),
      error: "chrome_data_import_failed",
    };
  }
}

export async function clearEmbeddedBrowserData(options: {
  logger: BrowserDataLogger;
  mode: "cache" | "all";
  targetSession?: BrowserSessionLike;
}): Promise<EmbeddedBrowserDataClearResult> {
  const targetSession =
    options.targetSession ?? electronSession.fromPartition(EMBEDDED_BROWSER_PARTITION);
  try {
    await targetSession.clearCache();
    if (options.mode === "all") {
      await targetSession.clearStorageData();
    } else {
      // Normal cache clearing cannot delete LocalStorage/IndexedDB loaded in logging mode.
      await targetSession.clearStorageData({ storages: CACHE_STORAGE_TYPES });
    }
    options.logger.info("[browser-data] Integrated browser data cleaning is completed", { mode: options.mode });
    return { success: true };
  } catch {
    options.logger.warn("[browser-data] Integrated browser data cleaning fails", { mode: options.mode });
    return { success: false, error: "embedded_browser_clear_failed" };
  }
}
