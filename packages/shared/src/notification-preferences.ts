/**
 * Notification preferences and the attention routing rule (specs/tool-approvals.md,
 * "Notifications" and "Attention contract"). Shared by the desktop main process (which knows
 * window focus), the renderer (Settings) and any other local surface that reads attention state,
 * such as a macOS menu bar extra.
 *
 * This module is pure: no file system, process or DOM access.
 */
import { z } from "zod";
import { notificationSoundChoiceSchema, parseNotificationSoundChoice, type NotificationSoundChoice } from "./notification-sounds.js";

export const NOTIFICATION_PREFERENCES_VERSION = 1;

export const ATTENTION_EVENTS = ["taskFinished", "approvalNeeded", "question", "error"] as const;
export const attentionEventSchema = z.enum(ATTENTION_EVENTS);
export type AttentionEvent = z.infer<typeof attentionEventSchema>;

/** `background` = only while no Orvlet window is focused. */
export const NOTIFICATION_LEVELS = ["always", "background", "never"] as const;
export const notificationLevelSchema = z.enum(NOTIFICATION_LEVELS);
export type NotificationLevel = z.infer<typeof notificationLevelSchema>;

export interface NotificationPreferences {
  version: typeof NOTIFICATION_PREFERENCES_VERSION;
  levels: Record<AttentionEvent, NotificationLevel>;
  sounds: Record<AttentionEvent, boolean>;
  /**
   * Which sound each event plays (specs/app-ui-refresh-2026-10.md §12): Default, Classic, None, a
   * system sound or an imported audio file. `none` is the same as the event's sound switch off.
   */
  soundChoices: Record<AttentionEvent, NotificationSoundChoice>;
  /** macOS: bounce the Dock icon once for an approval or question shown in the background. */
  dockBounce: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = Object.freeze({
  version: NOTIFICATION_PREFERENCES_VERSION,
  levels: Object.freeze({
    taskFinished: "background",
    approvalNeeded: "background",
    question: "background",
    error: "background",
  }),
  sounds: Object.freeze({
    taskFinished: true,
    approvalNeeded: true,
    question: true,
    error: true,
  }),
  soundChoices: Object.freeze({
    taskFinished: "default",
    approvalNeeded: "default",
    question: "default",
    error: "default",
  }),
  dockBounce: true,
}) as NotificationPreferences;

/** Events that ask the user to act, so they may bounce the Dock icon. */
const ATTENTION_REQUIRING_EVENTS: ReadonlySet<AttentionEvent> = new Set([
  "approvalNeeded",
  "question",
]);

function fieldOr<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads stored preferences field by field: an invalid or missing field takes its default and never
 * invalidates the others.
 */
export function normalizeNotificationPreferences(value: unknown): NotificationPreferences {
  const raw = isRecord(value) ? value : {};
  const rawLevels = isRecord(raw.levels) ? raw.levels : {};
  const rawSounds = isRecord(raw.sounds) ? raw.sounds : {};
  const rawSoundChoices = isRecord(raw.soundChoices) ? raw.soundChoices : {};
  const levels = {} as Record<AttentionEvent, NotificationLevel>;
  const sounds = {} as Record<AttentionEvent, boolean>;
  const soundChoices = {} as Record<AttentionEvent, NotificationSoundChoice>;
  for (const event of ATTENTION_EVENTS) {
    levels[event] = fieldOr(
      notificationLevelSchema,
      rawLevels[event],
      DEFAULT_NOTIFICATION_PREFERENCES.levels[event],
    );
    sounds[event] = fieldOr(z.boolean(), rawSounds[event], DEFAULT_NOTIFICATION_PREFERENCES.sounds[event]);
    // A choice that is not valid (an old build's value, a removed file name) reads as Default.
    soundChoices[event] = parseNotificationSoundChoice(rawSoundChoices[event]);
  }
  return {
    version: NOTIFICATION_PREFERENCES_VERSION,
    levels,
    sounds,
    soundChoices,
    dockBounce: fieldOr(z.boolean(), raw.dockBounce, DEFAULT_NOTIFICATION_PREFERENCES.dockBounce),
  };
}

/** Settings file schema: always yields a complete value, never fails. */
export const notificationPreferencesSchema = z
  .unknown()
  .transform((value) => normalizeNotificationPreferences(value));

/** Patch schema: a write must be complete and valid. */
export const notificationPreferencesPatchSchema = z.strictObject({
  version: z.literal(NOTIFICATION_PREFERENCES_VERSION),
  levels: z.strictObject({
    taskFinished: notificationLevelSchema,
    approvalNeeded: notificationLevelSchema,
    question: notificationLevelSchema,
    error: notificationLevelSchema,
  }),
  sounds: z.strictObject({
    taskFinished: z.boolean(),
    approvalNeeded: z.boolean(),
    question: z.boolean(),
    error: z.boolean(),
  }),
  // Optional so a writer that predates the field still validates; normalization fills Default.
  soundChoices: z
    .strictObject({
      taskFinished: notificationSoundChoiceSchema,
      approvalNeeded: notificationSoundChoiceSchema,
      question: notificationSoundChoiceSchema,
      error: notificationSoundChoiceSchema,
    })
    .optional(),
  dockBounce: z.boolean(),
});

/**
 * One-time seed for profiles without stored preferences: the former single sound switch becomes
 * the default of all four sound switches.
 */
export function seedNotificationPreferencesFromLegacy(input: {
  legacySoundEnabled: boolean | null;
}): NotificationPreferences {
  const sound = input.legacySoundEnabled ?? true;
  return {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels },
    sounds: { taskFinished: sound, approvalNeeded: sound, question: sound, error: sound },
    soundChoices: { ...DEFAULT_NOTIFICATION_PREFERENCES.soundChoices },
  };
}

/**
 * Maps a task notification status to its event. Other statuses (such as the retired
 * `feedback_update`) return null; callers treat them as background-only with sound.
 */
export function attentionEventForNotificationStatus(status: string): AttentionEvent | null {
  switch (status) {
    case "completed":
      return "taskFinished";
    case "failed":
      return "error";
    case "permission_request":
      return "approvalNeeded";
    case "elicitation_request":
      return "question";
    default:
      return null;
  }
}

export interface AttentionDelivery {
  /** Show a system notification. */
  show: boolean;
  /** Play the notification sound (only together with a shown notification). */
  sound: boolean;
  /** Bounce the Dock icon once (macOS; callers on other platforms ignore it). */
  bounce: boolean;
}

/** The only routing rule for task notifications. */
export function resolveAttentionDelivery(
  preferences: NotificationPreferences,
  event: AttentionEvent | null,
  appFocused: boolean,
): AttentionDelivery {
  if (event === null) {
    return { show: !appFocused, sound: !appFocused, bounce: false };
  }
  const level = preferences.levels[event];
  const show = level === "always" || (level === "background" && !appFocused);
  return {
    show,
    sound: show && preferences.sounds[event] && preferences.soundChoices[event] !== "none",
    bounce: show && !appFocused && preferences.dockBounce && ATTENTION_REQUIRING_EVENTS.has(event),
  };
}

/**
 * The sound an event plays when its sound is on (specs/app-ui-refresh-2026-10.md §12). An event
 * without a known status (the retired `feedback_update`) plays the default sound.
 */
export function resolveNotificationSoundChoice(
  preferences: NotificationPreferences,
  event: AttentionEvent | null,
): NotificationSoundChoice {
  return event === null ? "default" : preferences.soundChoices[event];
}
