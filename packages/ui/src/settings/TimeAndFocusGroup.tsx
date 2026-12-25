// Settings → General → Time and focus: break reminders and app-wide quiet hours
// (specs/time-and-focus.md). Both are off by default; Main owns the timers.
import { useCallback } from "react";
import {
  normalizeTimeAndFocus,
  type TimeAndFocusPreferences,
} from "@orvlet/shared/time-and-focus";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function TimeAndFocusGroup() {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { settings, update } = useSettings();
  const preferences = normalizeTimeAndFocus(settings?.timeAndFocus);

  const save = useCallback(
    (next: TimeAndFocusPreferences) => {
      void update({ timeAndFocus: next }).catch((error: unknown) =>
        logger.warn("[time-and-focus] could not save preferences", error),
      );
    },
    [update],
  );
  const setBreaks = (patch: Partial<TimeAndFocusPreferences["breakReminders"]>) =>
    save({ ...preferences, breakReminders: { ...preferences.breakReminders, ...patch } });
  const setQuiet = (patch: Partial<TimeAndFocusPreferences["quietHours"]>) =>
    save({ ...preferences, quietHours: { ...preferences.quietHours, ...patch } });
  const minutes = (value: string, min: number, max: number, fallback: number) => {
    const parsed = Math.round(Number(value));
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
  };

  return (
    <SettingsSubsection title={t("settings.timeAndFocus.title")} description={t("settings.timeAndFocus.description")}>
      <SwitchRow
        label={t("settings.timeAndFocus.breaks")}
        description={t("settings.timeAndFocus.breaksDescription")}
        checked={preferences.breakReminders.enabled}
        testId="settings-time-focus-breaks"
        onChange={(enabled) => setBreaks({ enabled })}
      />
      <SettingsRow
        label={t("settings.timeAndFocus.activeMinutes")}
        control={
          <Input
            type="number"
            min={15}
            max={240}
            className="w-24"
            aria-label={t("settings.timeAndFocus.activeMinutes")}
            data-testid="settings-time-focus-active-minutes"
            disabled={!preferences.breakReminders.enabled}
            defaultValue={preferences.breakReminders.activeMinutes}
            onBlur={(event) =>
              setBreaks({
                activeMinutes: minutes(event.currentTarget.value, 15, 240, preferences.breakReminders.activeMinutes),
              })
            }
          />
        }
      />
      <SwitchRow
        label={t("settings.timeAndFocus.quietHours")}
        description={t("settings.timeAndFocus.quietHoursDescription")}
        checked={preferences.quietHours.enabled}
        testId="settings-time-focus-quiet-hours"
        onChange={(enabled) => setQuiet({ enabled })}
      />
      <SettingsRow
        label={t("settings.timeAndFocus.quietHoursWindow")}
        control={
          <div className="flex items-center gap-2">
            <Input
              type="time"
              className="w-32"
              aria-label={t("settings.timeAndFocus.quietStart")}
              data-testid="settings-time-focus-quiet-start"
              disabled={!preferences.quietHours.enabled}
              value={preferences.quietHours.start}
              onChange={(event) => {
                if (/^\d\d:\d\d$/u.test(event.currentTarget.value)) setQuiet({ start: event.currentTarget.value });
              }}
            />
            <span className="text-ui-base text-foreground-subtle">–</span>
            <Input
              type="time"
              className="w-32"
              aria-label={t("settings.timeAndFocus.quietEnd")}
              data-testid="settings-time-focus-quiet-end"
              disabled={!preferences.quietHours.enabled}
              value={preferences.quietHours.end}
              onChange={(event) => {
                if (/^\d\d:\d\d$/u.test(event.currentTarget.value)) setQuiet({ end: event.currentTarget.value });
              }}
            />
          </div>
        }
        detail={
          <div className="flex flex-wrap gap-1" role="group" aria-label={t("settings.timeAndFocus.quietDays")}>
            {DAY_LABELS.map((day, index) => {
              const on = preferences.quietHours.days.includes(index);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={on}
                  disabled={!preferences.quietHours.enabled}
                  className={`rounded-full border px-2 py-0.5 text-ui-sm ${on ? "border-primary bg-primary/10 text-foreground" : "border-border text-foreground-subtle"}`}
                  onClick={() =>
                    setQuiet({
                      days: on
                        ? preferences.quietHours.days.filter((value) => value !== index)
                        : [...preferences.quietHours.days, index].sort((a, b) => a - b),
                    })
                  }
                >
                  {day}
                </button>
              );
            })}
          </div>
        }
      />
    </SettingsSubsection>
  );
}
