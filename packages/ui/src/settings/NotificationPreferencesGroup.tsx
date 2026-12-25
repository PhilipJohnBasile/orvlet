// Settings → General → Notifications: per-event levels, sounds and Dock bounce
// (specs/tool-approvals.md, "Notifications").
import { useCallback } from "react";
import {
  ATTENTION_EVENTS,
  NOTIFICATION_LEVELS,
  type AttentionEvent,
  type NotificationLevel,
  type NotificationPreferences,
} from "@orvlet/shared/notification-preferences";
import type { NotificationSoundChoice } from "@orvlet/shared/notification-sounds";
import {
  TID_SETTINGS_NOTIFICATION_DOCK_BOUNCE_SWITCH,
  TID_SETTINGS_NOTIFICATION_LEVEL_SELECT,
  TID_SETTINGS_NOTIFICATION_SOUND_CHOICE,
  TID_SETTINGS_NOTIFICATION_SOUND_SWITCH,
  testId,
} from "@orvlet/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useNotificationSoundOptions } from "@/hooks/useNotificationSoundOptions.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveStoredNotificationPreferences } from "@/lib/notificationPreferencesSeed.js";
import { logger } from "@/logger.js";
import { NotificationSoundPicker } from "@/settings/NotificationSoundPicker.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function NotificationPreferencesGroup({
  enabled,
  onEnabledChange,
  disabled,
  isMacDesktop,
}: {
  /** Master Task notifications switch value (when rendered inside this group). */
  enabled?: boolean;
  onEnabledChange?: (enabled: boolean) => void;
  /** The master Task notifications switch is off. */
  disabled: boolean;
  isMacDesktop: boolean;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { settings, update } = useSettings();
  const preferences = resolveStoredNotificationPreferences(settings?.notificationPreferences);
  const soundOptions = useNotificationSoundOptions();

  const save = useCallback(
    (next: NotificationPreferences) => {
      void update({ notificationPreferences: next }).catch((error: unknown) =>
        logger.warn("[notifications] could not save notification preferences", error),
      );
    },
    [update],
  );

  const setLevel = (event: AttentionEvent, level: NotificationLevel) =>
    save({ ...preferences, levels: { ...preferences.levels, [event]: level } });
  const setSoundChoice = (event: AttentionEvent, choice: NotificationSoundChoice) =>
    save({ ...preferences, soundChoices: { ...preferences.soundChoices, [event]: choice } });
  const setSound = (event: AttentionEvent, enabled: boolean) =>
    save({ ...preferences, sounds: { ...preferences.sounds, [event]: enabled } });

  return (
    <SettingsSubsection
      title={t("settings.notifications.title")}
      description={t("settings.notifications.description")}
    >
      {enabled !== undefined && onEnabledChange ? (
        <SwitchRow
          label={t("settings.notification")}
          description={t("settings.notificationDescription")}
          checked={enabled}
          onChange={onEnabledChange}
        />
      ) : null}
      {ATTENTION_EVENTS.map((event) => {
        const label = t(`settings.notifications.event.${event}`);
        return (
          <SettingsRow
            key={event}
            label={label}
            description={t(`settings.notifications.event.${event}.description`)}
            detail={
              <div className="flex w-full max-w-md flex-col gap-2">
                <Select
                  value={preferences.levels[event]}
                  disabled={disabled}
                  onValueChange={(value) => setLevel(event, value as NotificationLevel)}
                >
                  <SelectTrigger
                    size="default"
                    aria-label={label}
                    className="w-full min-w-0 justify-between"
                    data-testid={testId(TID_SETTINGS_NOTIFICATION_LEVEL_SELECT, event)}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {NOTIFICATION_LEVELS.map((level) => (
                      <SelectItem key={level} value={level}>
                        {t(`settings.notifications.level.${level}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex shrink-0 items-center gap-2 text-ui-sm text-foreground-subtle">
                    <Switch
                      aria-label={intl.formatMessage(
                        { id: "settings.notifications.soundFor" },
                        { event: label },
                      )}
                      checked={preferences.sounds[event]}
                      disabled={disabled || preferences.levels[event] === "never"}
                      data-testid={testId(TID_SETTINGS_NOTIFICATION_SOUND_SWITCH, event)}
                      onCheckedChange={(checked) => setSound(event, checked)}
                    />
                    <span>{t("settings.notifications.sound")}</span>
                  </label>
                  <NotificationSoundPicker
                    eventLabel={label}
                    value={preferences.soundChoices[event]}
                    disabled={disabled || preferences.levels[event] === "never" || !preferences.sounds[event]}
                    testId={testId(TID_SETTINGS_NOTIFICATION_SOUND_CHOICE, event)}
                    options={soundOptions}
                    onChange={(choice) => setSoundChoice(event, choice)}
                  />
                </div>
              </div>
            }
            control={null}
          />
        );
      })}
      {isMacDesktop ? (
        <SwitchRow
          label={t("settings.notifications.dockBounce")}
          description={t("settings.notifications.dockBounceDescription")}
          checked={preferences.dockBounce}
          disabled={disabled}
          testId={TID_SETTINGS_NOTIFICATION_DOCK_BOUNCE_SWITCH}
          onChange={(checked) => save({ ...preferences, dockBounce: checked })}
        />
      ) : null}
    </SettingsSubsection>
  );
}
