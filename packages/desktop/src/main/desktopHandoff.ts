// Handoff (specs/desktop-windows.md, section 4): the focused window's open task is the current
// NSUserActivity (type app.orvlet.task, userInfo { taskId } only); continuing it opens the task.
import {
  PlatformChannels,
  TASK_USER_ACTIVITY_TYPE,
  taskUserActivityInfoSchema,
} from "@orvlet/shared";
import {
  parseSpotlightContinuationTarget,
  type SpotlightContinuationTarget,
} from "@orvlet/shared/shortcuts-spotlight";
import type { BrowserWindow } from "electron";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export type SpotlightContentContinuationTarget = Exclude<
  SpotlightContinuationTarget,
  { kind: "task" }
>;

/** The activity to advertise for a focused window, or null to invalidate it. Pure. */
export function resolveHandoffActivity(input: {
  focusedWindowId: number | null;
  activeTaskByWindowId: ReadonlyMap<number, string>;
  taskWindowTaskId: (windowId: number) => string | null;
}): { type: string; userInfo: { taskId: string } } | null {
  if (input.focusedWindowId == null) return null;
  const taskId =
    input.taskWindowTaskId(input.focusedWindowId) ??
    input.activeTaskByWindowId.get(input.focusedWindowId) ??
    null;
  return taskId ? { type: TASK_USER_ACTIVITY_TYPE, userInfo: { taskId } } : null;
}

/**
 * The target of a continued activity, or null when it is not an Orvlet activity: Handoff's
 * `app.orvlet.task`, or a Spotlight result for any indexed Orvlet scope
 * (specs/shortcuts-and-spotlight.md). Pure.
 */
export function parseContinuedSpotlightActivity(
  type: string,
  userInfo: unknown,
): SpotlightContinuationTarget | null {
  const spotlightTarget = parseSpotlightContinuationTarget(type, userInfo);
  if (spotlightTarget) return spotlightTarget;
  if (type !== TASK_USER_ACTIVITY_TYPE) return null;
  const result = taskUserActivityInfoSchema.safeParse(userInfo);
  return result.success ? { kind: "task", id: result.data.taskId } : null;
}

/**
 * The task id of a continued activity, or null when it is not an Orvlet task activity: Handoff's
 * `app.orvlet.task`, or a Spotlight result for an indexed task (specs/shortcuts-and-spotlight.md).
 * Pure.
 */
export function parseContinuedTaskActivity(type: string, userInfo: unknown): string | null {
  const target = parseContinuedSpotlightActivity(type, userInfo);
  return target?.kind === "task" ? target.id : null;
}

export function registerDesktopHandoff(deps: {
  app: {
    setUserActivity(type: string, userInfo: Record<string, unknown>): void;
    invalidateCurrentActivity(): void;
    on(event: "browser-window-focus", listener: (event: unknown, win: BrowserWindow) => void): unknown;
    on(
      event: "continue-activity",
      listener: (event: { preventDefault(): void }, type: string, userInfo: unknown) => void,
    ): unknown;
  };
  ipcMain: {
    on(
      channel: string,
      listener: (event: { sender: { id: number } }, payload: unknown) => void,
    ): unknown;
  };
  fromWebContentsId: (webContentsId: number) => BrowserWindow | null;
  getFocusedWindow: () => BrowserWindow | null;
  taskWindowTaskId: (windowId: number) => string | null;
  isMainWindow: (win: BrowserWindow) => boolean;
  /** A ready main window to open a continued task in (created when none exists). */
  openTaskInMainWindow: (taskId: string) => void;
  /** A ready main window to open a continued Spotlight collection, meeting note, or artifact in. */
  openSpotlightContent?: (target: SpotlightContentContinuationTarget) => void;
  logger: Logger;
}): void {
  if (process.platform !== "darwin") return;
  const activeTaskByWindowId = new Map<number, string>();
  let current: string | null = null;

  const refresh = () => {
    const focused = deps.getFocusedWindow();
    const activity = resolveHandoffActivity({
      focusedWindowId: focused && !focused.isDestroyed() ? focused.id : null,
      activeTaskByWindowId,
      taskWindowTaskId: deps.taskWindowTaskId,
    });
    const key = activity ? activity.userInfo.taskId : null;
    if (key === current) return;
    current = key;
    try {
      if (activity) deps.app.setUserActivity(activity.type, activity.userInfo);
      else deps.app.invalidateCurrentActivity();
    } catch (error) {
      deps.logger.warn("[handoff] updating the user activity failed", error);
    }
  };

  // Main windows report their open task; nothing else listens to this channel in Main.
  deps.ipcMain.on(PlatformChannels.SyncActiveTaskSession, (event, payload) => {
    const win = deps.fromWebContentsId(event.sender.id);
    if (!win || win.isDestroyed() || !deps.isMainWindow(win)) return;
    if (typeof payload === "string" && payload.trim() && payload.length <= 256) {
      if (!activeTaskByWindowId.has(win.id)) {
        const windowId = win.id;
        win.once("closed", () => {
          activeTaskByWindowId.delete(windowId);
          refresh();
        });
      }
      activeTaskByWindowId.set(win.id, payload);
    } else if (payload === null) {
      activeTaskByWindowId.delete(win.id);
    } else {
      return;
    }
    refresh();
  });
  deps.app.on("browser-window-focus", () => refresh());
  deps.app.on("continue-activity", (event, type, userInfo) => {
    const target = parseContinuedSpotlightActivity(type, userInfo);
    if (!target) return;
    event.preventDefault();
    if (target.kind === "task") {
      deps.logger.info("[handoff] continuing a task activity");
      deps.openTaskInMainWindow(target.id);
      return;
    }
    deps.logger.info(`[handoff] continuing a Spotlight ${target.kind} activity`);
    deps.openSpotlightContent?.(target);
  });
}
