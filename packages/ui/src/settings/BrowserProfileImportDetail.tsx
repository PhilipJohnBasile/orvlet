import {
  BROWSER_COOKIE_IMPORT_SOURCES,
  type BrowserCookieImportSource,
  type ChromeBrowserDataImportResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatImportSourceLabel, formatImportSummary } from "./browserImportSummary.js";

export function getAvailableBrowserImportSources(
  isMacHost: boolean,
): readonly BrowserCookieImportSource[] {
  return isMacHost
    ? BROWSER_COOKIE_IMPORT_SOURCES
    : BROWSER_COOKIE_IMPORT_SOURCES.filter((source) => source !== "safari");
}

export function BrowserProfileImportSourceSelect({
  value,
  isMacHost,
  disabled,
  onChange,
}: {
  value: BrowserCookieImportSource;
  isMacHost: boolean;
  disabled: boolean;
  onChange: (next: BrowserCookieImportSource) => void;
}) {
  const { intl } = useOrvletIntl();
  const availableSources = getAvailableBrowserImportSources(isMacHost);
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if ((availableSources as readonly string[]).includes(next)) {
          onChange(next as BrowserCookieImportSource);
        }
      }}
    >
      <SelectTrigger
        size="lg"
        aria-label={intl.formatMessage({ id: "settings.browser.import.sourceLabel" })}
        data-testid="browser-import-source-select"
        className="min-w-40"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {availableSources.map((source) => (
          <SelectItem
            key={source}
            value={source}
            data-testid={`browser-import-source-option-${source}`}
          >
            {formatImportSourceLabel(source, intl.formatMessage)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function BrowserProfileImportDetail({
  importSource,
  isMacHost,
  isWindowsHost,
  canOpenPrivacySettings,
  onOpenFullDiskAccess,
  lastImportResult,
}: {
  importSource: BrowserCookieImportSource;
  isMacHost: boolean;
  isWindowsHost: boolean;
  canOpenPrivacySettings: boolean;
  onOpenFullDiskAccess: () => void;
  lastImportResult: ChromeBrowserDataImportResult | null;
}) {
  const { intl } = useOrvletIntl();
  const needsMacFullDiskAccessGuidance =
    (isMacHost && (importSource === "safari" || importSource === "firefox")) ||
    lastImportResult?.error === "browser_import_full_disk_access_required";
  const guidanceSource: BrowserCookieImportSource =
    importSource === "safari" || importSource === "firefox"
      ? importSource
      : lastImportResult?.source === "safari" || lastImportResult?.source === "firefox"
        ? lastImportResult.source
        : "safari";

  return (
    <div className="space-y-2">
      <div className="text-ui-sm text-foreground-subtle" data-testid="browser-import-platform-note">
        {intl.formatMessage({ id: "settings.browser.import.platformNote" })}
      </div>

      {isWindowsHost ? (
        <div
          data-testid="browser-import-windows-limitation"
          className="rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.browser.import.windowsLimitation" })}
        </div>
      ) : null}

      {needsMacFullDiskAccessGuidance ? (
        <div
          data-testid="browser-import-fda-guidance"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
        >
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "settings.browser.import.fullDiskAccessHint" },
              { browser: formatImportSourceLabel(guidanceSource, intl.formatMessage) },
            )}
          </span>
          {canOpenPrivacySettings ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="browser-import-open-fda-settings"
              onClick={onOpenFullDiskAccess}
            >
              {intl.formatMessage({ id: "settings.browser.import.openFullDiskAccess" })}
            </Button>
          ) : null}
        </div>
      ) : null}

      {lastImportResult ? (
        <div
          data-testid="browser-import-summary"
          className="text-ui-base text-foreground-subtle"
        >
          {formatImportSummary(lastImportResult, intl.formatMessage)}
        </div>
      ) : null}
    </div>
  );
}
