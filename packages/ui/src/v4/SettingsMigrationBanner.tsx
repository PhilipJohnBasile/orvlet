import { memo, useCallback, useState } from "react";
import { ChevronRight, XIcon } from "lucide-react";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { Button } from "@/components/ui/button.js";
import {
  SETTINGS_MIGRATION_BANNER_ITEMS,
  shouldShowSettingsMigrationBanner,
} from "@/v4/settingsMigrationBannerModel.js";

/** One-time notice, dismissible forever, explaining where settings moved (P6-2). */
export const SettingsMigrationBanner = memo(function SettingsMigrationBanner() {
  const { settings } = useSettings();
  const { settingService } = useServices();
  const [hidden, setHidden] = useState(false);
  // Collapsed by default (specs/feature-discoverability.md): the one-liner names the change and
  // the Settings index now carries the full map; details stay one click away until dismissed.
  const [expanded, setExpanded] = useState(false);
  const dismiss = useCallback(() => {
    setHidden(true);
    void Promise.resolve(settingService.update({ settingsMigrationBannerDismissed: true })).catch((error: unknown) => {
      logger.warn("Failed to store the settings banner dismissal", error);
    });
  }, [settingService]);

  if (hidden || !settings) return null;
  if (
    !shouldShowSettingsMigrationBanner({
      firstRunHandled: settings.settingsSyncFirstRunPromptHandled,
      dismissed: settings.settingsMigrationBannerDismissed,
    })
  ) {
    return null;
  }
  return (
    <section data-testid="settings-migration-banner" className="px-1 py-1 text-ui-sm text-foreground-subtle">
      <div className="flex items-start gap-1">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="settings-migration-banner-toggle"
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className={expanded ? "size-3.5 shrink-0 rotate-90 transition-transform" : "size-3.5 shrink-0 transition-transform"} aria-hidden="true" />
          Settings have moved
        </button>
        <button
          type="button"
          aria-label="Dismiss the settings notice"
          data-testid="settings-migration-banner-dismiss-quick"
          onClick={dismiss}
          className="shrink-0 rounded p-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {expanded ? (
        <>
          <ul className="mt-1 list-disc pl-4">
            {SETTINGS_MIGRATION_BANNER_ITEMS.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <Button type="button" size="sm" variant="outline" className="mt-2" data-testid="settings-migration-banner-dismiss" onClick={dismiss}>
            Got it
          </Button>
        </>
      ) : null}
    </section>
  );
});
