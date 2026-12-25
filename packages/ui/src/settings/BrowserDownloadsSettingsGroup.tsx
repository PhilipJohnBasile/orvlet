// Settings → Browser Use → "Downloads" (specs/browser-use.md, "Download history").
import { useCallback, useEffect, useState } from "react";
import type { BrowserDownloadEntry } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function BrowserDownloadsSettingsGroup() {
  const { intl } = useOrvletIntl();
  const downloads = useOptionalPlatform()?.browserDownloads;
  const [entries, setEntries] = useState<BrowserDownloadEntry[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(() => {
    if (!downloads) return;
    void downloads.list().then(setEntries, (error: unknown) => logger.warn("[browser-downloads] listing failed", error));
  }, [downloads]);
  useEffect(() => {
    refresh();
    return downloads?.onChanged(refresh);
  }, [downloads, refresh]);

  if (!downloads) return null;
  return (
    <section className="space-y-3" data-testid="settings-browser-downloads">
      <h3 className="text-ui-lg font-semibold text-foreground">{intl.formatMessage({ id: "settings.browser.downloads.section" })}</h3>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "settings.browser.downloads.title" })}
          description={intl.formatMessage({ id: "settings.browser.downloads.description" })}
          control={
            <Button type="button" size="sm" variant="outline" disabled={!entries?.length} onClick={() => void downloads.clear()}>
              {intl.formatMessage({ id: "settings.browser.downloads.clear" })}
            </Button>
          }
          detail={
            <div className="space-y-1">
              {notice ? <p className="text-ui-sm text-foreground-subtle">{notice}</p> : null}
              {entries && entries.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.browser.downloads.empty" })}</p>
              ) : null}
              <ul className="space-y-1" data-testid="settings-browser-downloads-list">
                {(entries ?? []).map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-3 text-ui-sm">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground" title={entry.url}>
                        {entry.fileName}
                      </span>
                      <span className="block truncate text-foreground-subtle">
                        {intl.formatMessage({ id: `settings.browser.downloads.state.${entry.state}` })}
                        {" · "}
                        {formatBytes(entry.state === "completed" ? entry.totalBytes || entry.receivedBytes : entry.receivedBytes)}
                        {" · "}
                        {new Date(entry.startedAt).toLocaleString()}
                        {entry.fromAgentTab ? ` · ${intl.formatMessage({ id: "settings.browser.downloads.fromAgent" })}` : ""}
                      </span>
                    </span>
                    {entry.state === "completed" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          void downloads.reveal(entry.id).then((shown) => {
                            setNotice(shown ? null : intl.formatMessage({ id: "settings.browser.downloads.missing" }));
                          })
                        }
                      >
                        {intl.formatMessage({ id: "settings.browser.downloads.reveal" })}
                      </Button>
                    ) : null}
                    <Button type="button" size="xs" variant="ghost" onClick={() => void downloads.remove(entry.id)}>
                      {intl.formatMessage({ id: "settings.browser.downloads.remove" })}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
