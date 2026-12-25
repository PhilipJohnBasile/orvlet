// Settings → Browser Use → "Open web links in" (specs/browser-use.md, "Opening links from conversations").
import { useState } from "react";
import { forgetBrowserLinkHost, type BrowserLinkRoutingMode } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { ExternalWebLinkRow } from "@/settings/ExternalWebLinkRow.js";

export function LinkRoutingSettingsGroup() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const [error, setError] = useState<string | null>(null);
  const mode: BrowserLinkRoutingMode = settings?.browserLinkRouting ?? "system";
  const hosts = Object.entries(settings?.browserLinkRoutingHosts ?? {});
  const label = intl.formatMessage({ id: "settings.browser.linkRouting.title" });

  const save = (patch: Parameters<typeof update>[0]) => {
    setError(null);
    void update(patch).catch((cause: unknown) => {
      logger.warn("[link-routing] saving the setting failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError(intl.formatMessage({ id: "settings.browser.linkRouting.saveFailed" }));
    });
  };

  return (
    <section className="space-y-3">
      <h3 className="text-ui-lg font-semibold text-foreground">
        {intl.formatMessage({ id: "settings.browser.linkRouting.section" })}
      </h3>
      <SettingsGroupCard>
        <SettingsRow
          label={label}
          description={intl.formatMessage({ id: "settings.browser.linkRouting.description" })}
          control={
            <Select
              value={mode}
              disabled={!settings}
              onValueChange={(value) => save({ browserLinkRouting: value as BrowserLinkRoutingMode })}
            >
              <SelectTrigger aria-label={label} data-testid="settings-browser-link-routing" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="system">
                  {intl.formatMessage({ id: "settings.browser.linkRouting.system" })}
                </SelectItem>
                <SelectItem value="built-in">
                  {intl.formatMessage({ id: "settings.browser.linkRouting.builtIn" })}
                </SelectItem>
              </SelectContent>
            </Select>
          }
          detail={
            error ? <div className="text-ui-base text-destructive">{error}</div> : undefined
          }
        />
        <ExternalWebLinkRow />
        {hosts.length > 0 ? (
          <SettingsRow
            label={intl.formatMessage({ id: "settings.browser.linkRouting.remembered" })}
            description={intl.formatMessage({ id: "settings.browser.linkRouting.rememberedDescription" })}
            control={null}
            detail={
              <ul className="space-y-1" data-testid="settings-browser-link-routing-hosts">
                {hosts.map(([host, choice]) => (
                  <li key={host} className="flex items-center justify-between gap-3 text-ui-base">
                    <span className="min-w-0 truncate text-foreground">{host}</span>
                    <span className="flex shrink-0 items-center gap-2 text-foreground-subtle">
                      {intl.formatMessage({
                        id: choice === "built-in" ? "settings.browser.linkRouting.choiceBuiltIn" : "settings.browser.linkRouting.choiceSystem",
                      })}
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={intl.formatMessage({ id: "settings.browser.linkRouting.forgetHost" }, { host })}
                        onClick={() =>
                          save({ browserLinkRoutingHosts: forgetBrowserLinkHost(settings?.browserLinkRoutingHosts, host) })
                        }
                      >
                        {intl.formatMessage({ id: "settings.browser.linkRouting.forget" })}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            }
          />
        ) : null}
      </SettingsGroupCard>
    </section>
  );
}
