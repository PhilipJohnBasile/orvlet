// Task windows are second views attached to their owner's Local Host.
import { randomUUID } from "node:crypto";
import {
  BrowserWindow,
  dialog,
  MessageChannelMain,
  type UtilityProcess,
  type WebContents,
} from "electron";
import {
  DesktopWindowChannels,
  HostMessageTypes,
  InternalChannels,
  PlatformChannels,
  MAX_RESTORED_TASK_WINDOWS,
  taskWindowDescriptorSchema,
  taskWindowWorkspaceReadySchema,
  type Locale,
  type UntrustedOpenTaskWindowRequest,
  type TaskWindowDescriptor,
} from "@orvlet/shared";
import {
  getDatabaseStartupPortPayload,
  getLatestDatabaseStartupState,
} from "./databaseStartupRelay.js";
import { createBrowserWindow } from "./desktopWindowChrome.js";
import { attachStartupWindowReveal } from "./desktopWindowStartup.js";
import { resolveTaskWindowOwnerId } from "./desktopTaskWindowOwner.js";
import { attachDesktopWindowSizePersistence, type DesktopWindowSize } from "./desktopWindowSize.js";
import { createTaskWindowRestoreCoordinator } from "./desktopTaskWindowRestore.js";
import { isRemoteTaskWindowRequest, requestTaskWindowLookup } from "./desktopTaskWindowLookup.js";
import {
  createTaskWindowViewController,
  type TaskWindowViewRecord,
} from "./desktopTaskWindowView.js";
import { applyTaskWindowAlwaysOnTop } from "./desktopTaskWindowAlwaysOnTop.js";
import {
  registerTaskWindowOpenIpc,
  type TaskWindowOpenContext,
} from "./desktopTaskWindowOpenIpc.js";

export const TASK_WINDOW_WIDTH = 960;
export const TASK_WINDOW_HEIGHT = 760;
const TASK_WINDOW_CASCADE_OFFSET = 32;

interface TaskWindowRecord extends TaskWindowViewRecord {
  readonly ownerWindowId: number;
  readonly host: UtilityProcess;
  attachmentId: string | null;
  alwaysOnTop: boolean; // specs/desktop-windows.md, "Always on top"
  closeReason?: "owner-close" | "host-exit";
}

const records = new Map<number, TaskWindowRecord>();

/** Whether a window is a task window (not a main window: no Host, no quit confirmation, no folder delivery). */
export function isTaskWindow(win: { id: number } | null | undefined): boolean {
  return Boolean(win && records.has(win.id));
}

export function listTaskWindows(): BrowserWindow[] {
  return [...records.values()].map((record) => record.win).filter((win) => !win.isDestroyed());
}

/** Whether a task window floats above other apps' windows. */
export const isTaskWindowAlwaysOnTop = (win: { id: number } | null | undefined): boolean =>
  Boolean(win && records.get(win.id)?.alwaysOnTop);

/** The task a task window was opened for (Handoff). */
export function getTaskWindowTaskId(win: { id: number } | null | undefined): string | null {
  return (win && records.get(win.id)?.taskId) || null;
}

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function createTaskWindowManager(deps: {
  iconPath: string;
  preloadPath: string;
  logger: Logger;
  /** The Local Host of a main window (by webContents id), or undefined when it has none. */
  getWindowHost: (webContentsId: number) => UtilityProcess | undefined;
  /** Main windows: windows with their own Local Host (not task windows or panels). */
  isMainWindow: (win: BrowserWindow) => boolean;
  initialDesktopZoomLevel: () => number;
  currentApplicationLocale: () => Locale;
  /** The "No project" workspace, opened as a conversation workspace rather than a project. */
  conversationWorkspaceDir: () => string;
  initialDescriptors: readonly TaskWindowDescriptor[];
  persistDescriptors: (descriptors: TaskWindowDescriptor[]) => Promise<void>;
  localWorkspacePaths: (windowId: number) => ReadonlySet<string>;
  resolveBrowserViewOwner?: Parameters<typeof createBrowserWindow>[0]["resolveBrowserViewOwner"];
  reservePopupTab?: Parameters<typeof createBrowserWindow>[0]["reservePopupTab"];
}) {
  function descriptor(record: TaskWindowViewRecord): TaskWindowDescriptor | null {
    if (record.win.isDestroyed()) return null;
    const alwaysOnTop = records.get(record.win.id)?.alwaysOnTop === true;
    const parsed = taskWindowDescriptorSchema.safeParse({
      kind: "local",
      taskId: record.taskId,
      workspacePath: record.workspacePath,
      ...(record.title ? { title: record.title } : {}),
      ...(record.view ? { view: record.view } : {}),
      bounds: { ...record.win.getNormalBounds(), maximized: record.win.isMaximized() },
      ...(alwaysOnTop ? { alwaysOnTop: true } : {}),
    });
    return parsed.success ? parsed.data : null;
  }
  const restoration = createTaskWindowRestoreCoordinator({
    initial: deps.initialDescriptors,
    persist: deps.persistDescriptors,
    owner(windowId) {
      const win = BrowserWindow.fromId(windowId);
      if (!win || win.isDestroyed() || !deps.isMainWindow(win)) return null;
      const host = deps.getWindowHost(win.webContents.id);
      if (!host || host.pid === undefined || getLatestDatabaseStartupState(host)?.phase !== "ready")
        return null;
      return { token: host, workspacePaths: deps.localWorkspacePaths(windowId) };
    },
    lookup: (owner, target) => requestTaskWindowLookup(owner.token as UtilityProcess, target),
    open(windowId, target) {
      const owner = BrowserWindow.fromId(windowId);
      return Boolean(
        owner &&
          !owner.isDestroyed() &&
          open(owner.webContents, target, target.bounds, undefined, {
            alwaysOnTop: target.alwaysOnTop === true,
          }),
      );
    },
    onPersistenceError: () =>
      deps.logger.warn("[task-window] could not save window restoration state"),
  });
  const taskWindowViews = createTaskWindowViewController({
    recordForWindow: (windowId) => records.get(windowId),
    remember(record) {
      const saved = descriptor(record);
      if (saved) restoration.remember(saved);
    },
  });
  const watchedOwners = new Map<number, { host: UtilityProcess; dispose(): void }>();
  function ownerReady(sender: WebContents) {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed() || !deps.isMainWindow(win)) return;
    const host = deps.getWindowHost(sender.id);
    if (!host) return;
    if (watchedOwners.get(win.id)?.host !== host) {
      watchedOwners.get(win.id)?.dispose();
      const onMessage = (raw: unknown) => {
        if (taskWindowWorkspaceReadySchema.safeParse(raw).success) restoration.ready(win.id);
      };
      const dispose = () => {
        host.removeListener("message", onMessage);
        host.removeListener("exit", dispose);
        win.removeListener("closed", dispose);
        if (watchedOwners.get(win.id)?.host === host) watchedOwners.delete(win.id);
      };
      watchedOwners.set(win.id, { host, dispose });
      host.on("message", onMessage);
      host.once("exit", dispose);
      win.once("closed", dispose);
    }
    restoration.ready(win.id);
  }
  function detach(record: TaskWindowRecord): void {
    if (!record.attachmentId) return;
    try {
      record.host.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId: record.attachmentId,
      });
    } catch {
      // The Host already exited; its ports are gone with it.
    }
    record.attachmentId = null;
  }

  function attachServicePort(record: TaskWindowRecord, label: string): void {
    const { win, host } = record;
    if (win.isDestroyed()) return;
    const state = getLatestDatabaseStartupState(host);
    const payload = getDatabaseStartupPortPayload(host);
    if (!state || state.phase !== "ready" || !payload || host.pid === undefined) {
      deps.logger.warn(`[task-window] owner Host is not ready, closing (${label})`);
      win.close();
      return;
    }
    detach(record);
    const { port1, port2 } = new MessageChannelMain();
    const attachmentId = randomUUID();
    try {
      host.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: randomUUID(),
          attachmentId,
          clientMode: "desktop-continuous",
          scope: { kind: "local" },
          accessMode: "read-only",
          leaseWorkspacePath: record.workspacePath,
        },
        [port2],
      );
    } catch (error) {
      port1.close();
      deps.logger.warn(`[task-window] attaching to the owner Host failed (${label})`, error);
      win.close();
      return;
    }
    record.attachmentId = attachmentId;
    win.webContents.send(InternalChannels.DatabaseStartupState, state);
    win.webContents.postMessage(InternalChannels.ServicePort, payload, [port1]);
    deps.logger.info(`[task-window] attached to owner Host (${label}), pid=${host.pid}`);
  }

  function open(
    sender: WebContents,
    request: UntrustedOpenTaskWindowRequest,
    placement?: DesktopWindowSize,
    expected?: TaskWindowOpenContext,
    restored?: { alwaysOnTop: boolean },
  ): boolean {
    if (isRemoteTaskWindowRequest(request)) return false;
    const senderWindow = BrowserWindow.fromWebContents(sender);
    const ownerId = resolveTaskWindowOwnerId(senderWindow?.id ?? null, {
      ownerOfTaskWindow: (windowId) => records.get(windowId)?.ownerWindowId ?? null,
      isMainWindow: (windowId) => {
        const candidate = BrowserWindow.fromId(windowId);
        return Boolean(candidate && !candidate.isDestroyed() && deps.isMainWindow(candidate));
      },
    });
    const owner = ownerId == null ? null : BrowserWindow.fromId(ownerId);
    if (!owner || owner.isDestroyed()) {
      deps.logger.warn("[task-window] no owner window for the request");
      return false;
    }
    const host = deps.getWindowHost(owner.webContents.id);
    if (!host) {
      deps.logger.warn("[task-window] the owner window has no Local Host");
      return false;
    }
    const staleOwner =
      expected &&
      (senderWindow !== expected.senderWindow ||
        owner !== expected.owner ||
        host !== expected.host ||
        sender.isDestroyed() ||
        senderWindow?.isDestroyed() ||
        owner.isDestroyed());
    if (!deps.localWorkspacePaths(owner.id).has(request.workspacePath) || staleOwner) return false;

    for (const record of records.values()) {
      if (
        record.ownerWindowId === owner.id &&
        record.taskId === request.taskId &&
        record.workspacePath === request.workspacePath &&
        !record.win.isDestroyed()
      ) {
        if (request.view) {
          taskWindowViews.request(record, request.view);
        } else {
          if (record.win.isMinimized()) record.win.restore();
          record.win.show();
          record.win.focus();
        }
        return true;
      }
    }

    if (!restoration.canRemember(request)) {
      void dialog.showMessageBox(owner, {
        type: "info",
        message: "Close a task window before opening another.",
        detail: `Orvlet can keep up to ${MAX_RESTORED_TASK_WINDOWS} task windows for restoration.`,
        buttons: ["OK"],
      });
      return false;
    }

    const ownerBounds = owner.getBounds();
    const win = createBrowserWindow({
      iconPath: deps.iconPath,
      preloadPath: deps.preloadPath,
      windowKind: "task",
      title: request.title?.trim() || undefined,
      bootstrap: {
        restoreSession: false,
        supportsSettings: true,
        initialWorkspacePath: request.workspacePath,
        ...(request.workspacePath === deps.conversationWorkspaceDir() ? { initialWorkspacePurpose: "conversation" as const } : {}),
        initialTaskId: request.taskId,
        windowRole: "task",
        ...(request.view ? { initialView: request.view } : {}),
      },
      logger: deps.logger,
      initialDesktopZoomLevel: deps.initialDesktopZoomLevel(),
      initialWindowSize: placement ?? {
        width: TASK_WINDOW_WIDTH,
        height: TASK_WINDOW_HEIGHT,
        maximized: false,
        x: ownerBounds.x + TASK_WINDOW_CASCADE_OFFSET,
        y: ownerBounds.y + TASK_WINDOW_CASCADE_OFFSET,
      },
      currentApplicationLocale: deps.currentApplicationLocale,
      resolveBrowserViewOwner: deps.resolveBrowserViewOwner,
      reservePopupTab: deps.reservePopupTab,
    });
    const label = `task-${win.webContents.id}`;
    const record: TaskWindowRecord = {
      win,
      ownerWindowId: owner.id,
      host,
      taskId: request.taskId,
      workspacePath: request.workspacePath,
      ...(request.title ? { title: request.title } : {}),
      ...(request.view ? { view: request.view } : {}),
      rendererReady: false,
      attachmentId: null,
      alwaysOnTop: false,
    };
    records.set(win.id, record);
    if (restored?.alwaysOnTop) record.alwaysOnTop = applyTaskWindowAlwaysOnTop(win, true);
    win.webContents.on("did-start-loading", () => {
      taskWindowViews.rendererLoading(record);
    });
    const initial = descriptor(record);
    if (initial) restoration.remember(initial);
    attachDesktopWindowSizePersistence(win, async () => {
      const next = descriptor(record);
      if (next) restoration.remember(next);
    });
    attachStartupWindowReveal(win, label, deps.logger);
    if (request.title?.trim()) {
      win.on("page-title-updated", (event) => event.preventDefault());
    }

    win.webContents.on("dom-ready", () => attachServicePort(record, label));
    const hasOtherView = () =>
      [...records.values()].some(
        (other) =>
          other !== record &&
          other.taskId === record.taskId &&
          other.workspacePath === record.workspacePath &&
          !other.win.isDestroyed(),
      );
    const closeWithOwner = () => {
      record.closeReason = "owner-close";
      if (!win.isDestroyed()) win.close();
      else if (!hasOtherView()) restoration.forget(record);
    };
    const closeWithHost = () => {
      if (win.isDestroyed()) return;
      record.closeReason = "host-exit";
      win.close();
    };
    owner.once("closed", closeWithOwner);
    host.once("exit", closeWithHost);
    win.once("closed", () => {
      detach(record);
      records.delete(win.id);
      if (!hasOtherView()) {
        if (record.closeReason === "host-exit") restoration.suspend(record);
        else restoration.forget(record);
      }
      // If Host teardown preceded an intentional owner close, its later closed event removes the descriptor.
      if (record.closeReason !== "host-exit") owner.removeListener("closed", closeWithOwner);
      host.removeListener("exit", closeWithHost);
      deps.logger.info(`[task-window] closed (${label}); the task stays in its owner window`);
    });
    deps.logger.info(`[task-window] opened (${label}) for owner window ${owner.id}`);
    return true;
  }

  function register(ipcMain: {
    on(channel: string, listener: (event: { sender: WebContents }, payload: unknown) => void): unknown;
  }): void {
    ipcMain.on(DesktopWindowChannels.TaskWindowViewReady, (event) => {
        const sender = event.sender; if (sender.isDestroyed()) return;
        const win = BrowserWindow.fromWebContents(sender);
        const record = win ? records.get(win.id) : undefined;
        const owner = record ? BrowserWindow.fromId(record.ownerWindowId) : null;
        if (!win || win.isDestroyed() || !record || record.win !== win ||
          win.webContents !== sender || !owner || owner.isDestroyed() || owner.webContents.isDestroyed() ||
          !deps.isMainWindow(owner) || record.host.pid === undefined ||
          deps.getWindowHost(owner.webContents.id) !== record.host ||
          !deps.localWorkspacePaths(owner.id).has(record.workspacePath)
        ) return;
        taskWindowViews.rendererReady(record);
    });
    for (const channel of [PlatformChannels.RendererReady, PlatformChannels.SyncWindowTabs])
      ipcMain.on(channel, (event) => queueMicrotask(() => {
        if (!event.sender.isDestroyed()) ownerReady(event.sender);
      }));
    registerTaskWindowOpenIpc(ipcMain, {
      getWindowHost: deps.getWindowHost,
      isMainWindow: deps.isMainWindow,
      localWorkspacePaths: deps.localWorkspacePaths,
      ownerOfTaskWindow: (windowId) => records.get(windowId)?.ownerWindowId ?? null,
      logger: deps.logger,
      acknowledgeView: taskWindowViews.acknowledge,
      open: (sender, request, context) => { open(sender, request, undefined, context); },
    });
  }

  /** Always on top for a task window; never shows, focuses or raises it. Null for other windows. */
  function setAlwaysOnTop(win: BrowserWindow | null | undefined, value: boolean): boolean | null {
    const record = win ? records.get(win.id) : undefined;
    if (!record || record.win.isDestroyed()) return null;
    record.alwaysOnTop = applyTaskWindowAlwaysOnTop(record.win, value);
    const saved = descriptor(record);
    if (saved) restoration.remember(saved);
    return record.alwaysOnTop;
  }

  return {
    open,
    register,
    setAlwaysOnTop,
    toggleAlwaysOnTop: (win: BrowserWindow | null | undefined) => setAlwaysOnTop(win, !isTaskWindowAlwaysOnTop(win)),
    prepareQuit: () =>
      restoration.prepareQuit(
        [...records.values()].flatMap((record) => {
          const value = descriptor(record);
          return value ? [value] : [];
        }),
      ),
  };
}
