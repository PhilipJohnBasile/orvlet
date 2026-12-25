import {
  normalizeNotificationPreferences,
  seedNotificationPreferencesFromLegacy,
  type NotificationPreferences,
} from "@orvlet/shared/notification-preferences";
import { readLegacyTaskNotificationSoundPreference } from "@/lib/taskNotificationPreferences.js";

/**
 * The preferences to show and edit: the stored value, or (before anything is stored) the defaults
 * seeded from the former single sound switch (specs/settings-structure.md).
 */
export function resolveStoredNotificationPreferences(
  stored: unknown,
  legacySoundEnabled: boolean | null = readLegacyTaskNotificationSoundPreference(),
): NotificationPreferences {
  return stored === undefined
    ? seedNotificationPreferencesFromLegacy({ legacySoundEnabled })
    : normalizeNotificationPreferences(stored);
}

/**
 * Whether the seed must be written once: only when nothing is stored and the old sound switch was
 * explicitly turned off (the defaults already match an untouched or enabled switch, so nothing is
 * written for them).
 */
export function planNotificationPreferencesSeed(input: {
  stored: unknown;
  legacySoundEnabled: boolean | null;
}): NotificationPreferences | null {
  if (input.stored !== undefined || input.legacySoundEnabled !== false) return null;
  return seedNotificationPreferencesFromLegacy({ legacySoundEnabled: false });
}
