import { randomUUID } from "node:crypto";
import { app, BrowserWindow, Notification } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type {
  TaskNotificationAction,
  TaskNotificationActionResult,
  TaskNotificationPayload,
} from "@orvlet/shared";
import {
  catchUpRunNotificationContent,
  formatZodError,
  MAX_TASK_NOTIFICATION_REPLY_CHARS,
  PlatformChannels,
  taskNotificationActionResultSchema,
  taskNotificationPayloadSchema,
} from "@orvlet/shared";
import {
  NOTIFICATION_ACTION_RESULT_TIMEOUT_MS,
  resolveNotificationActionLayout,
} from "./desktopNotificationActions.js";
import {
  attentionEventForNotificationStatus,
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  resolveAttentionDelivery,
  resolveNotificationSoundChoice,
  type NotificationPreferences,
} from "@orvlet/shared/notification-preferences";
import { notificationActionDecisionForLock, taskNotificationContentForLock } from "./desktopAppLockSurfaces.js";
import { isAnyAttentionWindowFocused } from "./desktopMainWindowFocus.js";
import { createQuietHoursHold } from "./desktopQuietHoursHold.js";
import { planNotificationSound, type NotificationSoundChoice } from "@orvlet/shared/notification-sounds";
import { deliverTaskNotificationToDesktop } from "./desktopTaskNotificationDelivery.js";
import { getNotificationSoundCatalog } from "./desktopNotificationSoundCatalog.js";

const TASK_NOTIFICATION_DEDUPE_WINDOW_MS = 3000;
const INTERACTION_NOTIFICATION_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
const MAX_REMEMBERED_TASK_NOTIFICATIONS = 500;
const recentTaskNotificationTimestamps = new Map<string, number>();
// Per-event levels, sounds and Dock bounce (specs/tool-approvals.md, "Notifications"). Kept from the
// settings file at startup and from every syncAppSettings patch; absent means the defaults.
let timeSensitiveApprovalAlerts = false;

export function setDesktopTimeSensitiveApprovalAlerts(value: boolean): void {
  timeSensitiveApprovalAlerts = value;
}

let notificationPreferences: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES;

// Quiet hours (specs/time-and-focus.md): finished and failed task notifications are held until the
// quiet period ends; approvals and questions show no banner or sound (the bell still badges them).
type HeldTaskNotification = { sender: IpcMainEvent["sender"]; payload: unknown; logger: NotificationLogger };
const quietHoursHold = createQuietHoursHold<HeldTaskNotification>({
  now: () => new Date(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  deliver: (item) => {
    if (item.sender.isDestroyed()) return false;
    return dispatchTaskNotification({
      event: { sender: item.sender } as IpcMainEvent,
      payload: item.payload,
      logger: item.logger,
      bypassQuietHours: true,
    });
  },
});

export function setDesktopTimeAndFocus(value: unknown): void {
  quietHoursHold.setPreferences(value);
}

export function disposeDesktopQuietHours(): void {
  quietHoursHold.dispose();
}

/**
 * Plays the sound of a shown notification (specs/app-ui-refresh-2026-10.md §12). The bundled sounds
 * play in the window that raised the notification; a system sound or an imported file plays with
 * the system player and falls back to Default in the window when it cannot (another platform, a
 * file that is gone). `None` plays nothing.
 */
export function playNotificationSound(
  sender: { send(channel: string, ...args: unknown[]): void },
  choice: NotificationSoundChoice,
  logger: { info: (...args: unknown[]) => void },
): void {
  const plan = planNotificationSound(choice);
  if (plan.kind === "none") return;
  if (plan.kind === "bundled") {
    sender.send(PlatformChannels.TaskNotificationSound, plan.sound);
    return;
  }
  void getNotificationSoundCatalog()
    .playNative(choice)
    .then((played) => {
      if (!played) sender.send(PlatformChannels.TaskNotificationSound, "default");
    })
    .catch((error: unknown) => {
      logger.info("[notification-sound] native playback failed; using the default sound", {
        message: error instanceof Error ? error.message : String(error),
      });
      sender.send(PlatformChannels.TaskNotificationSound, "default");
    });
}

export function setDesktopNotificationPreferences(value: unknown): void {
  notificationPreferences =
    value === undefined ? DEFAULT_NOTIFICATION_PREFERENCES : normalizeNotificationPreferences(value);
}

// The app lock (specs/desktop-app-lock-v153-row-1025.md, "Surfaces outside windows"): Main hands in
// the controller's state; this module keeps no lock state of its own.
type AppLockGate = { isLocked(): boolean; requestUnlock(): void };
let appLockGate: AppLockGate | null = null;

export function setDesktopNotificationAppLock(gate: AppLockGate | null): void {
  appLockGate = gate;
}

function isAppLocked(): boolean {
  return appLockGate?.isLocked() === true;
}

/** True (and nothing is relayed) when the app lock refuses a notification action. */
function refuseWhileLocked(taskId: string, action: string, logger: NotificationLogger): boolean {
  if (notificationActionDecisionForLock(isAppLocked()) === "relay") return false;
  // IDs only: the action may carry private reply text.
  logger.info("[task-notification-action] ignored while Orvlet is locked", { taskId, action });
  appLockGate?.requestUnlock();
  return true;
}

// The floating browser preview does not count: it can hold key focus while every main window is
// minimized or hidden (specs/browser-picture-in-picture.md, Lifecycle 8).
function isAnyAppWindowFocused() {
  return isAnyAttentionWindowFocused(BrowserWindow.getAllWindows());
}

function shouldSuppressDuplicateTaskNotification(
  taskId: string,
  status: TaskNotificationPayload["status"],
  requestId?: string,
) {
  const now = Date.now();

  for (const [key, expiresAt] of recentTaskNotificationTimestamps) {
    if (now >= expiresAt) {
      recentTaskNotificationTimestamps.delete(key);
    }
  }

  // An approval or question is one specific blocking request: key it by request ID so a second
  // question in the same task still notifies. The same request can be reported twice (by the open
  // conversation and by the sessions index for background tasks); it is shown once.
  const isInteraction = status === "permission_request" || status === "elicitation_request";
  const interactionRequestId = isInteraction ? requestId?.trim() : undefined;
  const dedupeTarget = interactionRequestId || taskId;
  const dedupeKey = `${status}:${dedupeTarget}`;
  const expiresAt = recentTaskNotificationTimestamps.get(dedupeKey);
  if (expiresAt != null && now < expiresAt) {
    return true;
  }

  if (recentTaskNotificationTimestamps.size >= MAX_REMEMBERED_TASK_NOTIFICATIONS) {
    const oldestKey = recentTaskNotificationTimestamps.keys().next().value;
    if (oldestKey !== undefined) recentTaskNotificationTimestamps.delete(oldestKey);
  }
  recentTaskNotificationTimestamps.set(
    dedupeKey,
    now +
      (interactionRequestId
        ? INTERACTION_NOTIFICATION_DEDUPE_WINDOW_MS
        : TASK_NOTIFICATION_DEDUPE_WINDOW_MS),
  );
  return false;
}

export function focusTaskNotificationWindow(senderWindow: BrowserWindow) {
  if (senderWindow.isMinimized()) {
    senderWindow.restore();
  }

  if (!senderWindow.isVisible()) {
    senderWindow.show();
  }

  // macOS If the window has been hidden/Minimize. You must restore the window before you activate it app,
  // Finally focusing BrowserWindow; otherwise app.focus No window to be displayed when it comes to the front, followed focus It may be ignored by the system.
  if (process.platform === "darwin") {
    app.dock?.show();
    app.show();
    app.focus({ steal: true });
  }

  senderWindow.focus();
}

type NotificationLogger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

/** Focuses the window and opens the task exactly like a notification click. */
export function openTaskFromNotification(window: BrowserWindow, taskId: string): void {
  if (window.isDestroyed()) return;
  focusTaskNotificationWindow(window);
  window.webContents.send(PlatformChannels.TaskNotificationClick, taskId);
}

// Actions sent to a renderer and not answered yet (specs/native-desktop-edges.md). Without an
// answer within the timeout the task is opened, so the user is never left without a response.
const pendingNotificationActions = new Map<
  string,
  {
    windowId: number;
    taskId: string;
    timer: ReturnType<typeof setTimeout>;
    onResult?: (outcome: TaskNotificationActionResult["outcome"]) => void;
  }
>();

function relayNotificationAction(
  window: BrowserWindow | null,
  action: Omit<TaskNotificationAction, "actionId">,
  logger: NotificationLogger,
  onResult?: (outcome: TaskNotificationActionResult["outcome"]) => void,
): void {
  if (refuseWhileLocked(action.taskId, action.action, logger)) {
    onResult?.("stale");
    return;
  }
  if (!window || window.isDestroyed()) {
    logger.warn("[task-notification-action] ignored: the window that raised it is gone", {
      taskId: action.taskId,
    });
    onResult?.("open");
    return;
  }
  const actionId = randomUUID();
  const windowId = window.id;
  const timer = setTimeout(() => {
    const pending = pendingNotificationActions.get(actionId);
    if (!pending) return;
    pendingNotificationActions.delete(actionId);
    pending.onResult?.("open");
    logger.warn("[task-notification-action] no answer from the window; opening the task", {
      taskId: action.taskId,
      action: action.action,
    });
    const target = BrowserWindow.fromId(windowId);
    if (target) openTaskFromNotification(target, action.taskId);
  }, NOTIFICATION_ACTION_RESULT_TIMEOUT_MS);
  pendingNotificationActions.set(actionId, {
    windowId,
    taskId: action.taskId,
    timer,
    ...(onResult ? { onResult } : {}),
  });
  // IDs only: a reply is private text.
  logger.info("[task-notification-action] relayed", {
    taskId: action.taskId,
    action: action.action,
    ...(action.requestId ? { requestId: action.requestId } : {}),
  });
  window.webContents.send(PlatformChannels.TaskNotificationAction, { actionId, ...action });
}

/** Relays a quick-chat reply through the task window and resolves from its normal command result. */
export function relayTaskNotificationAction(
  window: BrowserWindow | null,
  action: Omit<TaskNotificationAction, "actionId">,
  logger: NotificationLogger,
): Promise<TaskNotificationActionResult["outcome"]> {
  return new Promise((resolve) => relayNotificationAction(window, action, logger, resolve));
}

/** Renderer → Main answer to a relayed action; `open` opens the task, `stale` and `done` do nothing. */
export function handleTaskNotificationActionResult(
  event: IpcMainEvent,
  payload: unknown,
  logger: NotificationLogger,
): void {
  const result = taskNotificationActionResultSchema.safeParse(payload);
  if (!result.success) {
    logger.warn("[task-notification-action] invalid result:", formatZodError(result.error));
    return;
  }
  const pending = pendingNotificationActions.get(result.data.actionId);
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (!pending || !senderWindow || senderWindow.id !== pending.windowId) return;
  pendingNotificationActions.delete(result.data.actionId);
  clearTimeout(pending.timer);
  logger.info("[task-notification-action] result", {
    taskId: pending.taskId,
    outcome: result.data.outcome,
  });
  pending.onResult?.(result.data.outcome);
  if (result.data.outcome === "open") openTaskFromNotification(senderWindow, pending.taskId);
}

export function dispatchTaskNotification(options: {
  event: IpcMainEvent | IpcMainInvokeEvent;
  payload: unknown;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  /** A held notification delivered when quiet hours end. */
  bypassQuietHours?: boolean;
}): boolean {
  const result = taskNotificationPayloadSchema.safeParse(options.payload);
  if (!result.success) {
    options.logger.warn("[show-task-notification] invalid payload:", formatZodError(result.error));
    return false;
  }

  if (!Notification.isSupported()) {
    options.logger.warn("[show-task-notification] notification is not supported on this platform");
    return false;
  }

  const { taskId, status, requestId, title, body, actions, thumbnail } = result.data;
  if (!options.bypassQuietHours) {
    const quiet = quietHoursHold.admit(status, {
      sender: options.event.sender,
      payload: options.payload,
      logger: options.logger,
    });
    if (quiet !== "deliver") {
      // IDs only.
      options.logger.info(`[show-task-notification] quiet hours: ${quiet}`, { taskId, status });
      return false;
    }
  }
  const delivery = resolveAttentionDelivery(
    notificationPreferences,
    attentionEventForNotificationStatus(status),
    isAnyAppWindowFocused(),
  );
  if (!delivery.show) {
    return false;
  }
  const notificationTitle = title.trim();
  const notificationBody = body.trim();
  if (!notificationTitle || !notificationBody) {
    // main process no renderer The current language below is not available here to create a Chinese notification document.
    // Notification documents must be renderer side by i18n After generating input; directly refusing to display when missing, avoiding the English interface from cracking out of Chinese hard coding.
    options.logger.warn("[show-task-notification] missing localized notification copy", {
      taskId,
      status,
      hasTitle: Boolean(notificationTitle),
      hasBody: Boolean(notificationBody),
    });
    return false;
  }

  if (shouldSuppressDuplicateTaskNotification(taskId, status, requestId)) {
    return false;
  }

  const senderWindow = BrowserWindow.fromWebContents(options.event.sender);
  const originalContent = { title: notificationTitle, body: notificationBody, ...(actions ? { actions } : {}) };
  const readContent = () => taskNotificationContentForLock(originalContent, isAppLocked());
  const readLayout = (content: ReturnType<typeof readContent>) =>
    resolveNotificationActionLayout(
      process.platform,
      status,
      status === "permission_request" && !requestId ? undefined : content.actions,
    );

  const click = () => {
    if (!senderWindow || senderWindow.isDestroyed()) return;
    // While locked the task is selected behind the lock, ready after unlock.
    if (isAppLocked()) appLockGate?.requestUnlock();
    openTaskFromNotification(senderWindow, taskId);
  };
  const act = (action: "approve" | "deny") => {
    if (!requestId) return;
    relayNotificationAction(senderWindow, { taskId, requestId, action }, options.logger);
  };
  const reply = (raw: string) => {
    const text = raw.slice(0, MAX_TASK_NOTIFICATION_REPLY_CHARS);
    if (!text.trim()) return;
    relayNotificationAction(
      senderWindow,
      { taskId, ...(requestId ? { requestId } : {}), action: "reply", text }, options.logger,
    );
  };
  deliverTaskNotificationToDesktop({
    senderAlive: () => options.event.sender != null && !options.event.sender.isDestroyed?.(),
    taskId,
    read: () => {
      const locked = isAppLocked();
      const content = readContent();
      return {
        ...content,
        layout: readLayout(content),
        timeSensitive: !locked && status === "permission_request" && Boolean(requestId) && timeSensitiveApprovalAlerts,
        ...(!locked && thumbnail ? { thumbnail } : {}),
      };
    },
    presented() {
      // IDs only: the title and body carry task titles and commands.
      options.logger.info("[show-task-notification] shown", {
        taskId,
        status,
        ...(requestId ? { requestId } : {}),
        windowId: senderWindow?.id,
      });
      if (delivery.sound) {
        playNotificationSound(
          options.event.sender,
          resolveNotificationSoundChoice(notificationPreferences, attentionEventForNotificationStatus(status)),
          options.logger,
        );
      }
      if (delivery.bounce && process.platform === "darwin") {
        app.dock?.bounce("informational");
      }
    },
    click, act, reply,
  });
  return true;
}

const retainedCatchUpNotifications = new Set<Notification>();

/**
 * "Catch-up run started" (specs/scheduled-tasks.md, "Catch-up notification"): follows the Task
 * finished level and is not shown while the app is locked. Returns whether it was shown.
 */
export function showCatchUpRunNotification(
  run: { automationId: string; title: string; scheduledAt: number },
  logger: NotificationLogger,
): boolean {
  if (!Notification.isSupported() || isAppLocked()) return false;
  const delivery = resolveAttentionDelivery(notificationPreferences, "taskFinished", isAnyAppWindowFocused());
  if (!delivery.show) return false;
  const content = catchUpRunNotificationContent(run, (epochMs) =>
    new Date(epochMs).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }),
  );
  const notification = new Notification({ title: content.title, body: content.body, silent: !delivery.sound });
  retainedCatchUpNotifications.add(notification);
  notification.once("close", () => retainedCatchUpNotifications.delete(notification));
  notification.once("click", () => retainedCatchUpNotifications.delete(notification));
  notification.show();
  // IDs only.
  logger.info("[catch-up-notification] shown", { automationId: run.automationId });
  return true;
}
