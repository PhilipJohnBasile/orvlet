// Settings → General → Transcript notices: the four independent notice toggles
// (specs/council-cpu-cli-proof-and-owner-preflight.md, #3401).
import { useCallback } from "react";
import {
  normalizeTranscriptNoticePreferences,
  TRANSCRIPT_NOTICE_PREFERENCE_KEYS,
  type TranscriptNoticePreferenceKey,
  type TranscriptNoticePreferences,
} from "@orvlet/shared/transcript-notice-preferences";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function TranscriptNoticePreferencesGroup() {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { settings, update } = useSettings();
  const preferences = normalizeTranscriptNoticePreferences(settings?.transcriptNoticePreferences);

  const save = useCallback(
    (next: TranscriptNoticePreferences) => {
      void update({ transcriptNoticePreferences: next }).catch((error: unknown) =>
        logger.warn("[transcript-notices] could not save transcript notice preferences", error),
      );
    },
    [update],
  );

  const setPreference = (key: TranscriptNoticePreferenceKey, enabled: boolean) =>
    save({ ...preferences, [key]: enabled });

  return (
    <SettingsSubsection
      title={t("settings.transcriptNotices.title")}
      description={t("settings.transcriptNotices.description")}
    >
      {TRANSCRIPT_NOTICE_PREFERENCE_KEYS.map((key) => (
        <SwitchRow
          key={key}
          label={t(`settings.transcriptNotices.${key}`)}
          description={t(`settings.transcriptNotices.${key}Description`)}
          checked={preferences[key]}
          onChange={(checked) => setPreference(key, checked)}
        />
      ))}
    </SettingsSubsection>
  );
}
