// Settings → General → Recap when I return to a task (specs/session-recap.md). On by default.
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const LABEL = "Recap when I return to a task";

export function SessionRecapSettingsRow() {
  const { settings, update } = useSettings();
  return (
    <SettingsRow
      label={LABEL}
      description="When a task kept working while you were away, show a short summary of what happened since you last looked. /recap shows one at any time."
      control={
        <Switch
          aria-label={LABEL}
          checked={settings?.sessionRecapAuto !== false}
          data-testid="settings-session-recap-switch"
          onCheckedChange={(checked) => {
            void update({ sessionRecapAuto: checked }).catch((error: unknown) =>
              logger.warn("[settings] could not save the session recap setting", error),
            );
          }}
        />
      }
    />
  );
}
