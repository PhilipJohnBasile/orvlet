/**
 * Notification sound choices (specs/app-ui-refresh-2026-10.md §12, ledger row 1843; extends
 * specs/tool-approvals.md "Notifications"). A choice is one of the bundled sounds (`default`,
 * `classic`), `none`, a macOS system sound (`system:<Name>`) or an audio file the user imported
 * (`file:<id>.<ext>`). Pure: no file system, process or DOM access.
 */
import { z } from "zod";

export const BUNDLED_NOTIFICATION_SOUNDS = ["default", "classic"] as const;
export type BundledNotificationSound = (typeof BUNDLED_NOTIFICATION_SOUNDS)[number];

export type NotificationSoundChoice = "default" | "classic" | "none" | `system:${string}` | `file:${string}`;

/** System sound names are file names without extension (for example `Glass`, `Sosumi`). */
export const SYSTEM_SOUND_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/u;
/** Formats the system player (macOS `afplay`) plays. */
export const IMPORTED_SOUND_EXTENSIONS = ["wav", "mp3", "m4a", "aiff", "aif", "caf", "aac"] as const;
/** An imported file is stored under a generated id, never under the user's file name. */
export const IMPORTED_SOUND_FILE_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:wav|mp3|m4a|aiff|aif|caf|aac)$/u;
export const IMPORTED_SOUND_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORTED_SOUND_MAX_COUNT = 10;

export function isNotificationSoundChoice(value: unknown): value is NotificationSoundChoice {
  if (typeof value !== "string") return false;
  if (value === "default" || value === "classic" || value === "none") return true;
  if (value.startsWith("system:")) return SYSTEM_SOUND_NAME_PATTERN.test(value.slice("system:".length));
  if (value.startsWith("file:")) return IMPORTED_SOUND_FILE_PATTERN.test(value.slice("file:".length));
  return false;
}

/** A stored value that is not a valid choice reads as `default`. */
export function parseNotificationSoundChoice(value: unknown): NotificationSoundChoice {
  return isNotificationSoundChoice(value) ? value : "default";
}

export const notificationSoundChoiceSchema = z.custom<NotificationSoundChoice>(isNotificationSoundChoice, {
  message: "Not a notification sound.",
});

/** `bundled` plays in the renderer; `native` is a file the system player plays; `none` is silent. */
export type NotificationSoundPlan =
  | { kind: "bundled"; sound: BundledNotificationSound }
  | { kind: "system"; name: string }
  | { kind: "file"; fileName: string }
  | { kind: "none" };

export function planNotificationSound(choice: NotificationSoundChoice): NotificationSoundPlan {
  if (choice === "none") return { kind: "none" };
  if (choice === "default" || choice === "classic") return { kind: "bundled", sound: choice };
  if (choice.startsWith("system:")) return { kind: "system", name: choice.slice("system:".length) };
  return { kind: "file", fileName: choice.slice("file:".length) };
}

export interface NotificationSoundOption {
  choice: NotificationSoundChoice;
  /** Shown in Settings: the system sound's name or the imported file's original name. */
  label: string;
}

/** Renderer to Main requests of Settings → Notifications (one channel, one validated union). */
export const notificationSoundRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("import"), path: z.string().min(1).max(4096) }),
  z.strictObject({ op: z.literal("remove"), choice: notificationSoundChoiceSchema }),
  z.strictObject({ op: z.literal("preview"), choice: notificationSoundChoiceSchema }),
]);
export type NotificationSoundRequest = z.infer<typeof notificationSoundRequestSchema>;

export type NotificationSoundResponse =
  | {
      ok: true;
      system: NotificationSoundOption[];
      imported: NotificationSoundOption[];
      /** The choice an import produced. */
      imported_choice?: NotificationSoundChoice;
      /** Main played a native choice itself; the renderer plays nothing for this request. */
      playedByMain?: boolean;
    }
  | { ok: false; error: string };

/** The message Preload posts to the renderer to play a bundled sound. */
export const TASK_NOTIFICATION_SOUND_MESSAGE = "orvlet:task-notification-sound";

export function parseTaskNotificationSoundMessage(data: unknown): BundledNotificationSound | null {
  if (data === TASK_NOTIFICATION_SOUND_MESSAGE) return "default";
  if (typeof data === "object" && data !== null) {
    const record = data as { channel?: unknown; sound?: unknown };
    if (record.channel === TASK_NOTIFICATION_SOUND_MESSAGE) {
      return record.sound === "classic" ? "classic" : "default";
    }
  }
  return null;
}
