// The single path for task notifications raised by this window's renderer
// (specs/notification-center.md): record in the notification center, then ask the platform to show
// the system notification. Main's focus and level routing is unchanged.
import type { IPlatformService, TaskNotificationPayload } from "@orvlet/shared";
import { attentionEventForNotificationStatus } from "@orvlet/shared/notification-preferences";
import { isNotificationSoundChoice, type NotificationSoundChoice } from "@orvlet/shared/notification-sounds";
import { getLatestSettingsSnapshot } from "@/hooks/useSettingService.js";
import { resolveStoredNotificationPreferences } from "@/lib/notificationPreferencesSeed.js";
import { logger } from "@/logger.js";
import {
  ATTENTION_SWITCHER_NOTIFICATION_TASK_ID,
  createAttentionNotificationBatcher,
  formatBatchedAttentionMessage,
} from "@/lib/attentionSwitcher.js";
import {
  useNotificationCenterStore,
  type NotificationCenterSource,
} from "@/notification-center/notificationCenterStore.js";

export type TaskNotificationPlatform = Pick<IPlatformService, "showTaskNotification">;

function resolveNativeNotificationPolicy(
  payload: TaskNotificationPayload,
): Pick<TaskNotificationPayload, "deliverWhenActive" | "playSound" | "soundChoice" | "dockBounce"> | null {
  const filters = useNotificationCenterStore.getState().filters;
  if (!filters.enabled) return null;
  const event = attentionEventForNotificationStatus(payload.status);
  const settings = getLatestSettingsSnapshot();
  const prefs = resolveStoredNotificationPreferences(settings?.notificationPreferences);
  const level = event ? (settings?.notificationPreferences ? prefs.levels[event] : filters.levels[event]) : "background";
  if (level === "never") return null;
  const deliverWhenActive = payload.deliverWhenActive ?? (level === "always");
  const rawSoundChoice =
    payload.soundChoice ??
    (event === null ? "default" : prefs.sounds[event] ? prefs.soundChoices[event] : "none");
  const resolvedSoundChoice: NotificationSoundChoice = isNotificationSoundChoice(rawSoundChoice)
    ? rawSoundChoice
    : "default";
  const playSound =
    (payload.playSound ??
      (resolvedSoundChoice !== "none" && (event === null ? true : prefs.sounds[event]))) &&
    resolvedSoundChoice !== "none";
  const soundChoice: NotificationSoundChoice = playSound ? resolvedSoundChoice : "none";
  const dockBounce =
    payload.dockBounce ??
    (event !== null && prefs.dockBounce && (event === "approvalNeeded" || event === "question"));
  return { deliverWhenActive, playSound, soundChoice, dockBounce };
}

function showOnPlatform(platform: TaskNotificationPlatform, payload: TaskNotificationPayload): void {
  const policy = resolveNativeNotificationPolicy(payload);
  if (!policy) return;
  try {
    platform.showTaskNotification({ ...payload, ...policy });
  } catch (error) {
    logger.warn("[task-notification] Platform notification failure", {
      taskId: payload.taskId,
      status: payload.status,
      error,
    });
  }
}

interface HeldNotification {
  taskId: string;
  status: TaskNotificationPayload["status"];
  platform: TaskNotificationPlatform;
  payload: TaskNotificationPayload;
}

// specs/attention-switcher.md: while Orvlet is unfocused, notifications that mean "this task needs
// you" are held briefly; several tasks become one "N tasks need your attention" notification whose
// click opens the attention switcher. A single task keeps its own notification, unchanged.
const attentionBatcher = createAttentionNotificationBatcher<HeldNotification>({
  isFocused: () => (typeof document === "undefined" ? true : document.hasFocus()),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  deliverSingle: (item) => showOnPlatform(item.platform, item.payload),
  deliverBatch: (count) => {
    // Held items of every platform share one window; the last one carries the notification.
    const platform = lastHeldPlatform;
    if (!platform) return;
    showOnPlatform(platform, {
      taskId: ATTENTION_SWITCHER_NOTIFICATION_TASK_ID,
      status: "permission_request",
      title: formatBatchedAttentionMessage(count),
      body: "Open the attention switcher to see them.",
    });
  },
});
let lastHeldPlatform: TaskNotificationPlatform | null = null;

export function deliverTaskNotification(
  platform: TaskNotificationPlatform | null | undefined,
  payload: TaskNotificationPayload,
  options: { source: NotificationCenterSource } = { source: "task" },
): void {
  useNotificationCenterStore.getState().record(payload, { source: options.source });
  if (!platform) return;
  if (options.source === "task") {
    lastHeldPlatform = platform;
    if (attentionBatcher.offer({ taskId: payload.taskId, status: payload.status, platform, payload })) return;
  }
  showOnPlatform(platform, payload);
}
