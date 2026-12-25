// Settings → Browser Use → "Site permissions" (specs/browser-use.md, "Site permissions").
import { useState } from "react";
import {
  BROWSER_SITE_PERMISSIONS,
  browserSiteOrigin,
  updateBrowserSitePermission,
  type BrowserSitePermission,
  type BrowserSitePermissionSetting,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const DEFAULT_VALUE = "default";

export function SitePermissionsSettingsGroup() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const [site, setSite] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sites = settings?.browserSitePermissions ?? {};
  const origins = Object.keys(sites).sort();
  const [added, setAdded] = useState<string[]>([]);
  const shown = [...new Set([...origins, ...added])];

  const save = (origin: string, permission: BrowserSitePermission, value: string) => {
    setError(null);
    const setting = value === DEFAULT_VALUE ? null : (value as BrowserSitePermissionSetting);
    void update({ browserSitePermissions: updateBrowserSitePermission(settings?.browserSitePermissions, origin, permission, setting) }).catch(
      (cause: unknown) => {
        logger.warn("[site-permissions] saving failed", { error: cause instanceof Error ? cause.message : String(cause) });
        setError(intl.formatMessage({ id: "settings.browser.sitePermissions.saveFailed" }));
      },
    );
  };
  const addOrigin = browserSiteOrigin(site.includes("://") ? site.trim() : `https://${site.trim()}`);

  return (
    <section className="space-y-3" data-testid="settings-browser-site-permissions">
      <h3 className="text-ui-lg font-semibold text-foreground">
        {intl.formatMessage({ id: "settings.browser.sitePermissions.section" })}
      </h3>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "settings.browser.sitePermissions.title" })}
          description={intl.formatMessage({ id: "settings.browser.sitePermissions.description" })}
          controlLayout="wide"
          control={
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!addOrigin) return;
                setAdded((current) => [...current, addOrigin]);
                setSite("");
              }}
            >
              <Input
                aria-label={intl.formatMessage({ id: "settings.browser.sitePermissions.siteLabel" })}
                placeholder="https://example.com"
                value={site}
                data-testid="site-permissions-origin"
                onChange={(event) => setSite(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={!addOrigin}>
                {intl.formatMessage({ id: "settings.browser.sitePermissions.add" })}
              </Button>
            </form>
          }
          detail={error ? <div className="text-ui-base text-destructive">{error}</div> : undefined}
        />
        {shown.map((origin) => (
          <SettingsRow
            key={origin}
            label={origin}
            control={null}
            detail={
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {BROWSER_SITE_PERMISSIONS.map((permission) => {
                  const label = intl.formatMessage({ id: `settings.browser.sitePermissions.permission.${permission}` });
                  return (
                    <label key={permission} className="flex items-center justify-between gap-2 text-ui-sm text-foreground">
                      <span className="min-w-0 truncate">{label}</span>
                      <Select value={sites[origin]?.[permission] ?? DEFAULT_VALUE} onValueChange={(value) => save(origin, permission, value)}>
                        <SelectTrigger aria-label={`${origin} ${label}`} className="w-32">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={DEFAULT_VALUE}>{intl.formatMessage({ id: "settings.browser.sitePermissions.default" })}</SelectItem>
                          <SelectItem value="allow">{intl.formatMessage({ id: "settings.browser.sitePermissions.allow" })}</SelectItem>
                          <SelectItem value="block">{intl.formatMessage({ id: "settings.browser.sitePermissions.block" })}</SelectItem>
                        </SelectContent>
                      </Select>
                    </label>
                  );
                })}
              </div>
            }
          />
        ))}
      </SettingsGroupCard>
    </section>
  );
}
