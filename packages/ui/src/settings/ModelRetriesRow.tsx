// Settings → General → Retry failed model requests (row 2385, specs/model-request-retries.md).
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const LABEL = "Retry failed model requests";

export function ModelRetriesRow() {
  const { settings, update } = useSettings();
  return (
    <SettingsRow
      label={LABEL}
      description="When a model request fails with a temporary error, Orvlet waits and tries again, up to 10 times, and shows the retry status. Turn this off to make a single attempt and show the failure at once. Applies to agents started from now on."
      control={
        <Switch
          aria-label={LABEL}
          checked={settings?.modelRequestRetriesDisabled !== true}
          data-testid="settings-model-retries-switch"
          onCheckedChange={(checked) => {
            void update({ modelRequestRetriesDisabled: !checked }).catch((error: unknown) =>
              logger.warn("[settings] could not save the model retry setting", error),
            );
          }}
        />
      }
    />
  );
}
