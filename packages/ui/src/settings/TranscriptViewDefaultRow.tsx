// Settings → Appearance → Conversation → Default transcript view (specs/transcript-views.md).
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
import { TRANSCRIPT_VIEWS, isTranscriptView, normalizeTranscriptView } from "@/v4/transcriptViews.js";

export function TranscriptViewDefaultRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const value = normalizeTranscriptView(settings?.transcriptViewDefault);
  const label = intl.formatMessage({ id: "transcriptViews.settings.label" });
  const handleChange = useCallback(
    (next: string) => {
      if (!isTranscriptView(next)) return;
      void update({ transcriptViewDefault: next }).catch((error: unknown) => {
        logger.error("[transcript-views] saving the default view failed", { error: String(error) });
        toast(intl.formatMessage({ id: "transcriptViews.settings.saveFailed" }), { variant: "warning" });
      });
    },
    [intl, update],
  );
  return (
    <SettingsRow
      label={label}
      description={intl.formatMessage({ id: "transcriptViews.settings.description" })}
      control={
        <Select value={value} onValueChange={handleChange}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label={label}
            data-testid="settings-transcript-view-default"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TRANSCRIPT_VIEWS.map((view) => (
              <SelectItem key={view} value={view}>
                {intl.formatMessage({ id: `transcriptViews.view.${view}` })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}
