// Settings → Memory → Recall relevant memories automatically (specs/memory-auto-recall.md).
// The setting lives in the local Host's settings, which answer every task's runtime preferences.
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_SETTINGS_MEMORY_AUTO_RECALL_SWITCH = "settings-memory-auto-recall-switch";

export function MemoryAutoRecallSettingsRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  // Absent means on (specs/memory-auto-recall.md, "Settings and protocol").
  const enabled = settings?.memoryAutoRecallEnabled !== false;
  const label = intl.formatMessage({ id: "settings.memory.autoRecall" });
  return (
    <SettingsRow
      label={label}
      description={intl.formatMessage({ id: "settings.memory.autoRecallDescription" })}
      control={
        <Switch
          aria-label={label}
          checked={enabled}
          data-testid={TID_SETTINGS_MEMORY_AUTO_RECALL_SWITCH}
          onCheckedChange={(checked) => {
            void update({ memoryAutoRecallEnabled: checked }).catch((error: unknown) =>
              logger.warn("[memory] could not save the automatic recall setting", error),
            );
          }}
        />
      }
    />
  );
}
