const TASK_NOTIFICATION_ENABLED_STORAGE_KEY = "orvlet-notification-enabled";
const TASK_NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = "orvlet-notification-sound-enabled";

function readStoredBoolean(key: string, defaultValue: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    if (value == null) {
      return defaultValue;
    }

    return value !== "false";
  } catch {
    return defaultValue;
  }
}

function persistStoredBoolean(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // When localStorage is unavailable, silencing is ignored and the UI is preserved so the main process can keep working.
  }
}

export function isTaskNotificationEnabled(): boolean {
  return readStoredBoolean(TASK_NOTIFICATION_ENABLED_STORAGE_KEY, true);
}

export function isTaskNotificationSoundPreferenceEnabled(): boolean {
  return readStoredBoolean(TASK_NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, true);
}

export function isTaskNotificationSoundEnabled(): boolean {
  // Per-event sound switches live in `notificationPreferences`; the desktop main process asks for a
  // sound only when that event's switch is on (specs/tool-approvals.md). The master notification
  // switch still silences everything. The former single sound switch only seeds the per-event
  // switches once (see notificationPreferencesSeed.ts).
  return isTaskNotificationEnabled();
}

/** The former single sound switch, or null when it was never set. */
export function readLegacyTaskNotificationSoundPreference(): boolean | null {
  try {
    const value = localStorage.getItem(TASK_NOTIFICATION_SOUND_ENABLED_STORAGE_KEY);
    return value == null ? null : value !== "false";
  } catch {
    return null;
  }
}

export function persistTaskNotificationEnabled(enabled: boolean): void {
  persistStoredBoolean(TASK_NOTIFICATION_ENABLED_STORAGE_KEY, enabled);
}

export function persistTaskNotificationSoundEnabled(enabled: boolean): void {
  persistStoredBoolean(TASK_NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, enabled);
}
