import type { BrowserCookieImportSource, ChromeBrowserDataImportResult } from "@orvlet/shared";
import type { useOrvletIntl } from "@/i18n/IntlProvider.js";

type FormatMessageFn = ReturnType<typeof useOrvletIntl>["intl"]["formatMessage"];

export function formatImportSourceLabel(
  source: BrowserCookieImportSource | undefined,
  formatMessage: FormatMessageFn,
): string {
  if (source === "safari") {
    return formatMessage({ id: "settings.browser.import.source.safari" });
  }
  if (source === "firefox") {
    return formatMessage({ id: "settings.browser.import.source.firefox" });
  }
  return formatMessage({ id: "settings.browser.import.source.chromium" });
}

export function formatImportSummary(
  result: ChromeBrowserDataImportResult,
  formatMessage: FormatMessageFn,
): string {
  const browserLabel = formatImportSourceLabel(result.source, formatMessage);
  if (!result.success) {
    if (result.error === "browser_import_full_disk_access_required") {
      return result.source === "safari" || result.source === "firefox"
        ? formatMessage(
            { id: "settings.browser.import.fullDiskAccessRequired" },
            { browser: browserLabel },
          )
        : formatMessage({ id: "settings.browser.import.fullDiskAccessRequiredGeneric" });
    }
    const errorMessageId =
      result.error === "chrome_import_blocked_by_administrator"
        ? "settings.browser.import.blockedByAdministrator"
        : result.error === "browser_import_windows_unsupported"
          ? "settings.browser.import.windowsUnsupported"
          : result.error === "safari_cookies_not_found"
            ? "settings.browser.import.safariNotFound"
            : result.error === "safari_import_not_supported"
              ? "settings.browser.import.safariNotSupported"
              : result.error === "firefox_profile_not_found"
                ? "settings.browser.import.firefoxNotFound"
                : result.error === "firefox_profile_ambiguous"
                  ? "settings.browser.import.firefoxAmbiguous"
                  : result.error === "firefox_profile_locked"
                    ? "settings.browser.import.firefoxLocked"
                    : result.error === "chrome_import_not_supported"
                      ? "settings.browser.import.notSupported"
                      : result.error === "chrome_profile_not_found" ||
                          result.error === "chrome_default_profile_not_found"
                        ? "settings.browser.import.notFound"
                        : result.error === "chrome_profile_ambiguous"
                          ? "settings.browser.import.ambiguous"
                          : result.error === "chrome_executable_not_found"
                            ? "settings.browser.import.executableNotFound"
                            : result.error === "chrome_cookie_access_denied"
                              ? "settings.browser.import.accessDenied"
                              : result.error === "chrome_cookie_protection_unsupported"
                                ? "settings.browser.import.cookieProtected"
                                : result.error === "chrome_profile_locked"
                                  ? "settings.browser.import.profileLocked"
                                  : result.error === "chrome_local_storage_import_failed"
                                    ? "settings.browser.import.localStorageFailed"
                                    : "settings.browser.import.failed";
    return formatMessage({ id: errorMessageId });
  }

  const baseMessage =
    result.source === "safari" || result.source === "firefox"
      ? formatMessage(
          { id: "settings.browser.import.successCookiesOnly" },
          {
            cookies: String(result.cookies.imported),
            browser: browserLabel,
          },
        )
      : formatMessage(
          { id: "settings.browser.import.success" },
          {
            cookies: String(result.cookies.imported),
            origins: String(result.localStorage.originsImported),
            entries: String(result.localStorage.entriesImported),
            skipped: String(result.cookies.skipped),
          },
        );
  const partitionedSkipped = result.cookies.partitionedSkipped ?? 0;
  if (partitionedSkipped > 0) {
    return `${baseMessage}${formatMessage(
      { id: "settings.browser.import.partitionedSkippedSuffix" },
      { partitionedSkipped: String(partitionedSkipped) },
    )}`;
  }
  return baseMessage;
}
