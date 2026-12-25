// The off switch of the automatic update check (specs/manual-in-app-updates.md, "Automatic check"):
// on unless the user turned it off. Turning it off stops every automatic request at once. An
// administrator may lock it off (specs/managed-policy.md); the row then says so and cannot change.
import { useEffect, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export const TID_AUTOMATIC_UPDATE_CHECK = "settings-automatic-update-check";

export function AutomaticUpdateCheckRow() {
  const { settings, update } = useSettings();
  const { settingService } = useServices();
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void settingService.getManagedSettings().then(
      (managed) => {
        if (!cancelled) setLocked(Object.keys(managed ?? {}).includes("automaticUpdateCheckEnabled"));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [settingService]);
  return (
    <SwitchRow
      label="Check for updates automatically"
      description={`About a minute after launch and then at most once a day, Orvlet asks the signed release feed whether a newer release exists. Only the app version is used; nothing is downloaded or installed until you choose. Work offline pauses it.${locked ? " Set by your administrator." : ""}`}
      checked={settings?.automaticUpdateCheckEnabled !== false}
      disabled={locked}
      testId={TID_AUTOMATIC_UPDATE_CHECK}
      onChange={async (enabled) => {
        try {
          await update({ automaticUpdateCheckEnabled: enabled });
        } catch (error) {
          logger.warn("[updates] saving the automatic check switch failed", error);
        }
      }}
    />
  );
}
