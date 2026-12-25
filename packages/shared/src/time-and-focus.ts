/**
 * Time and focus: break reminders and app-wide quiet hours (specs/time-and-focus.md, ledger row
 * 1658). Pure rules shared by Main (which owns the clock, idle time and native notifications) and
 * the Settings page. No file system, process or DOM access; every timer is local.
 */
import { z } from "zod";

export const TIME_AND_FOCUS_VERSION = 1;

const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);

export interface TimeAndFocusPreferences {
  version: typeof TIME_AND_FOCUS_VERSION;
  breakReminders: {
    enabled: boolean;
    /** Continuous active minutes before a reminder (15–240). */
    activeMinutes: number;
    /** Idle minutes that end a stretch of activity (2–60). */
    idleResetMinutes: number;
  };
  quietHours: {
    enabled: boolean;
    /** Local wall-clock "HH:MM"; `end` before `start` spans midnight. */
    start: string;
    end: string;
    /** Days (0 = Sunday) on which a quiet period starts. */
    days: number[];
  };
}

export const DEFAULT_TIME_AND_FOCUS: TimeAndFocusPreferences = Object.freeze({
  version: TIME_AND_FOCUS_VERSION,
  breakReminders: Object.freeze({ enabled: false, activeMinutes: 60, idleResetMinutes: 5 }),
  quietHours: Object.freeze({ enabled: false, start: "22:00", end: "07:00", days: [0, 1, 2, 3, 4, 5, 6] }),
}) as TimeAndFocusPreferences;

const minutesSchema = (min: number, max: number) => z.number().int().min(min).max(max);
const daysSchema = z.array(z.number().int().min(0).max(6)).max(7);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldOr<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

/** Field by field: an invalid field takes its default and never resets the others. */
export function normalizeTimeAndFocus(value: unknown): TimeAndFocusPreferences {
  const raw = isRecord(value) ? value : {};
  const breaks = isRecord(raw.breakReminders) ? raw.breakReminders : {};
  const quiet = isRecord(raw.quietHours) ? raw.quietHours : {};
  const defaults = DEFAULT_TIME_AND_FOCUS;
  const days = fieldOr(daysSchema, quiet.days, defaults.quietHours.days);
  return {
    version: TIME_AND_FOCUS_VERSION,
    breakReminders: {
      enabled: fieldOr(z.boolean(), breaks.enabled, defaults.breakReminders.enabled),
      activeMinutes: fieldOr(minutesSchema(15, 240), breaks.activeMinutes, defaults.breakReminders.activeMinutes),
      idleResetMinutes: fieldOr(minutesSchema(2, 60), breaks.idleResetMinutes, defaults.breakReminders.idleResetMinutes),
    },
    quietHours: {
      enabled: fieldOr(z.boolean(), quiet.enabled, defaults.quietHours.enabled),
      start: fieldOr(clockTimeSchema, quiet.start, defaults.quietHours.start),
      end: fieldOr(clockTimeSchema, quiet.end, defaults.quietHours.end),
      days: [...new Set(days)].sort((a, b) => a - b),
    },
  };
}

/** Settings file schema: always yields a complete value. */
export const timeAndFocusSchema = z.unknown().transform((value) => normalizeTimeAndFocus(value));

/** Patch schema: a write must be complete and valid. */
export const timeAndFocusPatchSchema = z.strictObject({
  version: z.literal(TIME_AND_FOCUS_VERSION),
  breakReminders: z.strictObject({
    enabled: z.boolean(),
    activeMinutes: minutesSchema(15, 240),
    idleResetMinutes: minutesSchema(2, 60),
  }),
  quietHours: z.strictObject({
    enabled: z.boolean(),
    start: clockTimeSchema,
    end: clockTimeSchema,
    days: daysSchema,
  }),
});

function minutesOf(clock: string): number {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

/**
 * The quiet period containing `now`, as local-time instants, or null. A period starts on a listed
 * day at `start` and lasts until the next `end` (the next day when it spans midnight). Equal start
 * and end mean no period.
 */
export function currentQuietPeriod(
  preferences: TimeAndFocusPreferences,
  now: Date,
): { start: Date; end: Date } | null {
  const quiet = preferences.quietHours;
  if (!quiet.enabled || quiet.days.length === 0) return null;
  const startMinutes = minutesOf(quiet.start);
  const endMinutes = minutesOf(quiet.end);
  if (startMinutes === endMinutes) return null;
  const spansMidnight = endMinutes < startMinutes;
  // A period that contains `now` started today or (spanning midnight) yesterday.
  for (const dayOffset of [0, -1]) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, startMinutes);
    if (!quiet.days.includes(start.getDay())) continue;
    const end = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + (spansMidnight ? 1 : 0),
      0,
      endMinutes,
    );
    if (now >= start && now < end) return { start, end };
  }
  return null;
}

export function isWithinQuietHours(preferences: TimeAndFocusPreferences, now: Date): boolean {
  return currentQuietPeriod(preferences, now) !== null;
}

/**
 * How a task notification is delivered now. During quiet hours a finished or failed task is held
 * (no banner, no sound) until the period ends; an approval or question is shown only as the in-app
 * badge (no banner, no sound, no Dock bounce). Outside quiet hours everything is delivered.
 */
export function quietHoursDecision(
  preferences: TimeAndFocusPreferences,
  status: string,
  now: Date,
): { kind: "deliver" } | { kind: "hold"; until: Date } | { kind: "badge-only" } {
  const period = currentQuietPeriod(preferences, now);
  if (!period) return { kind: "deliver" };
  if (status === "permission_request" || status === "elicitation_request") return { kind: "badge-only" };
  return { kind: "hold", until: period.end };
}

/**
 * Break reminders: a stretch of continuous active use (Orvlet in front and the user not idle)
 * that reaches the configured minutes produces one reminder; idleness of at least the reset time,
 * or the reminder itself, starts a new stretch. Reminders wait while quiet hours are on.
 */
export function createBreakReminderTracker() {
  let stretchStart: number | null = null;
  return {
    observe(input: {
      now: Date;
      preferences: TimeAndFocusPreferences;
      /** Seconds since the last keyboard or pointer input on this Mac. */
      systemIdleSeconds: number;
      /** An Orvlet window is focused. */
      appActive: boolean;
    }): "remind" | null {
      const breaks = input.preferences.breakReminders;
      const now = input.now.getTime();
      if (!breaks.enabled) {
        stretchStart = null;
        return null;
      }
      if (input.systemIdleSeconds >= breaks.idleResetMinutes * 60 || !input.appActive) {
        if (input.systemIdleSeconds >= breaks.idleResetMinutes * 60) stretchStart = null;
        return null;
      }
      stretchStart ??= now - input.systemIdleSeconds * 1000;
      if (now - stretchStart < breaks.activeMinutes * 60_000) return null;
      if (isWithinQuietHours(input.preferences, input.now)) return null;
      stretchStart = now;
      return "remind";
    },
    /** Milliseconds of the current stretch (tests and diagnostics). */
    activeMs(now: Date): number {
      return stretchStart === null ? 0 : now.getTime() - stretchStart;
    },
  };
}
