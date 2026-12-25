// What the surfaces outside windows may show while the app lock is engaged
// (specs/desktop-app-lock-v153-row-1025.md, "Surfaces outside windows"). Pure: Main reads the lock
// state from the app lock controller and applies these decisions where each surface is built.
import type { CompanionSummary } from "@orvlet/shared/companion-pet";
import type { MergedTaskMenuSummary } from "./desktopNativeMenuTemplates.js";

export const LOCKED_TASK_NOTIFICATION_TITLE = "Orvlet";
export const LOCKED_TASK_NOTIFICATION_BODY = "A task needs your attention. Unlock Orvlet to see it.";
export const LOCKED_ENGINE_REQUEST_NOTIFICATION_BODY = "A request is waiting in Orvlet.";

export interface TaskNotificationContent<Actions> {
  title: string;
  body: string;
  actions?: Actions;
}

/**
 * While locked a task notification carries no task title, command, button or reply field. The
 * original content is returned unchanged when unlocked.
 */
export function taskNotificationContentForLock<Actions>(
  content: TaskNotificationContent<Actions>,
  locked: boolean,
): TaskNotificationContent<Actions> {
  if (!locked) return content;
  return { title: LOCKED_TASK_NOTIFICATION_TITLE, body: LOCKED_TASK_NOTIFICATION_BODY };
}

/** The Orvlet Engine tool request notification without the key, tool or server while locked. */
export function engineRequestNotificationForLock(
  content: { title: string; body: string },
  locked: boolean,
): { title: string; body: string } {
  return locked ? { title: LOCKED_TASK_NOTIFICATION_TITLE, body: LOCKED_ENGINE_REQUEST_NOTIFICATION_BODY } : content;
}

/**
 * A notification button or reply used while locked is refused: nothing reaches the task. This is
 * decided when the action arrives, so a notification shown before the lock cannot act after it.
 */
export function notificationActionDecisionForLock(locked: boolean): "relay" | "refuse" {
  return locked ? "refuse" : "relay";
}

/** The Dock menu and the menu bar extra list no task while locked. */
export function taskMenuSummaryForLock(summary: MergedTaskMenuSummary, locked: boolean): MergedTaskMenuSummary {
  return locked ? { waiting: [], running: [], unread: [], recent: [] } : summary;
}

/** The BLE buddy keeps the mood and counts but no task title or reply while locked. */
export function companionSummaryForLock(summary: CompanionSummary, locked: boolean): CompanionSummary {
  if (!locked) return summary;
  return {
    mood: summary.mood,
    running: summary.running,
    needsYou: summary.needsYou,
    failed: summary.failed,
  };
}
