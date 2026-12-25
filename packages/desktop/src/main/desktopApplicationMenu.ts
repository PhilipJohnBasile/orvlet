/* eslint-disable max-lines -- Existing file is slightly over the 400-line guidance; splitting it is a separate refactor. */
import { readOrvletStdioTapDevState } from "@orvlet/services/node";
import {
DesktopCommandIds,
desktopMenuMessageIds,
getDesktopMenuMessage,
isValidShortcutBinding,
PlatformChannels,
resolveMacosMenuDefaultBinding,
type DesktopCommandId,
type Locale,
type ShortcutCommandId,
} from "@orvlet/shared";
import {
  buildEditMenuSubmenu,
  buildTroubleshootingSubmenu,
  buildWindowMenuRoleItems,
  type TroubleshootingCommand,
} from "./desktopNativeMenuTemplates.js";
import { getMainCommandWindow } from "./desktopMainWindowFocus.js";
import { buildTaskWindowAlwaysOnTopMenuItem } from "./desktopTaskWindowAlwaysOnTop.js";
import {
  buildSplitViewSubmenu,
  getSplitViewMenuStateForWebContents,
} from "./desktopSplitViewMenu.js";
import { quickEntryViewMenuItem } from "./desktopQuickEntryMenu.js";
import { viewZoomMenuItems } from "./desktopViewZoomMenu.js";
import { app,BrowserWindow,Menu,session } from "electron";
import { isDesktopSafeModeActive } from "./desktopSafeMode.js";
import {
HELP_TOGGLE_DEV_TOOLS_MENU_ID,
HELP_TOGGLE_ORVLET_STDIO_TAP_MENU_ID,
} from "./desktopCommandHandlers.js";
import {
clampDesktopZoomLevel,
DESKTOP_ZOOM_MAX_LEVEL,
DESKTOP_ZOOM_MIN_LEVEL,
} from "./desktopZoom.js";


export function getDesktopMenuLabel(
  locale: Locale,
  id: (typeof desktopMenuMessageIds)[keyof typeof desktopMenuMessageIds],
) {
  return getDesktopMenuMessage(locale, id);
}

export function resolveSystemApplicationLocale(): Locale {
  // Interface language is independent of the operating-system language.
  return "en-US";
}

export function updateOrvletStdioTapDevMenuState() {
  const menu = Menu.getApplicationMenu();
  const item = menu?.getMenuItemById(HELP_TOGGLE_ORVLET_STDIO_TAP_MENU_ID);
  if (!item) {
    return;
  }
  const state = readOrvletStdioTapDevState();
  item.checked = state.enabled;
  item.visible = state.visible;
}

/** Shortcut option type shared with the menu-channel commands (`shortcutBindings` from setting.json, overridable by the user). */
interface ApplicationMenuShortcutOptions {
  shortcutBindings?: Record<string, string[]>;
}

/**
 * User override parsing for the menu accelerator: an explicit clear = "not set" (overriding the original accelerator);
 * Falls back to the hard-coded default values for every invalid case (consistent with the renderer's terms).
 * The main process only needs the "command → accelerator string" mapping — the whole effective UI shortcut core.
 * Recording returns undefined (the menu then has no accelerator but is still clickable), preventing the recorded key from triggering the original command.
 */
function resolveMenuAccelerator(
  options: ApplicationMenuShortcutOptions & { disableShortcutAccelerators?: boolean },
  commandId: string,
  fallback: string | undefined,
): string | undefined {
  if (options.disableShortcutAccelerators) {
    return undefined;
  }
  // `?.find(isValid) ?? fallback` treats an "almost empty" group as "not set", and
  // "All invalid = fall back to default" maps to the same path: the default accelerator is stolen after the fold and resurrection,
  // The same key doing double duty contradicts the UI promise that "the overridden command is not set".
  const overrideList = options?.shortcutBindings?.[commandId];
  if (overrideList !== undefined) {
    if (overrideList.length === 0) {
      return undefined;
    }
    return overrideList.find((binding) => isValidShortcutBinding(binding)) ?? fallback;
  }
  return fallback;
}

function buildApplicationMenuTemplate(options: {
  currentApplicationLocale: Locale;
  executeDesktopCommand: (
    command: DesktopCommandId,
    senderWindow?: BrowserWindow | null,
  ) => Promise<unknown>;
  currentZoomLevel?: number;
  shortcutBindings?: Record<string, string[]>;
  /** Shortcut settings page recording mode: true removes all accelerators */
  disableShortcutAccelerators?: boolean;
  /** Current GPU acceleration setting; labels Help ▸ Troubleshooting's toggle. */
  gpuAccelerationEnabled?: boolean;
  /** Work offline (specs/offline-mode.md): the check mark of the app menu item. */
  offlineMode?: boolean;
  /** Window ▸ Always on Top for the focused task window (specs/desktop-windows.md). */
  taskWindowAlwaysOnTop?: { enabled: boolean; checked: boolean };
  /** View ▸ Quick Entry… while Quick Entry is on (row 2451). */
  quickEntryEnabled?: boolean;
  showQuickEntry?: () => void;
}): Electron.MenuItemConstructorOptions[] {
  const getLabel = (id: (typeof desktopMenuMessageIds)[keyof typeof desktopMenuMessageIds]) =>
    getDesktopMenuLabel(options.currentApplicationLocale, id);
  const getAppLabel = (id: (typeof desktopMenuMessageIds)[keyof typeof desktopMenuMessageIds]) =>
    getLabel(id).replaceAll("{appName}", app.name);
  const stdioTapState = readOrvletStdioTapDevState();
  const isLocalDevelopmentRuntime = !app.isPackaged;
  const currentZoomLevel = clampDesktopZoomLevel(options.currentZoomLevel ?? 0);
  const canResetZoom = currentZoomLevel !== 0;
  const canZoomIn = currentZoomLevel < DESKTOP_ZOOM_MAX_LEVEL;
  const canZoomOut = currentZoomLevel > DESKTOP_ZOOM_MIN_LEVEL;
  // zoomIn is bound to "=" and shown as Plus in the menu (Plus displays better).
  // Recording an undefined accelerator (remove the key; the menu item can still be preserved).
  const zoomInBinding = resolveMenuAccelerator(options, "zoomIn", "CmdOrCtrl+=");
  const zoomInVisibleAccelerator = zoomInBinding?.replace("=", "Plus");

  const sendWindowShortcutCommand = (commandId: ShortcutCommandId) => {
    // The focused main window, else the most recently focused one: an auxiliary window such as the
    // Resource Manager cannot run renderer commands (specs/desktop-windows.md).
    const targetWindow = getMainCommandWindow();
    if (targetWindow && !targetWindow.isDestroyed()) {
      targetWindow.webContents.send(PlatformChannels.RunWindowShortcutCommand, commandId);
    }
  };
  // Menu items for renderer (window-channel) shortcuts: the accelerator follows the user's binding and the
  // click runs the renderer handler, which drops the duplicate when the keydown already ran it.
  const windowShortcutItem = (
    labelId: (typeof desktopMenuMessageIds)[keyof typeof desktopMenuMessageIds],
    commandId: ShortcutCommandId,
    fallbackAccelerator: string | undefined,
  ): Electron.MenuItemConstructorOptions => ({
    label: getLabel(labelId),
    accelerator: resolveMenuAccelerator(options, commandId, fallbackAccelerator),
    click: () => sendWindowShortcutCommand(commandId),
  });
  const settingsItem = windowShortcutItem(
    desktopMenuMessageIds.appSettings,
    "openSettings",
    "CmdOrCtrl+,",
  );
  // Developer tools are for development builds or an explicit diagnostics opt-in, not everyday users.
  const showDeveloperTools =
    isLocalDevelopmentRuntime || process.env.ORVLET_DEVELOPER_TOOLS === "1";
  // Edit ▸ Find ▸ Find Next / Previous get ⌘G / ⇧⌘G (specs/native-desktop-edges.md) while the
  // user has not bound them and the key is free.
  const macosMenuDefault = (commandId: ShortcutCommandId) =>
    resolveMacosMenuDefaultBinding(commandId, options.shortcutBindings) ?? undefined;
  const troubleshootingCommands: Record<TroubleshootingCommand, DesktopCommandId> = {
    showLogsFolder: DesktopCommandIds.ShowLogsFolder,
    generateDiagnosticReport: DesktopCommandIds.GenerateDiagnosticReport,
    toggleGpuAcceleration: DesktopCommandIds.ToggleGpuAcceleration,
    clearCacheAndRestart: DesktopCommandIds.ClearCacheAndRestart,
    restartInSafeMode: DesktopCommandIds.RestartInSafeMode,
    restartNormally: DesktopCommandIds.RestartNormally,
  };

  return [
    {
      label: app.name,
      submenu: [
        {
          label: getLabel(desktopMenuMessageIds.helpAbout),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.ShowAbout),
        },
        { type: "separator" as const },
        settingsItem,
        {
          label: getLabel(desktopMenuMessageIds.appWorkOffline),
          type: "checkbox" as const,
          checked: options.offlineMode === true,
          click: () => void options.executeDesktopCommand(DesktopCommandIds.ToggleOfflineMode),
        },
        { type: "separator" as const },
        {
          label: getLabel(desktopMenuMessageIds.appServices),
          role: "services" as const,
        },
        { type: "separator" as const },
        {
          label: getAppLabel(desktopMenuMessageIds.appHide),
          role: "hide" as const,
        },
        {
          label: getLabel(desktopMenuMessageIds.appHideOthers),
          role: "hideOthers" as const,
        },
        {
          label: getLabel(desktopMenuMessageIds.appShowAll),
          role: "unhide" as const,
        },
        { type: "separator" as const },
        {
          label: getAppLabel(desktopMenuMessageIds.appQuit),
          role: "quit" as const,
          // Command+Q is a confirmed chord handled by quitChord.ts; choosing Quit from the menu quits at once.
          accelerator: "Command+Q",
          registerAccelerator: false as const,
        },
      ],
    },
    {
      label: getLabel(desktopMenuMessageIds.file),
      submenu: [
        {
          label: getLabel(desktopMenuMessageIds.fileNewTask),
          accelerator: resolveMenuAccelerator(options, "newTask", "CmdOrCtrl+N"),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.NewTask),
        },
        // specs/temporary-chat.md: runs the renderer's newTemporaryTask window command.
        windowShortcutItem(
          desktopMenuMessageIds.fileNewTemporaryChat,
          "newTemporaryTask",
          "CmdOrCtrl+Shift+N",
        ),
        // specs/desktop-windows.md: another main window with its own Local Host.
        {
          label: getLabel(desktopMenuMessageIds.fileNewWindow),
          accelerator: resolveMenuAccelerator(options, "newWindow", macosMenuDefault("newWindow")),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.NewWindow),
        },
        // specs/task-quick-actions.md §8: window commands with a macOS-only default (⌥⌘O / ⌥⌘G).
        { type: "separator" as const },
        windowShortcutItem(desktopMenuMessageIds.fileForkSession, "forkSession", macosMenuDefault("forkSession")),
        windowShortcutItem(desktopMenuMessageIds.fileOpenSessionPullRequest, "openSessionPullRequest", macosMenuDefault("openSessionPullRequest")),
        { type: "separator" as const },
        {
          label: getLabel(desktopMenuMessageIds.fileOpenWorkspace),
          accelerator: resolveMenuAccelerator(options, "openWorkspace", "CmdOrCtrl+O"),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.OpenWorkspace),
        },
        { type: "separator" as const },
        {
          label: getLabel(desktopMenuMessageIds.fileCloseWindow),
          accelerator: resolveMenuAccelerator(options, "closeActiveContext", "CmdOrCtrl+W"),
          // Electron's close role makes the main process close the window directly, leaving the renderer no chance to decide.
          // Whether the right side pane has an active tab. Change the business command here so the shortcut first enters the workspace state machine.
          click: () => void options.executeDesktopCommand(DesktopCommandIds.CloseActiveContext),
        },
      ],
    },
    // Edit is built explicitly so it can hold Find (specs/native-desktop-edges.md); macOS still adds
    // AutoFill, Start Dictation and Emoji & Symbols to the menu titled "Edit".
    {
      label: getLabel(desktopMenuMessageIds.edit),
      submenu: buildEditMenuSubmenu({
        label: getLabel,
        spellCheck: {
          enabled: session.defaultSession.isSpellCheckerEnabled(),
          setEnabled: (enabled) => session.defaultSession.setSpellCheckerEnabled(enabled),
        },
        windowShortcutItem: (labelId, commandId, fallbackAccelerator) =>
          windowShortcutItem(
            labelId,
            commandId,
            commandId === "findNext" || commandId === "findPrevious"
              ? macosMenuDefault(commandId)
              : fallbackAccelerator,
          ),
      }),
    },
    {
      label: getLabel(desktopMenuMessageIds.view),
      submenu: [
        windowShortcutItem(desktopMenuMessageIds.viewToggleSidebar, "toggleSidebar", "CmdOrCtrl+B"),
        windowShortcutItem(
          desktopMenuMessageIds.viewCommandPalette,
          "openCommandCenter",
          "CmdOrCtrl+Shift+P",
        ),
        windowShortcutItem(desktopMenuMessageIds.viewToggleTerminal, "toggleTerminal", "CmdOrCtrl+J"),
        // Row 2451: the same panel the global shortcut opens, reachable without a shortcut.
        ...quickEntryViewMenuItem({ label: getLabel(desktopMenuMessageIds.viewQuickEntry), ...options }),
        { type: "separator" as const },
        // specs/desktop-windows.md: enabled per the focused window's reported split state.
        buildSplitViewSubmenu({
          label: getLabel,
          windowShortcutItem,
          macosMenuDefault,
          state: getSplitViewMenuStateForWebContents(
            BrowserWindow.getFocusedWindow()?.webContents.id,
          ),
        }),
        { type: "separator" as const },
        ...viewZoomMenuItems({
          getLabel,
          canZoomIn,
          canZoomOut,
          canResetZoom,
          zoomInVisibleAccelerator,
          zoomInBinding,
          resolveZoomAccelerator: (commandId, fallback) => resolveMenuAccelerator(options, commandId, fallback),
          execute: (command) => void options.executeDesktopCommand(command),
        }),
        { type: "separator" as const },
        {
          label: getLabel(desktopMenuMessageIds.viewToggleFullScreen),
          role: "togglefullscreen" as const,
        },
      ],
    },
    // specs/agent-manager.md: Window → Agent Manager. The "window" role keeps macOS's open-window list.
    {
      label: getLabel(desktopMenuMessageIds.window),
      role: "window" as const,
      submenu: [
        windowShortcutItem(
          desktopMenuMessageIds.windowAgentManager,
          "openAgentManager",
          "CmdOrCtrl+Shift+E",
        ),
        // specs/notification-center.md
        windowShortcutItem(
          desktopMenuMessageIds.windowNotifications,
          "openNotificationCenter",
          "CmdOrCtrl+Shift+K",
        ),
        { type: "separator" as const },
        buildTaskWindowAlwaysOnTopMenuItem({ // specs/desktop-windows.md, "Always on top"
          label: getLabel(desktopMenuMessageIds.windowAlwaysOnTop),
          resolveAccelerator: (id, fallback) => resolveMenuAccelerator(options, id, fallback),
          state: options.taskWindowAlwaysOnTop,
          toggle: (win) => void options.executeDesktopCommand(DesktopCommandIds.ToggleTaskWindowAlwaysOnTop, win instanceof BrowserWindow ? win : null),
        }),
        { type: "separator" as const },
        ...buildWindowMenuRoleItems({ label: getLabel }),
      ],
    },
    {
      label: getLabel(desktopMenuMessageIds.help),
      role: "help" as const,
      submenu: [
        windowShortcutItem(
          desktopMenuMessageIds.helpKeyboardShortcuts,
          "showKeyboardShortcuts",
          "CmdOrCtrl+/",
        ),
        {
          label: getLabel(desktopMenuMessageIds.helpWhatsNew),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.OpenChangelog),
        },
        { type: "separator" as const },
        {
          label: getLabel(desktopMenuMessageIds.helpResourceManager),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.OpenResourceManager),
        },
        {
          label: getLabel(desktopMenuMessageIds.helpExportLogs),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.ExportLogs),
        },
        {
          label: getLabel(desktopMenuMessageIds.helpFeedback),
          click: () => void options.executeDesktopCommand(DesktopCommandIds.OpenFeedback),
        },
        buildTroubleshootingSubmenu({
          label: getLabel,
          gpuAccelerationEnabled: options.gpuAccelerationEnabled ?? true,
          safeModeActive: isDesktopSafeModeActive(),
          run: (command) => void options.executeDesktopCommand(troubleshootingCommands[command]),
          triageProblem: () => sendWindowShortcutCommand("triageProblem"),
        }),
        ...(showDeveloperTools
          ? [
              { type: "separator" as const },
              ...(isLocalDevelopmentRuntime && stdioTapState.visible
                ? [
                    {
                      id: HELP_TOGGLE_ORVLET_STDIO_TAP_MENU_ID,
                      label: getLabel(desktopMenuMessageIds.helpToggleOrvletStdioTap),
                      type: "checkbox" as const,
                      checked: stdioTapState.enabled,
                      click: () =>
                        void options.executeDesktopCommand(
                          DesktopCommandIds.ToggleOrvletStdioTapDevProxy,
                        ),
                    },
                  ]
                : []),
              {
                id: HELP_TOGGLE_DEV_TOOLS_MENU_ID,
                label: getLabel(desktopMenuMessageIds.helpToggleDevTools),
                role: "toggleDevTools" as const,
              },
            ]
          : []),
      ],
    },
  ];
}

export function rebuildApplicationMenu(options: {
  currentApplicationLocale: Locale;
  executeDesktopCommand: (
    command: DesktopCommandId,
    senderWindow?: BrowserWindow | null,
  ) => Promise<unknown>;
  currentZoomLevel?: number;
  shortcutBindings?: Record<string, string[]>;
  /** Shortcut settings page recording mode: true removes all accelerators */
  disableShortcutAccelerators?: boolean;
  gpuAccelerationEnabled?: boolean;
  offlineMode?: boolean;
  taskWindowAlwaysOnTop?: { enabled: boolean; checked: boolean };
  /** Quick Entry is on (row 2451): View offers the panel next to the terminal and command palette. */
  quickEntryEnabled?: boolean;
  showQuickEntry?: () => void;
}) {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildApplicationMenuTemplate({
        currentApplicationLocale: options.currentApplicationLocale,
        executeDesktopCommand: options.executeDesktopCommand,
        currentZoomLevel: options.currentZoomLevel,
        shortcutBindings: options.shortcutBindings,
        disableShortcutAccelerators: options.disableShortcutAccelerators,
        gpuAccelerationEnabled: options.gpuAccelerationEnabled,
        offlineMode: options.offlineMode,
        taskWindowAlwaysOnTop: options.taskWindowAlwaysOnTop,
        ...(options.quickEntryEnabled ? { quickEntryEnabled: true } : {}),
        ...(options.showQuickEntry ? { showQuickEntry: options.showQuickEntry } : {}),
      }),
    ),
  );
  if (!app.isPackaged) {
    updateOrvletStdioTapDevMenuState();
  }
}
