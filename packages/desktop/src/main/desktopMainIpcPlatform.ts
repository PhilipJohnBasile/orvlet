/* eslint-disable max-lines -- the single desktop IPC platform surface keeps every bridge handler together. */
import { scanOtherAgentUsage } from "@orvlet/shared/other-agent-usage-node";
import { readTraceSummary } from "./traceSummaryFile.js";
import type { AppSettingsPatch } from "@orvlet/shared";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, type WebContents } from "electron";
import { EMBEDDED_BROWSER_PARTITION } from "./embeddedBrowserPartition.js";
import {
  selectedTextAiActionCompletionSchema,
  type SelectedTextAiActionCompletion,
} from "@orvlet/shared/selected-text-ai-actions";
import { readOrvletStdioTapDevState } from "@orvlet/services/node";
import { resolveAndListFilesFolder } from "@orvlet/services/files-folder/filesFolder";
import { homedir } from "node:os";
import {
  DesktopCommandIds,
  appSettingsPatchSchema,
  formatZodError,
  localeSchema,
  nonEmptyStringSchema,
  PlatformChannels,
  rendererLogPayloadSchema,
  stringArraySchema,
  type DesktopCommandId,
  type Locale,
  type LoadCliMcpFromUserDirectoryRequest,
  type MigrateLegacyCommonMcpRequest,
  type OpenInEditorOptions,
  type SaveCliMcpToUserDirectoryRequest,
  type CreateTempTextAttachmentRequest,
  type PrepareImageAttachmentRequest,
  type WindowControlsOverlayReadyPayload,
} from "@orvlet/shared";
import {
  lmStudioCliLoadRequestSchema,
  type LmStudioCliLoadRequest,
} from "@orvlet/shared/lmStudioSpeculativeLoad";
import { getInstalledEditors } from "./editors.js";
import { exportLogs } from "./exportLogs.js";
import { createLocalStorageResiduePurge } from "./localStorageResiduePurge.js";
import { openInEditor } from "./openInEditor.js";
import { handleNotificationSoundOp } from "./desktopNotificationSoundOps.js";
import { getNotificationSoundCatalog } from "./desktopNotificationSoundCatalog.js";
import { runLocalFileAction } from "./localFileAction.js";
import { editTextInExternalEditor } from "./externalEditor.js";
import {
  openResourceManager,
  getResourceUsageSnapshot,
  setResourceUsageSamplingActive,
} from "./resourceManagerWindow.js";
import { registerResourceManagerStorageIpc } from "./resourceManagerStorage.js";
import { syncWindowControlsOverlayForZoomLevel } from "./desktopWindowButtonPosition.js";
import { resolveDesktopZoomLevelFromFactor } from "./desktopZoom.js";
import { resolveDesktopWindowChromeState } from "./desktopWindowChromeState.js";
import { handleWindowUnreadCountSync } from "./desktopWindowLifecycle.js";
import {
  captureWindowScreenshot,
  handleOpenPrivacyAndSecuritySettings,
  openPathInFileManager,
} from "./desktopMainIpcHelpers.js";
import {
  registerDesktopBrowserIpcHandlers,
  type AttachBrowserGuest,
  type ReportBrowserScreenshotSurfaceReady,
  type UpdateBrowserGuestViewport,
  type BrowserViewResidencyIpcHandlers,
} from "./desktopBrowserViewIpc.js";
import {
  loadCliMcpFromUserDirectory,
  migrateLegacyCommonMcp,
  saveCliMcpToUserDirectory,
} from "./mcpUserDirectory/index.js";
import {
  claudeCodeMcpSetEnabledSchema,
  listClaudeCodeMcpServers,
  setClaudeCodeMcpServerEnabled,
} from "./mcpUserDirectory/claudeCode.js";
import { createTempTextAttachment } from "./tempTextAttachment.js";
import { prepareImageAttachment } from "./prepareImageAttachment.js";
import { probeAttachmentAccess, resolveAttachmentAccessFs } from "./attachmentAccessProbe.js";
import { registerDesktopSaveFileIpcHandler } from "./desktopSaveFile.js";
import { registerTemporaryChatCountIpc } from "./temporaryChatRegistry.js";
import { registerDesktopPrintToPdfIpcHandler } from "./desktopPrintToPdf.js";
import { registerDesktopPerformanceTraceIpc } from "./desktopPerformanceTrace.js";
import { registerSupportBundleIpc } from "./desktopSupportBundle.js";

export { handleOpenPrivacyAndSecuritySettings };

function requireNativeFileChooserOwner(sender: WebContents): BrowserWindow {
  if (!sender.isDestroyed()) {
    const owner = BrowserWindow.fromWebContents(sender);
    if (owner && !owner.isDestroyed() && owner.webContents === sender) return owner;
  }
  throw new Error("The window that requested the file chooser is no longer available.");
}

/** Main parents each chooser to its IPC sender and refuses results after that owner is lost. */
export function registerNativeFileChooserIpcHandlers() {
  ipcMain.handle(PlatformChannels.SelectDirectory, async (event) => {
    const owner = requireNativeFileChooserOwner(event.sender);
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openDirectory", "createDirectory"],
    });
    if (requireNativeFileChooserOwner(event.sender) !== owner) {
      throw new Error("The window that requested the file chooser has changed.");
    }
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  // The Files folder (specs/files-folder.md, row 2517): the setting is a user path, resolved here;
  // unknown values mean the default. The listing never follows symlinks or returns hidden entries.
  ipcMain.handle(PlatformChannels.EnsureFilesFolder, async (_event, setting: unknown) => {
    const { folder } = await resolveAndListFilesFolder(typeof setting === "string" ? setting : "", homedir());
    return folder;
  });

  ipcMain.handle(PlatformChannels.ListFilesFolder, async (_event, setting: unknown) =>
    resolveAndListFilesFolder(typeof setting === "string" ? setting : "", homedir()),
  );

  ipcMain.handle(PlatformChannels.SelectFile, async (event) => {
    const owner = requireNativeFileChooserOwner(event.sender);
    const result = await dialog.showOpenDialog(owner, { properties: ["openFile"] });
    if (requireNativeFileChooserOwner(event.sender) !== owner) {
      throw new Error("The window that requested the file chooser has changed.");
    }
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  // Row 3117: other coding agents' local session histories, read-only; only token counts, model ids and
  // recorded costs leave the files (specs/other-agent-usage.md). The window sends only a time window.
  ipcMain.handle(PlatformChannels.OtherAgentUsageScan, async (_event, options: unknown) => {
    const sinceMs = options && typeof options === "object" && typeof (options as { sinceMs?: unknown }).sinceMs === "number" ? (options as { sinceMs: number }).sinceMs : null;
    return scanOtherAgentUsage({ sinceMs: sinceMs !== null && Number.isFinite(sinceMs) && sinceMs >= 0 ? sinceMs : null });
  });

  // Row 3204: the user picks one local OTLP/JSON trace file; Main reads and summarizes it (specs/task-run-trace-export.md).
  ipcMain.handle(PlatformChannels.TraceSummaryOpen, async (event) => {
    const owner = requireNativeFileChooserOwner(event.sender);
    const picked = await dialog.showOpenDialog(owner, { properties: ["openFile"], filters: [{ name: "OTLP/JSON trace", extensions: ["json"] }] });
    if (picked.canceled || picked.filePaths.length === 0) return { status: "canceled" } as const;
    return readTraceSummary(picked.filePaths[0]!);
  });

  ipcMain.handle(PlatformChannels.SelectFiles, async (event) => {
    const owner = requireNativeFileChooserOwner(event.sender);
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openFile", "multiSelections"],
    });
    if (requireNativeFileChooserOwner(event.sender) !== owner) {
      throw new Error("The window that requested the file chooser has changed.");
    }
    return result.canceled || result.filePaths.length === 0 ? [] : result.filePaths;
  });
}

export function registerPlatformIpcHandlers(options: {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
  applyApplicationLocale: (locale: Locale) => Promise<void>;
  resolveSystemLocale: () => Locale;
  focusWorkspaceInExistingWindow: (
    path: string,
    extra?: { skipWindowId?: number },
  ) => { activated: boolean; winId?: number };
  windowWorkspaceMap: Map<number, Set<string>>;
  windowUnreadCountMap: Map<number, number>;
  executeDesktopCommand: (
    command: DesktopCommandId,
    senderWindow?: BrowserWindow | null,
  ) => Promise<unknown>;
  /** Main-owned LM Studio CLI process; the signal is aborted when its renderer is destroyed. */
  runLmStudioCliLoad: (request: LmStudioCliLoadRequest, signal: AbortSignal) => Promise<void>;
  syncTaskRealtimeWorkspaceKeys: (windowId: number, workspaceKeys: Iterable<string>) => void;
  getDesktopSessionActivity: () => {
    runningAgentSessionCount: number;
  };
  syncAppSettings: (patch: AppSettingsPatch) => void;
  /** Selected-text Service result plus its sender; the owning main process validates the pending request and owner ID. */
  completeSelectedTextAiAction?: (completion: SelectedTextAiActionCompletion, senderWebContentsId: number) => void;
  /** Shortcut settings-page recording mode switch: when true, main restores the menu item whose accelerator was removed for configuration. */
  setShortcutRecordingActive?: (active: boolean, ownerWebContentsId?: number | null) => void;
  /** CDP-on-guest pivot: the guest webContentsId reported by the renderer's `<webview>` → main attach. */
  attachBrowserGuest?: AttachBrowserGuest;
  /** Renderer idle size change → the controlled tab of the current window. */
  updateBrowserGuestViewport?: UpdateBrowserGuestViewport;
  /** Background screenshot surface-ready reported by the trusted owner renderer. */
  reportBrowserScreenshotSurfaceReady?: ReportBrowserScreenshotSurfaceReady;
  /** Browser tab close, suspend, restore, and restart shell IPC. */
  browserViewResidencyHandlers?: BrowserViewResidencyIpcHandlers;
}) {
  registerNativeFileChooserIpcHandlers();

  registerDesktopSaveFileIpcHandler(options.logger);
  registerTemporaryChatCountIpc();
  registerDesktopPrintToPdfIpcHandler(options.logger);
  registerDesktopPerformanceTraceIpc(options.logger);
  registerSupportBundleIpc(options.logger);

  ipcMain.handle(
    PlatformChannels.CreateTempTextAttachment,
    async (_event, payload: CreateTempTextAttachmentRequest) => {
      return createTempTextAttachment(payload);
    },
  );
  ipcMain.handle(PlatformChannels.PrepareImageAttachment, async (_event, payload: PrepareImageAttachmentRequest) =>
    prepareImageAttachment(payload),
  );
  // specs/attachment-privacy-blocks.md: read probes only; no permission request.
  ipcMain.handle(PlatformChannels.ProbeAttachmentAccess, async (_event, payload: unknown) => {
    const paths =
      payload && typeof payload === "object" && Array.isArray((payload as { paths?: unknown }).paths)
        ? (payload as { paths: unknown[] }).paths
        : [];
    return probeAttachmentAccess(paths, { fs: resolveAttachmentAccessFs({ isPackaged: app.isPackaged, env: process.env }) });
  });
  ipcMain.handle(PlatformChannels.OpenPrivacyAndSecuritySettings, (_event, pane: unknown) =>
    handleOpenPrivacyAndSecuritySettings(pane),
  );

  registerDesktopBrowserIpcHandlers(
    options.attachBrowserGuest,
    options.updateBrowserGuestViewport,
    options.logger,
    options.reportBrowserScreenshotSurfaceReady,
    options.browserViewResidencyHandlers,
    { browserSession: session.fromPartition(EMBEDDED_BROWSER_PARTITION) },
  );

  ipcMain.handle(PlatformChannels.ActivateOrSetWorkspace, (event, path: string) => {
    const validatedPath = nonEmptyStringSchema.parse(path);
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const activated = options.focusWorkspaceInExistingWindow(validatedPath, {
      skipWindowId: senderWin?.id,
    });
    if (activated.activated) {
      return { activated: true };
    }

    if (senderWin) {
      let pathSet = options.windowWorkspaceMap.get(senderWin.id);
      if (!pathSet) {
        pathSet = new Set();
        options.windowWorkspaceMap.set(senderWin.id, pathSet);
        senderWin.on("closed", () => options.windowWorkspaceMap.delete(senderWin.id));
      }
      pathSet.add(validatedPath);
      options.syncTaskRealtimeWorkspaceKeys(senderWin.id, pathSet);
    }
    return { activated: false };
  });

  ipcMain.handle(PlatformChannels.GetResourceUsageSnapshot, (event) =>
    getResourceUsageSnapshot(event.sender.id),
  );
  ipcMain.on(PlatformChannels.SetResourceUsageSamplingActive, (event, active: unknown) => {
    if (typeof active === "boolean") setResourceUsageSamplingActive(event.sender.id, active);
  });
  registerResourceManagerStorageIpc();
  ipcMain.handle(PlatformChannels.GetOrvletStdioTapDevState, () => readOrvletStdioTapDevState());
  ipcMain.on(PlatformChannels.OpenResourceManager, () => {
    openResourceManager();
  });

  ipcMain.handle(
    PlatformChannels.LoadMcpFromUserDirectory,
    async (_event, payload?: LoadCliMcpFromUserDirectoryRequest) => {
      return loadCliMcpFromUserDirectory(payload);
    },
  );

  ipcMain.handle(PlatformChannels.LoadLmStudioCliModel, async (event, payload: unknown) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    const request = lmStudioCliLoadRequestSchema.safeParse(payload);
    if (!senderWindow || senderWindow.isDestroyed() || !request.success) {
      throw new Error("This LM Studio load request is invalid or its window has closed.");
    }
    const controller = new AbortController();
    const onDestroyed = () => controller.abort();
    event.sender.once("destroyed", onDestroyed);
    try {
      return await options.runLmStudioCliLoad(request.data, controller.signal);
    } finally {
      event.sender.removeListener("destroyed", onDestroyed);
    }
  });

  ipcMain.handle(PlatformChannels.ClaudeCodeMcpList, async () => listClaudeCodeMcpServers());
  ipcMain.handle(PlatformChannels.ClaudeCodeMcpSetEnabled, async (_event, payload: unknown) => {
    const request = claudeCodeMcpSetEnabledSchema.safeParse(payload);
    if (!request.success) return { success: false, error: "Invalid Claude Code MCP request." };
    try {
      await setClaudeCodeMcpServerEnabled(request.data.name, request.data.enabled);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.logger.warn("[claude-code-mcp] switch failed", message);
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    PlatformChannels.SaveMcpToUserDirectory,
    async (_event, payload: SaveCliMcpToUserDirectoryRequest) => {
      try {
        await saveCliMcpToUserDirectory(payload);
        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.logger.warn("[mcp-user-directory] save failed", message);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    PlatformChannels.MigrateLegacyCommonMcp,
    async (_event, payload?: MigrateLegacyCommonMcpRequest) => {
      return migrateLegacyCommonMcp(payload);
    },
  );

  ipcMain.handle(PlatformChannels.SetTitleBarTheme, (event, theme: string) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow) {
      return;
    }

    if (theme !== "light" && theme !== "dim" && theme !== "dark" && theme !== "system") {
      options.logger.warn("[title-bar-theme] invalid theme:", theme);
      return;
    }

    // Electron nativeTheme supports light, dark, and system; Dim uses dark native chrome.
    nativeTheme.themeSource = theme === "dim" ? "dark" : theme;
  });

  ipcMain.handle(PlatformChannels.SetApplicationLocale, (_event, locale: unknown) => {
    const result = localeSchema.safeParse(locale);
    if (!result.success) {
      options.logger.warn("[application-locale] invalid locale:", formatZodError(result.error));
      return;
    }

    return options.applyApplicationLocale(result.data);
  });

  ipcMain.handle(PlatformChannels.GetSystemLocale, () => options.resolveSystemLocale());

  ipcMain.on(PlatformChannels.SyncWindowTabs, (event, paths: string[]) => {
    const result = stringArraySchema.safeParse(paths);
    if (!result.success) {
      options.logger.warn("[sync-window-tabs] invalid payload:", formatZodError(result.error));
      return;
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      options.windowWorkspaceMap.set(win.id, new Set(result.data));
      options.syncTaskRealtimeWorkspaceKeys(win.id, result.data);
    }
  });

  ipcMain.on(PlatformChannels.SyncWindowUnreadCount, (event, payload: unknown) => {
    handleWindowUnreadCountSync(
      BrowserWindow.fromWebContents(event.sender),
      payload,
      options.windowUnreadCountMap,
      options.logger,
    );
  });
  ipcMain.on(
    PlatformChannels.WindowControlsOverlayReady,
    (event, payload: WindowControlsOverlayReadyPayload) => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      if (!senderWindow || !Number.isFinite(payload.zoomLevel)) {
        return;
      }

      // preload runs before the React page and syncs zoom; it first adjusts the archived macOS traffic lights,
      // Avoid re-positioning after waiting for RootStartupLoading to switch to the App page.
      syncWindowControlsOverlayForZoomLevel(senderWindow, payload.zoomLevel);
    },
  );

  ipcMain.on(PlatformChannels.CompleteSelectedTextAiAction, (event, payload: unknown) => {
    const result = selectedTextAiActionCompletionSchema.safeParse(payload);
    if (!result.success || !BrowserWindow.fromWebContents(event.sender)) return;
    options.completeSelectedTextAiAction?.(result.data, event.sender.id);
  });

  ipcMain.on(PlatformChannels.SyncAppSettings, (_event, payload: unknown) => {
    const result = appSettingsPatchSchema.safeParse(payload);
    if (!result.success) {
      options.logger.warn(
        "[settings] invalid app settings sync payload:",
        formatZodError(result.error),
      );
      return;
    }

    options.syncAppSettings(result.data);
  });

  // Shortcut recording: the renderer sets the page entry/notification recording start time. On macOS the system menu comes before the renderer
  // Swallow the key: the recording menu channel command must first remove the accelerator, otherwise the key directly triggers the original command.
  // Added to the bound webContents id: when the recording window is destroyed, main repositions it (see index.ts).
  ipcMain.on(PlatformChannels.SetShortcutRecordingActive, (event, payload: unknown) => {
    if (typeof payload !== "boolean") {
      options.logger.warn("[shortcuts] invalid recording-active payload:", payload);
      return;
    }
    options.setShortcutRecordingActive?.(payload, event.sender.id);
  });

  ipcMain.on(PlatformChannels.Log, (_event, payload: unknown) => {
    const result = rendererLogPayloadSchema.safeParse(payload);
    if (!result.success) {
      options.logger.warn("[renderer-log] invalid payload:", formatZodError(result.error));
      return;
    }
    (
      options.logger as unknown as { fromRenderer(level: string, args: unknown[]): void }
    ).fromRenderer?.(result.data.level, result.data.args);
  });

  ipcMain.handle(PlatformChannels.OpenInFileManager, async (_event, rawPath: string) =>
    openPathInFileManager(rawPath, options.logger),
  );

  // Settings → Notifications (specs/app-ui-refresh-2026-10.md §12): system sounds, importing an
  // audio file and native previews. The request is validated; a choice never carries a path.
  ipcMain.handle(PlatformChannels.NotificationSoundOp, async (_event, raw: unknown) =>
    handleNotificationSoundOp(raw, options.logger, getNotificationSoundCatalog()),
  );

  ipcMain.handle(PlatformChannels.GetDesktopSessionActivity, () =>
    options.getDesktopSessionActivity(),
  );
  ipcMain.handle(PlatformChannels.GetDesktopZoomLevel, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) {
      return { zoomLevel: 0 };
    }

    return {
      zoomLevel: resolveDesktopZoomLevelFromFactor(senderWindow.webContents.getZoomFactor()),
    };
  });
  ipcMain.handle(PlatformChannels.GetDesktopWindowChromeState, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return resolveDesktopWindowChromeState(senderWindow?.isMaximized() ?? false);
  });
  ipcMain.handle(PlatformChannels.GetInstalledEditors, () => getInstalledEditors());
  ipcMain.handle(PlatformChannels.ExportLogs, () => exportLogs());
  const purgeLocalStorageResidue = createLocalStorageResiduePurge({
    otherAppPages: () => BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed()).map((window) => window.webContents),
    logger: options.logger,
  });
  ipcMain.handle(PlatformChannels.PurgeLocalStorageResidue, (event) =>
    event.sender.getType() === "window" ? purgeLocalStorageResidue(event.sender) : { purged: false, reason: "not-app-window" },
  );
  ipcMain.handle(PlatformChannels.CaptureWindowScreenshot, async (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return captureWindowScreenshot(senderWindow);
  });
  ipcMain.handle(PlatformChannels.LocalFileAction, (event, payload: { action?: unknown; path?: unknown }) =>
    runLocalFileAction(event.sender, payload),
  );
  ipcMain.handle(
    PlatformChannels.OpenInEditor,
    (_event, payload: { editorId: string; path: string; options?: OpenInEditorOptions }) =>
      openInEditor(payload.editorId, payload.path, payload.options),
  );
  ipcMain.handle(
    PlatformChannels.EditTextInExternalEditor,
    (event, payload: { text?: unknown; preferredEditorId?: unknown }) =>
      editTextInExternalEditor(event.sender.id, {
        text: typeof payload?.text === "string" ? payload.text : "",
        preferredEditorId: typeof payload?.preferredEditorId === "string" ? payload.preferredEditorId : null,
      }),
  );

  ipcMain.handle(PlatformChannels.ExecuteDesktopCommand, async (event, command: string) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    const isKnownCommand = (Object.values(DesktopCommandIds) as string[]).includes(command);
    if (!isKnownCommand) {
      options.logger.warn("[desktop-command] invalid command:", command);
      return;
    }

    // The executeDesktopCommand promise resolves with the main-process handler result.
    return await options.executeDesktopCommand(command as DesktopCommandId, senderWindow);
  });
}
