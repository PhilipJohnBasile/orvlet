// Settings → Browser Use → "Use shared profile in this project" (specs/browser-use.md, "Browser profiles").
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/** `projectKey` is `workspaceIdentity?.trim() || workspacePath` of the active project. */
export function SharedBrowserProfileGroup({ projectKey }: { projectKey: string | null }) {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const { settingService } = useServices();
  const key = projectKey?.trim();
  const owner = useMemo(() => ({ key, settingService }), [key, settingService]);
  const [error, setError] = useState<{ owner: typeof owner; message: string } | null>(null);
  const lifetime = useRef<{ owner: typeof owner; request: number } | null>(null);
  useLayoutEffect(() => {
    const current = { owner, request: 0 };
    lifetime.current = current;
    return () => {
      if (lifetime.current === current) lifetime.current = null;
    };
  }, [owner]);
  if (!key) return null;
  const projects = settings?.embeddedBrowserSharedProfileProjects ?? [];
  const shared = projects.includes(key);
  const title = intl.formatMessage({ id: "settings.browser.profiles.sharedTitle" });

  return (
    <section className="space-y-3">
      <h3 className="text-ui-lg font-semibold text-foreground">
        {intl.formatMessage({ id: "settings.browser.profiles.section" })}
      </h3>
      <SettingsGroupCard>
        <SettingsRow
          label={title}
          description={intl.formatMessage({ id: "settings.browser.profiles.sharedDescription" })}
          control={
            <Switch
              aria-label={title}
              data-testid="settings-browser-shared-profile"
              checked={shared}
              disabled={!settings}
              onCheckedChange={(checked) => {
                const current = lifetime.current;
                if (!current || current.owner !== owner) return;
                const request = ++current.request;
                setError(null);
                const next = checked
                  ? [...projects.filter((project) => project !== key), key]
                  : projects.filter((project) => project !== key);
                void update({ embeddedBrowserSharedProfileProjects: next }).catch(
                  (cause: unknown) => {
                    if (lifetime.current !== current || current.request !== request) return;
                    logger.warn("[browser-profiles] saving the shared-profile setting failed", {
                      error: cause instanceof Error ? cause.message : String(cause),
                    });
                    setError({ owner, message: intl.formatMessage({ id: "settings.browser.profiles.saveFailed" }) });
                  },
                );
              }}
            />
          }
          detail={
            <div className="break-all text-ui-base text-foreground-subtle">
              {(error?.owner === owner ? error.message : null) ??
                intl.formatMessage(
                  { id: "settings.browser.profiles.sharedProject" },
                  { project: key },
                )}
            </div>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
