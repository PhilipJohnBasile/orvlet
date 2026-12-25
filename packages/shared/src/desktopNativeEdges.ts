// Runtime-validated messages for the native desktop edges (specs/native-desktop-edges.md):
// actionable notifications, the task summary behind the Dock menu and the menu bar extra, and the
// Open at login state. Main renders what a renderer reports and relays the user's choice back to
// that renderer; it never owns task state.
import { z } from "zod";

/** Actions a task notification offers. Main renders them only on a status they fit. */
export const taskNotificationActionsSchema = z
  .object({
    approve: z.boolean().optional(),
    deny: z.boolean().optional(),
    reply: z.boolean().optional(),
  })
  .strict();
export type TaskNotificationActions = z.infer<typeof taskNotificationActionsSchema>;

export const MAX_TASK_NOTIFICATION_REPLY_CHARS = 4_000;

export const taskNotificationActionKindSchema = z.enum(["approve", "deny", "reply"]);
export type TaskNotificationActionKind = z.infer<typeof taskNotificationActionKindSchema>;

/** Main → Renderer: the user answered from a notification. */
export const taskNotificationActionSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(512),
    requestId: z.string().min(1).max(512).optional(),
    action: taskNotificationActionKindSchema,
    text: z.string().max(MAX_TASK_NOTIFICATION_REPLY_CHARS).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.action === "reply" && !value.text?.trim()) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["text"], message: "reply needs text" });
    }
    if (value.action !== "reply" && value.text !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["text"], message: "only a reply has text" });
    }
    if ((value.action === "approve" || value.action === "deny") && !value.requestId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["requestId"],
        message: "an approval answer names its request",
      });
    }
  });
export type TaskNotificationAction = z.infer<typeof taskNotificationActionSchema>;

/**
 * Renderer → Main: what happened. `open` asks Main to focus the window and open the task (like a
 * notification click); `stale` means the request was already answered elsewhere.
 */
export const taskNotificationActionResultSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    outcome: z.enum(["done", "open", "stale"]),
  })
  .strict();
export type TaskNotificationActionResult = z.infer<typeof taskNotificationActionResultSchema>;

export const MAX_TASK_MENU_ENTRIES_PER_SECTION = 10;
export const MAX_TASK_MENU_TITLE_CHARS = 80;

export const taskMenuEntrySchema = z
  .object({
    taskId: z.string().min(1).max(512),
    title: z.string().max(MAX_TASK_MENU_TITLE_CHARS),
  })
  .strict();
export type TaskMenuEntry = z.infer<typeof taskMenuEntrySchema>;

const taskMenuSectionSchema = z.array(taskMenuEntrySchema).max(MAX_TASK_MENU_ENTRIES_PER_SECTION);

export const MAX_TASK_MENU_PROVIDER_LIMITS = 4;

/**
 * One provider-reported limit for the macOS widgets (specs/macos-widgets.md): the most constrained
 * window of the provider's last response, from the window's Host's local rate-limit records.
 */
export const taskMenuProviderLimitSchema = z
  .object({
    provider: z.string().min(1).max(60),
    label: z.string().min(1).max(60),
    remainingPercent: z.number().min(0).max(100).optional(),
    resetsAt: z.string().datetime().optional(),
    /** When the provider reported it (the newest report per provider and label wins in Main). */
    observedAt: z.string().datetime(),
  })
  .strict();
export type TaskMenuProviderLimit = z.infer<typeof taskMenuProviderLimitSchema>;

/** Renderer → Main: the window's tasks for the Dock menu and the menu bar extra. */
export const windowTaskMenuSummarySchema = z
  .object({
    waiting: taskMenuSectionSchema,
    running: taskMenuSectionSchema,
    unread: taskMenuSectionSchema,
    recent: taskMenuSectionSchema,
    /** Provider-reported limits for the widgets; absent when the window has none. */
    limits: z.array(taskMenuProviderLimitSchema).max(MAX_TASK_MENU_PROVIDER_LIMITS).optional(),
  })
  .strict();
export type WindowTaskMenuSummary = z.infer<typeof windowTaskMenuSummarySchema>;

export const EMPTY_WINDOW_TASK_MENU_SUMMARY: WindowTaskMenuSummary = {
  waiting: [],
  running: [],
  unread: [],
  recent: [],
};

/** Shortens a task title for a native menu (one line, at most MAX_TASK_MENU_TITLE_CHARS). */
export function toTaskMenuTitle(title: string, fallback: string): string {
  const oneLine = title.replace(/\s+/gu, " ").trim() || fallback;
  if (oneLine.length <= MAX_TASK_MENU_TITLE_CHARS) return oneLine;
  return `${oneLine.slice(0, MAX_TASK_MENU_TITLE_CHARS - 1).trimEnd()}…`;
}

/** Open at login, read from the operating system (never from the settings file). */
export interface OpenAtLoginState {
  /** False in unpackaged development builds and on platforms without login items. */
  supported: boolean;
  openAtLogin: boolean;
  /** macOS 13+: the login item waits for approval in System Settings. */
  requiresApproval: boolean;
}
