import type { TaskNotificationPayload } from "@orvlet/shared";
import type { BundledNotificationSound } from "@orvlet/shared/notification-sounds";

export interface WebNotificationConstructor {
  readonly permission: NotificationPermission;
  new (title: string, options?: NotificationOptions): unknown;
}

export interface WebTaskNotificationDeps {
  hasFocus: () => boolean;
  NotificationCtor: WebNotificationConstructor | undefined;
  playSound: (sound: BundledNotificationSound) => Promise<void> | void;
}

export function resolveWebNotificationSound(
  payload: Pick<TaskNotificationPayload, "playSound" | "soundChoice">,
): BundledNotificationSound | null {
  if (payload.playSound === false || payload.soundChoice === "none") {
    return null;
  }
  return payload.soundChoice === "classic" ? "classic" : "default";
}

export function showWebTaskNotification(
  payload: TaskNotificationPayload,
  deps: WebTaskNotificationDeps,
): void {
  if (deps.hasFocus() && payload.deliverWhenActive !== true) {
    return;
  }

  if (!deps.NotificationCtor || deps.NotificationCtor.permission !== "granted") {
    return;
  }

  try {
    new deps.NotificationCtor(payload.title, {
      body: payload.body,
      silent: true,
    });
    const sound = resolveWebNotificationSound(payload);
    if (sound) {
      void deps.playSound(sound);
    }
  } catch {
    // Browser notifications are silently ignored when unavailable, avoid interrupting the main process
  }
}
