// Settings → Browser → "History": search, remove and clear browsing history by time range
// (specs/browser-pane-refresh-2026-10.md, row 1800).
import { useMemo, useState } from "react";
import { BROWSER_HISTORY_RANGES, lastVisitedAt, searchBrowserHistory } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useBrowserHistory } from "@/browser-use/useBrowserHistory.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/** Rows shown at once; the search narrows the rest. */
const VISIBLE_ROWS = 100;

export function BrowserHistorySettingsGroup() {
  const { intl } = useOrvletIntl();
  const history = useOptionalPlatform()?.browserHistory;
  const entries = useBrowserHistory();
  const [query, setQuery] = useState("");
  const matches = useMemo(() => (entries ? searchBrowserHistory(entries, query) : []), [entries, query]);
  if (!history) return null;
  return (
    <section className="space-y-3" data-testid="settings-browser-history">
      <h3 className="text-ui-lg font-semibold text-foreground">{intl.formatMessage({ id: "settings.browser.history.section" })}</h3>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "settings.browser.history.title" })}
          description={intl.formatMessage({ id: "settings.browser.history.description" })}
          control={
            <Input
              type="search"
              size="sm"
              value={query}
              data-testid="settings-browser-history-search"
              aria-label={intl.formatMessage({ id: "settings.browser.history.search" })}
              placeholder={intl.formatMessage({ id: "settings.browser.history.search" })}
              onChange={(event) => setQuery(event.target.value)}
            />
          }
          detail={
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1" data-testid="settings-browser-history-ranges">
                <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.browser.history.clearLabel" })}</span>
                {BROWSER_HISTORY_RANGES.map((range) => (
                  <Button
                    key={range}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!entries?.length}
                    data-testid={`settings-browser-history-clear-${range}`}
                    onClick={() => void history.clearRange(range)}
                  >
                    {intl.formatMessage({ id: `settings.browser.history.range.${range}` })}
                  </Button>
                ))}
              </div>
              {entries && entries.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.browser.history.empty" })}</p>
              ) : entries && matches.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.browser.history.noMatch" })}</p>
              ) : null}
              <ul className="space-y-1" data-testid="settings-browser-history-list">
                {matches.slice(0, VISIBLE_ROWS).map((entry) => (
                  <li key={entry.url} className="flex items-center justify-between gap-3 text-ui-sm">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground" title={entry.url}>
                        {entry.title || entry.url}
                      </span>
                      <span className="block truncate text-foreground-subtle">
                        {entry.url}
                        {" · "}
                        {new Date(lastVisitedAt(entry)).toLocaleString()}
                      </span>
                    </span>
                    <Button type="button" size="xs" variant="ghost" onClick={() => void history.remove(entry.url)}>
                      {intl.formatMessage({ id: "settings.browser.history.remove" })}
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
