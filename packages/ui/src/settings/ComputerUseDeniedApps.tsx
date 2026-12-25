import { useState } from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { normalizeComputerUseApp } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

/** Settings → Computer Use → Denied apps (specs/computer-use.md; row 1784). */
export function ComputerUseDeniedApps() {
  const { settings, update } = useSettings();
  const deniedApps = settings?.computerUseDeniedApps ?? [];
  const [draftDeniedApp, setDraftDeniedApp] = useState("");

  const saveSettings = async (patch: { computerUseDeniedApps: string[] }) => {
    try {
      await update(patch);
    } catch (error) {
      logger.warn("[computer-use] settings update failed", error);
      toast("Could not save the Computer Use setting.", { variant: "warning" });
    }
  };

  const addDeniedApp = async () => {
    const app = draftDeniedApp.trim();
    if (!app) return;
    if (deniedApps.some((entry) => normalizeComputerUseApp(entry) === normalizeComputerUseApp(app))) {
      setDraftDeniedApp("");
      return;
    }
    await saveSettings({ computerUseDeniedApps: [...deniedApps, app] });
    setDraftDeniedApp("");
  };

  return (
      <SettingsSubsection
          title="Denied apps"
          description="Apps listed here are never looked at or controlled: any Computer Use action on them is rejected without asking, and an app listed here stays denied even when it is also an allowed or read-only app. Browsers and trading apps are always view-only, and terminals and code editors click-only, whatever you list."
        >
          {deniedApps.length === 0 ? (
            <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-computer-use-denied-empty">
              No apps are denied.
            </p>
          ) : (
            deniedApps.map((app) => (
              <div
                key={app}
                className="flex items-center justify-between gap-4 border-t border-border px-4 py-2 first:border-t-0"
                data-testid="settings-computer-use-denied-app"
              >
                <span className="truncate text-ui-base text-foreground">{app}</span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove ${app} from denied apps`}
                  onClick={() => void saveSettings({ computerUseDeniedApps: deniedApps.filter((entry) => entry !== app) })}
                >
                  <XIcon />
                </Button>
              </div>
            ))
          )}
          <form
            className="flex items-center gap-2 border-t border-border px-4 py-3"
            onSubmit={(event) => {
              event.preventDefault();
              void addDeniedApp();
            }}
          >
            <Input
              value={draftDeniedApp}
              placeholder="App name or bundle id, e.g. Photos"
              aria-label="App to deny"
              data-testid="settings-computer-use-denied-app-input"
              onChange={(event) => setDraftDeniedApp(event.target.value)}
            />
            <Button type="submit" size="lg" variant="outline" disabled={!draftDeniedApp.trim()}>
              <PlusIcon className="size-4" />
              Add
            </Button>
          </form>
        </SettingsSubsection>
  );
}
