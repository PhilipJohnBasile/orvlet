// Settings → Appearance → Conversation → Reasoning (specs/transcript-views.md, "Reasoning display").
import { useCallback } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  REASONING_DISPLAYS,
  isReasoningDisplay,
  reasoningDisplaySettingsPatch,
  resolveReasoningDisplaySetting,
} from "@/v4/reasoningDisplay.js";

export function ReasoningDisplayRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const value = resolveReasoningDisplaySetting(settings);
  const label = intl.formatMessage({ id: "reasoningDisplay.settings.label" });
  const handleChange = useCallback(
    (next: string) => {
      if (!isReasoningDisplay(next)) return;
      void update(reasoningDisplaySettingsPatch(next)).catch((error: unknown) => {
        logger.error("[reasoning-display] saving the setting failed", { error: String(error) });
        toast(intl.formatMessage({ id: "reasoningDisplay.settings.saveFailed" }), { variant: "warning" });
      });
    },
    [intl, update],
  );
  return (
    <SettingsRow
      label={label}
      description={intl.formatMessage({ id: "reasoningDisplay.settings.description" })}
      control={
        <Select value={value} onValueChange={handleChange}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label={label}
            data-testid="settings-reasoning-display"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REASONING_DISPLAYS.map((display) => (
              <SelectItem key={display} value={display}>
                {intl.formatMessage({ id: `reasoningDisplay.option.${display}` })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}
