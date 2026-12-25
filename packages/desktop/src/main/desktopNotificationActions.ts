// Which buttons and reply field a task notification shows (specs/native-desktop-edges.md,
// "Actionable notifications"). The renderer asks for them; Main only renders actions that fit the
// status, so a notification can never offer an answer its request does not have. Pure.
import type { TaskNotificationActionKind, TaskNotificationActions, TaskNotificationPayload } from "@orvlet/shared";

export const APPROVE_ONCE_BUTTON_TEXT = "Approve Once";
export const DENY_BUTTON_TEXT = "Deny";
export const REPLY_PLACEHOLDER = "Reply…";
/** Without an answer from the renderer, Main opens the task after this long. */
export const NOTIFICATION_ACTION_RESULT_TIMEOUT_MS = 20_000;

export interface NotificationActionLayout {
  buttons: Array<{ kind: Extract<TaskNotificationActionKind, "approve" | "deny">; text: string }>;
  reply: boolean;
}

export const NO_NOTIFICATION_ACTIONS: NotificationActionLayout = { buttons: [], reply: false };

export function resolveNotificationActionLayout(
  platform: NodeJS.Platform,
  status: TaskNotificationPayload["status"],
  actions: TaskNotificationActions | undefined,
): NotificationActionLayout {
  // Buttons and reply are a macOS notification feature; elsewhere the plain notification opens the task.
  if (platform !== "darwin" || !actions) return NO_NOTIFICATION_ACTIONS;
  const buttons: NotificationActionLayout["buttons"] = [];
  if (status === "permission_request") {
    if (actions.approve) buttons.push({ kind: "approve", text: APPROVE_ONCE_BUTTON_TEXT });
    if (actions.deny) buttons.push({ kind: "deny", text: DENY_BUTTON_TEXT });
  }
  const reply =
    actions.reply === true && (status === "elicitation_request" || status === "completed");
  return { buttons, reply };
}

/** The action for a button index reported by the Notification `action` event, or null. */
export function notificationButtonAction(
  layout: NotificationActionLayout,
  index: number,
): Extract<TaskNotificationActionKind, "approve" | "deny"> | null {
  return layout.buttons[index]?.kind ?? null;
}
