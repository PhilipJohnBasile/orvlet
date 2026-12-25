// Main-process glue for the native desktop edges (specs/native-desktop-edges.md): the per-window
// task summaries behind the Dock menu and the menu bar extra, file drag-out, Open at login and the
// notification action results. Main shows what each window's renderer reports and routes the
// user's choice back to that window; it never owns task state.
import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from "electron";
import type { NativeImage } from "electron";
import { startFileDrag } from "./desktopFileDrag.js";
import type { OrvletEngineActivity, OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineMonitorSnapshot } from "@orvlet/shared/orvlet-engine-monitor";
import { mergeWidgetLimits, type WidgetLimit } from "@orvlet/shared/widget-snapshot";
import {
  desktopMenuMessageIds,
  formatZodError,
  getDesktopMenuMessage,
  PlatformChannels,
  windowTaskMenuSummarySchema,
  type Locale,
  type OpenAtLoginState,
  type WindowTaskMenuSummary,
} from "@orvlet/shared";
import {
  buildDockMenuTemplate,
  buildMenuBarTemplate,
  menuBarTitleFor,
  mergeWindowTaskMenuSummaries,
  type TaskMenuTarget,
} from "./desktopNativeMenuTemplates.js";
import { MENU_BAR_ICON_POINTS, rasterizeMenuBarTemplateIcon } from "./desktopMenuBarIcon.js";
import {
  formatTrayTooltip,
  resolveTrayStatusState,
  type DesktopTrayStatusState,
} from "./trayStatusState.js";
import {
  MENU_LOG_LIMIT,
  orvletEngineDockProgress,
  orvletEngineDownloadMenuLines,
  orvletEngineLoadMenuModels,
  orvletEngineLogMenuLines,
  orvletEngineMemoryMenuLine,
  orvletEngineMenuStatus,
  orvletEngineRateLabel,
} from "./desktopEngineMenu.js";
import { createDockProgressBarProjector, type ProgressBarWindow } from "./desktopWindowLifecycle.js";
import { resolveOpenAtLoginState, UNSUPPORTED_OPEN_AT_LOGIN } from "./desktopLoginItem.js";
import {
  handleTaskNotificationActionResult,
  openTaskFromNotification,
} from "./desktopNotifications.js";
import { taskMenuSummaryForLock } from "./desktopAppLockSurfaces.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface DesktopNativeEdges {
  /** Rebuilds the Dock menu and the menu bar extra (after a language or summary change). */
  refreshMenus(): void;
  /** Settings → General → Show in menu bar (macOS). */
  setMenuBarExtraEnabled(enabled: boolean): void;
  /** The Orvlet Engine's generation rate in the menu bar extra's title (engine monitor). */
  setEngineActivity(activity: OrvletEngineActivity | undefined): void;
  /** Current unlocked waiting tasks merged across main windows (empty while app-locked). */
  getWaitingTasks(): readonly TaskMenuTarget[];
  /** Focuses the task's owning window and opens that exact task safely (never auto-approves). */
  openTask(target: TaskMenuTarget): void;
  /** Clears any active Dock download progress bar (engine or owner shutdown). */
  clearDockProgress(): void;
}

function createMenuBarTemplateImage(state: DesktopTrayStatusState = "idle"): NativeImage {
  const size = MENU_BAR_ICON_POINTS;
  const image = nativeImage.createFromBuffer(rasterizeMenuBarTemplateIcon(size, state), {
    width: size,
    height: size,
    scaleFactor: 1,
  });
  image.addRepresentation({
    scaleFactor: 2,
    width: size * 2,
    height: size * 2,
    buffer: rasterizeMenuBarTemplateIcon(size * 2, state),
  });
  image.setTemplateImage(true);
  return image;
}

export function installDesktopNativeEdges(options: {
  logger: Logger;
  getLocale: () => Locale;
  /** Makes sure a window exists and is in front, then starts a new task in it. */
  newTask: () => void;
  /** Shows the app (Open Orvlet). */
  showApp: () => void;
  quit: () => void;
  appIconPath: string;
  /** This instance's Orvlet Engine, shown in the menu bar extra (specs/orvlet-engine.md). */
  engine?: {
    state(): OrvletEngineSupervisorState;
    start(): Promise<unknown>;
    stop(): Promise<unknown>;
    unload(): Promise<unknown>;
    pauseAllDownloads(): Promise<unknown>;
    load(model: string): Promise<unknown>;
    /** Never starts the engine. */
    monitor(logLimit?: number): Promise<{ snapshot?: OrvletEngineMonitorSnapshot }>;
    /** Never starts the engine. */
    listModelsIfRunning(): Promise<OrvletEngineModel[] | undefined>;
  };
  /** Opens a Settings page in the most recent main window (the engine's monitor and settings). */
  openSettingsSection?: (section: "localModels" | "modelLibraryEngine") => void;
  /** Quick Entry… in the menu bar extra, while Quick Entry is on (specs/desktop-windows.md). */
  quickEntry?: { enabled(): boolean; show(): void };
  /** Row 2524: the menu bar's meeting transcript switch (specs/meetings.md). */
  meetingTranscript?: { active(): boolean; start(): void; stop(): void };
  /** The app lock's state: no task is listed while locked (specs/desktop-app-lock-v153-row-1025.md). */
  isAppLocked?: () => boolean;
  /** The merged task list changed (the widget snapshot writer, when widgets are configured). */
  onTaskSummaryChanged?: (summary: WindowTaskMenuSummary, locked: boolean, limits: WidgetLimit[]) => void;
  /** Live main windows eligible to project the macOS Dock download progress bar. */
  listMainWindows?: () => readonly ProgressBarWindow[];
}): DesktopNativeEdges {
  const summaries = new Map<number, WindowTaskMenuSummary>();
  let menuBarTray: Tray | null = null;
  let menuBarEnabled = false;
  let engineRate: string | undefined;
  let lastTrayStatusState: DesktopTrayStatusState = "idle";
  const trayIconsByState = new Map<DesktopTrayStatusState, NativeImage>();
  const getTrayImage = (state: DesktopTrayStatusState): NativeImage => {
    const existing = trayIconsByState.get(state);
    if (existing) return existing;
    const created = createMenuBarTemplateImage(state);
    trayIconsByState.set(state, created);
    return created;
  };
  // What the engine section shows beyond Main's state (specs/orvlet-engine.md, "Local models page and
  // menu bar"): read from a running engine only, when its process or model changed and after each
  // finished generation, at most once every 5 s.
  let engineDetails: { key: string; models?: OrvletEngineModel[]; snapshot?: OrvletEngineMonitorSnapshot } | null = null;
  let engineDetailsStale = false;
  let engineDetailsInFlight = false;
  let engineDetailsReadAt = 0;
  let engineDetailsTimer: ReturnType<typeof setTimeout> | undefined;
  const label = (id: Parameters<typeof getDesktopMenuMessage>[1]) =>
    getDesktopMenuMessage(options.getLocale(), id);

  const merged = () =>
    taskMenuSummaryForLock(
      mergeWindowTaskMenuSummaries(
        [...summaries.entries()]
          .sort(([left], [right]) => left - right)
          .map(([windowId, summary]) => ({ windowId, summary })),
      ),
      options.isAppLocked?.() === true,
    );

  const openTask = (target: TaskMenuTarget) => {
    const window = BrowserWindow.fromId(target.windowId);
    if (!window || window.isDestroyed()) {
      options.logger.warn("[task-menu] the task's window is gone");
      return;
    }
    openTaskFromNotification(window, target.taskId);
  };

  const dockEngineSection = (engine: NonNullable<typeof options.engine>) => {
    const state = engine.state();
    return {
      status: orvletEngineMenuStatus(state),
      available: state.process !== "unavailable",
      modelLoaded: state.process === "running" && Boolean(state.status?.model),
      unload: engineAction("unload", () => engine.unload()),
    };
  };

  const refreshDockMenu = () => {
    if (process.platform !== "darwin" || !app.dock) return;
    app.dock.setMenu(
      Menu.buildFromTemplate(
        buildDockMenuTemplate({
          label,
          summary: merged(),
          newTask: options.newTask,
          openTask,
          openApp: options.showApp,
          ...(options.quickEntry?.enabled() ? { quickEntry: () => options.quickEntry?.show() } : {}),
          ...(options.engine ? { engine: dockEngineSection(options.engine) } : {}),
        }),
      ),
    );
  };

  const refreshMenuBar = () => {
    if (!menuBarTray) return;
    const summary = merged();
    const counts = {
      runningCount: summary.running.length,
      waitingCount: summary.waiting.length,
      unreadCount: summary.unread.length,
    };
    const nextState = resolveTrayStatusState(counts);
    if (process.platform === "darwin" && nextState !== lastTrayStatusState) {
      menuBarTray.setImage(getTrayImage(nextState));
      lastTrayStatusState = nextState;
    }
    // Tray titles exist only in the macOS menu bar.
    if (process.platform === "darwin") menuBarTray.setTitle(menuBarTitleFor(summary, engineRate));
    const engineState = options.engine?.state();
    const residentModelName =
      engineState?.process === "running" ? engineState.status?.model?.name?.trim() || engineState.status?.model?.id : undefined;
    menuBarTray.setToolTip(
      formatTrayTooltip(label(desktopMenuMessageIds.trayTooltip), nextState, counts, residentModelName),
    );
    menuBarTray.setContextMenu(
      Menu.buildFromTemplate(
        buildMenuBarTemplate({
          label,
          summary,
          newTask: options.newTask,
          openApp: options.showApp,
          quit: options.quit,
          openTask,
          ...(options.engine ? { engine: engineSection(options.engine) } : {}),
          ...(options.quickEntry?.enabled() ? { quickEntry: () => options.quickEntry?.show() } : {}),
          ...(options.meetingTranscript
            ? {
                meetingTranscript: {
                  active: options.meetingTranscript.active(),
                  start: options.meetingTranscript.start,
                  stop: options.meetingTranscript.stop,
                },
              }
            : {}),
        }),
      ),
    );
  };

  const engineAction = (name: string, action: () => Promise<unknown>) => () => {
    void action().catch((error: unknown) =>
      options.logger.warn(`[menu-bar] Orvlet Engine ${name} failed:`, error),
    );
  };
  const engineDetailsKey = (state: OrvletEngineSupervisorState) =>
    `${state.generation}|${state.process}|${state.status?.model?.id ?? ""}|${state.status?.loadingModel ?? ""}`;
  const readEngineDetails = (engine: NonNullable<typeof options.engine>) => {
    const state = engine.state();
    if (state.process !== "running") {
      engineDetails = null;
      return;
    }
    const key = engineDetailsKey(state);
    if (engineDetails?.key === key && !engineDetailsStale) return;
    if (engineDetailsInFlight || engineDetailsTimer) return;
    const wait = engineDetailsReadAt + 5_000 - Date.now();
    if (wait > 0) {
      engineDetailsTimer = setTimeout(() => {
        engineDetailsTimer = undefined;
        refreshMenuBar();
      }, wait);
      return;
    }
    engineDetailsInFlight = true;
    engineDetailsStale = false;
    engineDetailsReadAt = Date.now();
    void Promise.all([
      engine.listModelsIfRunning().catch(() => undefined),
      engine.monitor(MENU_LOG_LIMIT).then((answer) => answer.snapshot).catch(() => undefined),
    ])
      .then(([models, snapshot]) => {
        engineDetails = { key, ...(models ? { models } : {}), ...(snapshot ? { snapshot } : {}) };
      })
      .finally(() => {
        engineDetailsInFlight = false;
        refreshMenuBar();
      });
  };

  const engineSection = (engine: NonNullable<typeof options.engine>) => {
    const state = engine.state();
    readEngineDetails(engine);
    const details = engineDetails?.key === engineDetailsKey(state) ? engineDetails : null;
    const memoryLine = details?.snapshot ? orvletEngineMemoryMenuLine(state, details.snapshot.system) : undefined;
    const openSettingsSection = options.openSettingsSection;
    return {
      status: orvletEngineMenuStatus(state),
      available: state.process !== "unavailable",
      running: state.process === "running" || state.process === "starting",
      modelLoaded: Boolean(state.status?.model),
      start: engineAction("start", () => engine.start()),
      stop: engineAction("stop", () => engine.stop()),
      unload: engineAction("unload", () => engine.unload()),
      downloads: orvletEngineDownloadMenuLines(state.downloads),
      pauseDownloads: engineAction("pause downloads", () => engine.pauseAllDownloads()),
      ...(memoryLine ? { memoryLine } : {}),
      ...(details?.models ? { models: orvletEngineLoadMenuModels(details.models, state.status?.model?.id ?? undefined) } : {}),
      load: (modelId: string) => engineAction("load", () => engine.load(modelId))(),
      ...(details?.snapshot ? { logLines: orvletEngineLogMenuLines(details.snapshot.logs) } : {}),
      ...(openSettingsSection
        ? {
            openMonitor: () => openSettingsSection("modelLibraryEngine"),
            openSettings: () => openSettingsSection("localModels"),
          }
        : {}),
    };
  };

  const dockProgress = createDockProgressBarProjector({
    listWindows: () => options.listMainWindows?.() ?? [],
  });

  const syncDockDownloadProgress = () => {
    if (!options.engine) {
      dockProgress.update(null);
      return;
    }
    const engineState = options.engine.state();
    const ratio =
      engineState.process === "running"
        ? orvletEngineDockProgress(engineState.downloads)
        : null;
    dockProgress.update(ratio);
  };

  const refreshMenus = () => {
    refreshDockMenu();
    refreshMenuBar();
    syncDockDownloadProgress();
    // macOS widgets read the same task list and the windows' provider limits (specs/macos-widgets.md).
    if (options.onTaskSummaryChanged) {
      const limits = mergeWidgetLimits(
        [...summaries.entries()].sort(([left], [right]) => left - right).map(([, summary]) => summary.limits),
      );
      options.onTaskSummaryChanged(merged(), options.isAppLocked?.() === true, limits);
    }
  };

  const setMenuBarExtraEnabled = (enabled: boolean) => {
    // macOS menu bar extra (Apple Silicon macOS desktop only).
    menuBarEnabled = enabled && process.platform === "darwin";
    if (!menuBarEnabled) {
      menuBarTray?.destroy();
      menuBarTray = null;
      lastTrayStatusState = "idle";
      engineDetails = null;
      clearTimeout(engineDetailsTimer);
      engineDetailsTimer = undefined;
      return;
    }
    if (menuBarTray) return;
    try {
      lastTrayStatusState = "idle";
      menuBarTray = new Tray(getTrayImage("idle"));
    } catch (error) {
      options.logger.warn("[menu-bar] failed to create the menu bar extra", error);
      menuBarTray = null;
      return;
    }
    refreshMenuBar();
  };

  const forgetWindow = (windowId: number) => {
    dockProgress.onWindowClosed(windowId);
    if (summaries.delete(windowId)) refreshMenus();
  };
  app.on("browser-window-created", (_event, window) => {
    const windowId = window.id;
    dockProgress.onWindowCreated();
    window.once("closed", () => forgetWindow(windowId));
  });

  ipcMain.on(PlatformChannels.SyncWindowTaskMenuSummary, (event, payload: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return;
    const parsed = windowTaskMenuSummarySchema.safeParse(payload);
    if (!parsed.success) {
      options.logger.warn("[task-menu] invalid summary:", formatZodError(parsed.error));
      return;
    }
    summaries.set(window.id, parsed.data);
    refreshMenus();
  });

  ipcMain.on(PlatformChannels.TaskNotificationActionResult, (event, payload: unknown) =>
    handleTaskNotificationActionResult(event, payload, options.logger),
  );

  ipcMain.on(PlatformChannels.StartFileDrag, (event, payload: unknown) => {
    void startFileDrag(event, payload, options);
  });

  const readOpenAtLogin = async (): Promise<OpenAtLoginState> =>
    resolveOpenAtLoginState({
      packaged: app.isPackaged,
      platform: process.platform,
      read: () => app.getLoginItemSettings(),
    });
  ipcMain.handle(PlatformChannels.GetOpenAtLogin, () => readOpenAtLogin());
  ipcMain.handle(PlatformChannels.SetOpenAtLogin, async (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Open at login expects true or false.");
    const current = await readOpenAtLogin();
    if (!current.supported) return UNSUPPORTED_OPEN_AT_LOGIN;
    app.setLoginItemSettings({ openAtLogin: enabled });
    const next = await readOpenAtLogin();
    options.logger.info(`[login-item] open at login ${next.openAtLogin ? "on" : "off"}`);
    return next;
  });

  refreshMenus();
  /** Only the title follows the engine's rate; the menus are rebuilt on state changes. */
  let engineGenerating = false;
  const setEngineActivity = (activity: OrvletEngineActivity | undefined) => {
    // A finished generation adds log entries: the next menu shows them (at most every 5 s).
    const generating = activity?.generating === true;
    if (engineGenerating && !generating && menuBarTray) {
      engineDetailsStale = true;
      refreshMenuBar();
    }
    engineGenerating = generating;
    const next = orvletEngineRateLabel(activity);
    if (next === engineRate) return;
    engineRate = next;
    menuBarTray?.setTitle(menuBarTitleFor(merged(), engineRate));
  };

  return {
    refreshMenus,
    setMenuBarExtraEnabled,
    setEngineActivity,
    getWaitingTasks: () => merged().waiting,
    openTask,
    clearDockProgress: () => dockProgress.clear(),
  };
}
