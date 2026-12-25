// Browser memory (specs/browser-memory.md): the settings group with the switch, per-site visibility,
// retention, and the remembered pages with Delete (one page, one site, everything).
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BROWSER_MEMORY_DEFAULT_RETENTION_DAYS,
  BROWSER_MEMORY_MAX_RETENTION_DAYS,
  BROWSER_MEMORY_MAX_SITES,
  normalizeBrowserMemorySite,
  type BrowserMemoryEntry,
  type BrowserMemoryStatus,
} from "@orvlet/shared/browser-memory";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const MAX_LISTED = 200;

export function BrowserMemorySettingsGroup() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const browserMemory = useOptionalPlatform()?.browserMemory;
  const [status, setStatus] = useState<BrowserMemoryStatus | null>(null);
  const [entries, setEntries] = useState<BrowserMemoryEntry[]>([]);
  const [newSite, setNewSite] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(() => {
    if (!browserMemory) return;
    void browserMemory.list().then(
      (next) => setEntries(next),
      () => setEntries([]),
    );
  }, [browserMemory]);

  useEffect(() => {
    if (!browserMemory) return;
    let cancelled = false;
    let received = false;
    const unsubscribe = browserMemory.onStatusChanged((next) => {
      if (cancelled) return;
      received = true;
      setStatus(next);
      reload();
    });
    void browserMemory.getStatus().then((next) => {
      if (!cancelled && !received) setStatus(next);
    }, () => undefined);
    reload();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [browserMemory, reload]);

  const visibleSites = useMemo(() => settings?.browserMemorySites ?? [], [settings?.browserMemorySites]);
  // Sites the user selected plus sites that still have remembered pages (shown hidden).
  const listedSites = useMemo(() => {
    const sites = [...visibleSites];
    for (const entry of entries) if (!sites.includes(entry.origin)) sites.push(entry.origin);
    return sites;
  }, [entries, visibleSites]);

  if (!browserMemory) return null;
  const save = (patch: Parameters<typeof update>[0]) =>
    void update(patch).catch((error: unknown) => {
      logger.warn("[browser-memory] saving settings failed", { error: error instanceof Error ? error.message : String(error) });
      setNotice(intl.formatMessage({ id: "browserMemory.saveFailed" }));
    });
  const setVisible = (site: string, visible: boolean) => {
    const next = visible ? [...visibleSites.filter((value) => value !== site), site] : visibleSites.filter((value) => value !== site);
    save({ browserMemorySites: next });
  };
  const addSite = () => {
    const site = normalizeBrowserMemorySite(newSite);
    if (!site || visibleSites.length >= BROWSER_MEMORY_MAX_SITES) {
      setNotice(intl.formatMessage({ id: "browserMemory.invalidSite" }));
      return;
    }
    setNotice(null);
    setNewSite("");
    if (!visibleSites.includes(site)) save({ browserMemorySites: [...visibleSites, site] });
  };
  const run = (action: () => Promise<unknown>) =>
    void action().then(reload, (error: unknown) => {
      logger.warn("[browser-memory] deleting failed", { error: error instanceof Error ? error.message : String(error) });
      setNotice(intl.formatMessage({ id: "browserMemory.deleteFailed" }));
    });
  const title = intl.formatMessage({ id: "browserMemory.title" });
  const newest = [...entries].sort((left, right) => right.visitedAt - left.visitedAt).slice(0, MAX_LISTED);

  return (
    <section className="space-y-3" data-testid="settings-browser-memory">
      <div className="text-ui-base font-medium text-foreground-subtle">{title}</div>
      <SettingsGroupCard>
        <SettingsRow
          label={title}
          description={intl.formatMessage({ id: "browserMemory.description" })}
          control={
            <Switch
              aria-label={title}
              data-testid="settings-browser-memory-enabled"
              checked={settings?.browserMemoryEnabled === true}
              disabled={!settings}
              onCheckedChange={(checked) => save({ browserMemoryEnabled: checked })}
            />
          }
          detail={
            <div className="text-ui-sm text-foreground-subtle" data-testid="settings-browser-memory-status">
              {status?.state === "on"
                ? intl.formatMessage({ id: "browserMemory.statusOn" }, { pages: String(status.entries), sites: String(status.sites) })
                : intl.formatMessage({ id: "browserMemory.statusOff" })}
              {notice ? <div className="text-destructive">{notice}</div> : null}
            </div>
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "browserMemory.retention" })}
          control={
            <Input
              type="number"
              min={1}
              max={BROWSER_MEMORY_MAX_RETENTION_DAYS}
              aria-label={intl.formatMessage({ id: "browserMemory.retention" })}
              data-testid="settings-browser-memory-retention"
              value={settings?.browserMemoryRetentionDays ?? BROWSER_MEMORY_DEFAULT_RETENTION_DAYS}
              onChange={(event) => {
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value) && value >= 1 && value <= BROWSER_MEMORY_MAX_RETENTION_DAYS) save({ browserMemoryRetentionDays: value });
              }}
            />
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "browserMemory.addSite" })}
          description={intl.formatMessage({ id: "browserMemory.addSiteDescription" })}
          controlLayout="wide"
          control={
            <div className="flex gap-2">
              <Input
                aria-label={intl.formatMessage({ id: "browserMemory.addSite" })}
                data-testid="settings-browser-memory-new-site"
                placeholder="docs.example.com"
                value={newSite}
                onChange={(event) => setNewSite(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addSite();
                }}
              />
              <Button variant="outline" size="sm" data-testid="settings-browser-memory-add-site" onClick={addSite}>
                {intl.formatMessage({ id: "browserMemory.add" })}
              </Button>
            </div>
          }
        />
        {listedSites.map((site) => (
          <SettingsRow
            key={site}
            label={site}
            description={intl.formatMessage(
              { id: "browserMemory.siteDescription" },
              { pages: String(entries.filter((entry) => entry.origin === site).length) },
            )}
            control={
              <div className="flex items-center gap-2">
                <Switch
                  aria-label={intl.formatMessage({ id: "browserMemory.siteVisible" }, { site })}
                  data-testid={`settings-browser-memory-site-${site}`}
                  checked={visibleSites.includes(site)}
                  disabled={!settings}
                  onCheckedChange={(checked) => setVisible(site, checked)}
                />
                <Button variant="ghost" size="sm" data-testid={`settings-browser-memory-delete-site-${site}`} onClick={() => run(() => browserMemory.deleteSite(site))}>
                  {intl.formatMessage({ id: "browserMemory.deleteSite" })}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsGroupCard>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "browserMemory.pages" })}
          description={intl.formatMessage({ id: "browserMemory.pagesDescription" })}
          control={
            <Button variant="outline" size="sm" data-testid="settings-browser-memory-clear" disabled={entries.length === 0} onClick={() => run(() => browserMemory.deleteAll())}>
              {intl.formatMessage({ id: "browserMemory.clearAll" })}
            </Button>
          }
        />
        {newest.map((entry) => (
          <SettingsRow
            key={entry.id}
            label={entry.title || entry.url}
            description={`${new Date(entry.visitedAt).toLocaleString()} · ${entry.url}`}
            control={
              <Button variant="ghost" size="sm" data-testid={`settings-browser-memory-delete-${entry.id}`} onClick={() => run(() => browserMemory.deleteEntry(entry.id))}>
                {intl.formatMessage({ id: "browserMemory.delete" })}
              </Button>
            }
          />
        ))}
      </SettingsGroupCard>
    </section>
  );
}
