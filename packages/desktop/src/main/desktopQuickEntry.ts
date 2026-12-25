/* eslint-disable max-lines -- Existing file is slightly over the 400-line guidance; splitting it is a separate refactor. */
// Quick Entry (specs/desktop-windows.md, section 3): an optional global shortcut that shows a small
// floating panel. The panel has no service connection; Main queues its text for a main window,
// whose renderer starts the task through its own workspace connection. In a panel conversation
// ("ask"), Main relays the owning window's bounded projection of the task to the panel and the
// panel's follow-ups to that window; Main keeps only the latest view, never task state of its own.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  DesktopWindowChannels,
  quickEntryPresetSchema,
  quickEntryStatusContextSchema,
  quickEntrySubmitSchema,
  quickEntryTargetSchema,
  type PendingQuickEntry,
  type QuickEntryPreset,
  type QuickEntryStatusContext,
  type QuickEntryTarget,
} from "@orvlet/shared";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { createQuickEntryConversation, QUICK_ENTRY_CONVERSATION_HEIGHT } from "./desktopQuickEntryConversation.js";
import { createQuickEntryShortcutRegistration } from "./desktopQuickEntryShortcut.js";
export { createQuickEntryShortcutRegistration } from "./desktopQuickEntryShortcut.js";

export { QUICK_ENTRY_CONVERSATION_HEIGHT, QUICK_ENTRY_WINDOW_CLOSED } from "./desktopQuickEntryConversation.js";

export const QUICK_ENTRY_PANEL_WIDTH = 606;
export const QUICK_ENTRY_PANEL_HEIGHT = 212;

import type { GlobalShortcutLike, QuickEntrySettings } from "./desktopQuickEntryTypes.js";
export type { GlobalShortcutLike, QuickEntrySettings } from "./desktopQuickEntryTypes.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

/**
 * The global shortcut registration, separated from Electron for unit tests. Registered only while
 * enabled and not suspended (a shortcut is being recorded); the previous accelerator is always
 * unregistered before a new one is registered.
 */
/** Where the panel appears: centered horizontally, a little below the top of the work area. */
export function resolveQuickEntryPanelBounds(
  workArea: {
    x: number;
    y: number;
    width: number;
    height: number;
  },
  panelHeight = QUICK_ENTRY_PANEL_HEIGHT,
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(QUICK_ENTRY_PANEL_WIDTH, workArea.width);
  const height = Math.min(panelHeight, workArea.height);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + Math.min(workArea.height * 0.2, workArea.height - height)),
    width,
    height,
  };
}

interface ElectronApi {
  BrowserWindow: typeof BrowserWindow;
  screen: {
    getCursorScreenPoint(): { x: number; y: number };
    getDisplayNearestPoint(point: { x: number; y: number }): {
      workArea: { x: number; y: number; width: number; height: number };
    };
  };
  ipcMain: {
    on(channel: string, listener: (event: IpcMainEvent, payload: unknown) => void): unknown;
    handle(channel: string, listener: (event: IpcMainInvokeEvent) => unknown): unknown;
  };
  nativeTheme: { shouldUseDarkColors: boolean };
  globalShortcut: GlobalShortcutLike;
  isPackaged: boolean;
}

/**
 * The Quick Entry feature in Main: the shortcut registration, the panel window, the target reported
 * by main windows and the queue of submitted texts.
 */
export function createDesktopQuickEntry(deps: {
  electron: ElectronApi;
  preloadPath: string;
  logger: Logger;
  restrictNavigation: (win: BrowserWindow) => void;
  /** Main windows in the order Main lists them. */
  listMainWindows: () => BrowserWindow[];
  isMainWindow: (webContentsId: number) => boolean;
  /** Creates the first main window when none exists (it takes the queue when its renderer is up). */
  ensureMainWindow: () => void;
  /** Focuses `window` and opens the task there, like a notification click (Open in Orvlet). */
  openTask?: (window: BrowserWindow, taskId: string) => void;
  /** Read-only status context for the panel header (waiting approvals + resident local model). */
  getStatusContext?: () => QuickEntryStatusContext;
  /** Focuses/opens the first waiting task in its owning window safely (never auto-approves). */
  openFirstWaitingTask?: () => void;
}) {
  const { electron } = deps;
  let panel: BrowserWindow | null = null;
  let panelReady = false;
  let showWhenReady = false;
  /** Last reported target and the window that reported it. */
  let lastTarget: { target: QuickEntryTarget; webContentsId: number } | null = null;
  const queue: (PendingQuickEntry & { webContentsId: number | null })[] = [];
  /** `/command` ask presets (row 2451), validated when Settings changes. */
  let presets: readonly QuickEntryPreset[] = [];
  // The panel conversation (specs/desktop-windows.md, section 3).
  const chat = createQuickEntryConversation({
    logger: deps.logger,
    isMainWindow: deps.isMainWindow,
    listMainWindows: deps.listMainWindows,
    ...(deps.openTask ? { openTask: deps.openTask } : {}),
    panel: () => (panel && !panel.isDestroyed() ? { window: panel, ready: panelReady } : null),
    enqueue: (entry) => queue.push(entry),
    deliverQuietly: (webContentsId) => deliverQuietly(webContentsId),
    hide: () => hide(),
  });

  const registration = createQuickEntryShortcutRegistration({
    globalShortcut: electron.globalShortcut,
    onTrigger: () => toggle(),
    logger: deps.logger,
  });

  function loadPanel(win: BrowserWindow): void {
    const rendererUrl = process.env["ELECTRON_RENDERER_URL"];
    if (!electron.isPackaged && rendererUrl) {
      void win.loadURL(`${rendererUrl}/quick-entry.html`);
    } else {
      void win.loadFile(join(import.meta.dirname, "../renderer/quick-entry.html"));
    }
  }

  function createPanel(): BrowserWindow {
    const win = new electron.BrowserWindow({
      width: QUICK_ENTRY_PANEL_WIDTH,
      height: QUICK_ENTRY_PANEL_HEIGHT,
      show: false,
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      // A non-activating panel: typing works without bringing Orvlet's other windows forward.
      // Panels, vibrancy and see-through backgrounds are macOS window features; Linux gets an
      // opaque window in the current theme.
      ...(process.platform === "darwin"
        ? {
            type: "panel" as const,
            vibrancy: "popover" as const,
            visualEffectState: "active" as const,
            backgroundColor: "#00000000",
          }
        : { backgroundColor: electron.nativeTheme.shouldUseDarkColors ? "#1f1f1f" : "#ffffff" }),
      hiddenInMissionControl: true,
      title: "Quick Entry",
      webPreferences: {
        preload: deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: true,
      },
    });
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, "floating");
    deps.restrictNavigation(win);
    win.on("blur", () => hide());
    win.webContents.once("did-finish-load", () => {
      panelReady = true;
      if (showWhenReady) {
        showWhenReady = false;
        show();
      }
    });
    win.on("closed", () => {
      if (panel === win) {
        panel = null;
        panelReady = false;
        showWhenReady = false;
      }
    });
    loadPanel(win);
    return win;
  }

  function show(): void {
    if (!panel || panel.isDestroyed()) {
      panel = createPanel();
    }
    if (!panelReady) {
      showWhenReady = true;
      return;
    }
    const cursor = electron.screen.getCursorScreenPoint();
    const { workArea } = electron.screen.getDisplayNearestPoint(cursor);
    panel.setBounds(
      resolveQuickEntryPanelBounds(workArea, chat.active() ? QUICK_ENTRY_CONVERSATION_HEIGHT : QUICK_ENTRY_PANEL_HEIGHT),
    );
    panel.webContents.send(DesktopWindowChannels.QuickEntryAvailable, currentTarget());
    chat.emit();
    panel.show();
    panel.focus();
  }

  function hide(): void {
    showWhenReady = false;
    if (panel && !panel.isDestroyed() && panel.isVisible()) {
      panel.hide();
    }
  }

  function toggle(): void {
    if (panel && !panel.isDestroyed() && panel.isVisible()) {
      hide();
      return;
    }
    show();
  }

  function currentTarget(): QuickEntryTarget | null {
    if (!lastTarget) return null;
    return deps.isMainWindow(lastTarget.webContentsId) ? lastTarget.target : null;
  }

  /** Tells a main window that entries wait, without bringing it forward (panel conversations). */
  function deliverQuietly(webContentsId: number | null): void {
    const windows = deps.listMainWindows().filter((win) => !win.isDestroyed());
    if (windows.length === 0) {
      deps.ensureMainWindow();
      return;
    }
    const targetWindow = windows.find((win) => win.webContents.id === webContentsId) ?? windows[0]!;
    targetWindow.webContents.send(DesktopWindowChannels.QuickEntryAvailable);
  }

  function deliver(): void {
    const windows = deps.listMainWindows().filter((win) => !win.isDestroyed());
    if (windows.length === 0) {
      deps.ensureMainWindow();
      return;
    }
    const targetWindow =
      windows.find((win) => win.webContents.id === lastTarget?.webContentsId) ?? windows[0]!;
    if (targetWindow.isMinimized()) targetWindow.restore();
    targetWindow.show();
    targetWindow.focus();
    targetWindow.webContents.send(DesktopWindowChannels.QuickEntryAvailable);
  }

  function register(): void {
    electron.ipcMain.on(DesktopWindowChannels.SyncQuickEntryTarget, (event, payload) => {
      const webContentsId = event.sender.id;
      if (!deps.isMainWindow(webContentsId)) return;
      if (payload === null) {
        if (lastTarget?.webContentsId === webContentsId) lastTarget = null;
        return;
      }
      const result = quickEntryTargetSchema.safeParse(payload);
      if (!result.success) {
        deps.logger.warn("[quick-entry] invalid target payload");
        return;
      }
      lastTarget = { target: result.data, webContentsId };
    });
    electron.ipcMain.handle(DesktopWindowChannels.GetQuickEntryTarget, () => currentTarget());
    electron.ipcMain.handle(DesktopWindowChannels.GetQuickEntryPresets, () => presets);
    electron.ipcMain.handle(DesktopWindowChannels.GetQuickEntryStatus, () => registration.status());
    electron.ipcMain.handle(DesktopWindowChannels.GetQuickEntryContext, (event) => {
      if (!panel || event.sender.id !== panel.webContents.id) return null;
      const raw = deps.getStatusContext?.() ?? { waitingCount: 0 };
      const parsed = quickEntryStatusContextSchema.safeParse(raw);
      return parsed.success ? parsed.data : { waitingCount: 0 };
    });
    electron.ipcMain.on(DesktopWindowChannels.OpenQuickEntryWaiting, (event) => {
      if (!panel || event.sender.id !== panel.webContents.id) return;
      if (!deps.openFirstWaitingTask) return;
      hide();
      deps.openFirstWaitingTask();
    });
    electron.ipcMain.on(DesktopWindowChannels.CloseQuickEntry, (event) => {
      if (panel && event.sender.id === panel.webContents.id) hide();
    });
    electron.ipcMain.on(DesktopWindowChannels.SubmitQuickEntry, (event, payload) => {
      if (!panel || event.sender.id !== panel.webContents.id) return;
      const result = quickEntrySubmitSchema.safeParse(payload);
      if (!result.success) {
        deps.logger.warn("[quick-entry] invalid submission");
        return;
      }
      if (result.data.mode === "ask") {
        // `/command` presets (row 2451): Main resolves the command against the presets it was told,
        // so the panel cannot bind a model or prompt the user did not configure.
        const requested = result.data.preset
          ? presets.find((preset) => preset.command === result.data.preset)
          : undefined;
        if (result.data.preset && !requested) {
          deps.logger.warn(`[quick-entry] unknown preset /${result.data.preset}`);
          return;
        }
        chat.ask(result.data.text, currentTarget(), lastTarget?.webContentsId ?? null, {
          ...(requested ? { preset: requested } : {}),
          ...(result.data.image ? { image: result.data.image } : {}),
        });
        return;
      }
      hide();
      const target = currentTarget();
      queue.push({
        id: randomUUID(),
        text: result.data.text,
        target,
        webContentsId: target ? (lastTarget?.webContentsId ?? null) : null,
      });
      deps.logger.info("[quick-entry] queued a task for a main window");
      deliver();
    });
    electron.ipcMain.handle(DesktopWindowChannels.TakeQuickEntries, (event) => {
      const webContentsId = event.sender.id;
      if (!deps.isMainWindow(webContentsId)) return [];
      const mainWindowIds = new Set(deps.listMainWindows().map((win) => win.webContents.id));
      const taken: PendingQuickEntry[] = [];
      for (let index = 0; index < queue.length; ) {
        const entry = queue[index]!;
        // An entry addressed to a window that no longer exists goes to whichever window asks.
        if (
          entry.webContentsId === null ||
          entry.webContentsId === webContentsId ||
          !mainWindowIds.has(entry.webContentsId)
        ) {
          queue.splice(index, 1);
          // A follow-up or end whose owner window is gone is dropped, never handed to another window.
          if ((entry.kind === "send" || entry.kind === "end") && entry.webContentsId !== webContentsId) continue;
          // The window that takes a conversation's start owns its task.
          if (entry.kind === "ask" && entry.conversationId) chat.takenBy(entry.conversationId, webContentsId);
          taken.push({
            id: entry.id,
            text: entry.text,
            target: entry.target,
            ...(entry.kind ? { kind: entry.kind } : {}),
            ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
            ...(entry.taskId ? { taskId: entry.taskId } : {}),
            ...(entry.preset ? { preset: entry.preset } : {}),
            ...(entry.image ? { image: entry.image } : {}),
          });
        } else {
          index += 1;
        }
      }
      return taken;
    });
    chat.register(electron.ipcMain);
  }

  return {
    register,
    toggle,
    /** Shows the panel (the menu bar extra's Quick Entry…); a visible panel stays up. */
    show,
    isPanel: (win: { id: number } | null | undefined) =>
      Boolean(win && panel && !panel.isDestroyed() && panel.id === win.id),
    applySettings(settings: QuickEntrySettings): void {
      registration.apply(settings);
      const parsed = settings.presets
        ? quickEntryPresetSchema.array().max(24).safeParse(settings.presets)
        : undefined;
      if (parsed && !parsed.success) deps.logger.warn("[quick-entry] ignored invalid presets");
      presets = parsed?.success ? parsed.data : [];
      if (!settings.enabled && panel && !panel.isDestroyed()) {
        panel.destroy();
        panel = null;
        panelReady = false;
      }
    },
    setSuspended: (suspended: boolean) => registration.setSuspended(suspended),
    dispose(): void {
      registration.dispose();
      if (panel && !panel.isDestroyed()) panel.destroy();
      panel = null;
    },
  };
}
