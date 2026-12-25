import { BrowserWindow, type WebContents } from "electron";
import {
  DesktopWindowChannels,
  taskWindowViewRequestSchema,
  type TaskWindowViewRequest,
} from "@orvlet/shared";

export interface TaskWindowViewRecord {
  readonly win: BrowserWindow;
  readonly taskId: string;
  readonly workspacePath: string;
  readonly title?: string;
  view?: "design";
  rendererReady: boolean;
  pendingViewRequest?: TaskWindowViewRequest;
}

/** Main owns delivery and acknowledgement; the renderer remains the owner of its tab state. */
export function createTaskWindowViewController(deps: {
  recordForWindow(windowId: number): TaskWindowViewRecord | undefined;
  remember(record: TaskWindowViewRecord): void;
}) {
  function deliver(record: TaskWindowViewRecord): void {
    if (
      !record.rendererReady ||
      !record.pendingViewRequest ||
      record.win.isDestroyed() ||
      record.win.webContents.isDestroyed()
    )
      return;
    const parsed = taskWindowViewRequestSchema.safeParse(record.pendingViewRequest);
    if (!parsed.success) {
      record.pendingViewRequest = undefined;
      return;
    }
    record.win.webContents.send(DesktopWindowChannels.OpenTaskWindowView, parsed.data);
  }

  return {
    request(record: TaskWindowViewRecord, view: "design"): void {
      const parsed = taskWindowViewRequestSchema.safeParse({
        taskId: record.taskId,
        workspacePath: record.workspacePath,
        view,
      });
      if (!parsed.success) return;
      record.view = parsed.data.view;
      record.pendingViewRequest = parsed.data;
      deps.remember(record);
      deliver(record);
    },
    acknowledge(sender: WebContents, payload: unknown): void {
      if (sender.isDestroyed()) return;
      const parsed = taskWindowViewRequestSchema.safeParse(payload);
      if (!parsed.success) return;
      const win = BrowserWindow.fromWebContents(sender);
      const record = win ? deps.recordForWindow(win.id) : undefined;
      const pending = record?.pendingViewRequest;
      if (
        !win ||
        !record ||
        !pending ||
        pending.taskId !== parsed.data.taskId ||
        pending.workspacePath !== parsed.data.workspacePath ||
        pending.workspaceIdentity !== parsed.data.workspaceIdentity ||
        pending.remoteSessionId !== parsed.data.remoteSessionId ||
        pending.view !== parsed.data.view
      )
        return;
      record.pendingViewRequest = undefined;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    rendererReady(record: TaskWindowViewRecord): void {
      record.rendererReady = true;
      deliver(record);
    },
    rendererLoading(record: TaskWindowViewRecord): void {
      record.rendererReady = false;
    },
  };
}
