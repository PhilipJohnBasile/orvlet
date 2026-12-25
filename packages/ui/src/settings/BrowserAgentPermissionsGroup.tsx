import { useState } from "react";
import {
  BROWSER_AGENT_ACTIONS,
  BROWSER_AGENT_ACTION_LABELS,
  BROWSER_AGENT_SETTINGS,
  BROWSER_AGENT_SETTING_LABELS,
  browserAgentSiteKey,
  removeBrowserAgentSite,
  updateBrowserAgentSite,
  type BrowserAgentAction,
  type BrowserAgentPermissions,
  type BrowserAgentSetting,
} from "@orvlet/shared/browser-agent-permissions";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useBrowserAgentPermissions } from "@/hooks/useBrowserAgentPermissions.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Settings → Browser → Agent browser permissions (specs/browser-use.md, "Agent browser
 * permissions"; row 1806): defaults and per-site exceptions, separately for Browse, Download and
 * Upload. Removing a site's exception restores the defaults.
 */

const DESCRIPTIONS: Record<BrowserAgentAction, string> = {
  browse: "Open and use pages. Requires approval follows the task's approvals; Always allow runs browser-only steps on the site without asking.",
  download: "Save files from a page. Requires approval asks for each download (not in Full access); Block never downloads.",
  upload: "Send a file from this Mac to a page. Requires approval asks for each upload (not in Full access); Block never uploads.",
};

function SettingSelect({
  label,
  value,
  onChange,
  disabled,
  testId,
  inherit,
}: {
  label: string;
  value: BrowserAgentSetting | "default";
  onChange: (value: BrowserAgentSetting | "default") => void;
  disabled: boolean;
  testId: string;
  inherit?: string;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as BrowserAgentSetting | "default")}>
      <SelectTrigger aria-label={label} className="w-44" data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {inherit ? <SelectItem value="default">{inherit}</SelectItem> : null}
        {BROWSER_AGENT_SETTINGS.map((setting) => (
          <SelectItem key={setting} value={setting} data-testid={`${testId}-${setting}`}>
            {BROWSER_AGENT_SETTING_LABELS[setting]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function BrowserAgentPermissionsGroup() {
  const state = useBrowserAgentPermissions();
  const [saving, setSaving] = useState(false);
  const [site, setSite] = useState("");
  if (state.unavailable) return null;
  const view = state.view;
  const permissions = view?.permissions;
  const disabled = saving || !permissions || Boolean(view?.error);
  const siteKey = browserAgentSiteKey(site);

  const save = async (next: BrowserAgentPermissions) => {
    setSaving(true);
    try {
      await state.save(next);
    } catch (error) {
      logger.warn("[browser-agent-permissions] saving failed", { error: error instanceof Error ? error.message : String(error) });
      toast(error instanceof Error ? error.message : "Could not save the browser permissions.", { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  const sites = Object.keys(permissions?.sites ?? {}).sort();
  return (
    <section className="space-y-3" data-testid="settings-browser-agent-permissions">
      <h3 className="text-ui-lg font-semibold text-foreground">Agent browser permissions</h3>
      <SettingsGroupCard>
        {view?.error ? (
          <p className="p-3 text-ui-base text-foreground" data-testid="browser-agent-permissions-error">
            {view.error}
          </p>
        ) : null}
        {BROWSER_AGENT_ACTIONS.map((action) => (
          <SettingsRow
            key={action}
            label={`${BROWSER_AGENT_ACTION_LABELS[action]} (default)`}
            description={DESCRIPTIONS[action]}
            control={
              <SettingSelect
                label={`${BROWSER_AGENT_ACTION_LABELS[action]} default`}
                value={permissions?.defaults[action] ?? "ask"}
                disabled={disabled}
                testId={`browser-agent-default-${action}`}
                onChange={(value) =>
                  permissions && value !== "default" && void save({ ...permissions, defaults: { ...permissions.defaults, [action]: value } })
                }
              />
            }
          />
        ))}
        <SettingsRow
          label="Sites with their own settings"
          description="A site covers its subdomains. Each action you leave on Default follows the defaults above."
          controlLayout="wide"
          control={
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!permissions || !siteKey || permissions.sites[siteKey]) return;
                // A new site starts with one exception equal to the default so it shows in the list;
                // choose another value to make it differ.
                void save(updateBrowserAgentSite(permissions, siteKey, "browse", permissions.defaults.browse));
                setSite("");
              }}
            >
              <Input
                aria-label="Site to add"
                placeholder="example.com"
                value={site}
                data-testid="browser-agent-site-input"
                onChange={(event) => setSite(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={disabled || !siteKey}>
                Add
              </Button>
            </form>
          }
        />
        {sites.map((name) => (
          <SettingsRow
            key={name}
            label={name}
            control={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                data-testid={`browser-agent-site-remove-${name}`}
                onClick={() => permissions && void save(removeBrowserAgentSite(permissions, name))}
              >
                Remove exception
              </Button>
            }
            detail={
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {BROWSER_AGENT_ACTIONS.map((action) => (
                  <label key={action} className="flex items-center justify-between gap-2 text-ui-sm text-foreground">
                    <span>{BROWSER_AGENT_ACTION_LABELS[action]}</span>
                    <SettingSelect
                      label={`${name} ${BROWSER_AGENT_ACTION_LABELS[action]}`}
                      value={permissions?.sites[name]?.[action] ?? "default"}
                      disabled={disabled}
                      testId={`browser-agent-site-${name}-${action}`}
                      inherit="Default"
                      onChange={(value) =>
                        permissions && void save(updateBrowserAgentSite(permissions, name, action, value === "default" ? null : value))
                      }
                    />
                  </label>
                ))}
              </div>
            }
          />
        ))}
      </SettingsGroupCard>
    </section>
  );
}
