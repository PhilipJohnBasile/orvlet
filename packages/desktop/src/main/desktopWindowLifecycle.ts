import { getDatabaseStartupPortPayload } from "./databaseStartupRelay.js";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, MessageChannelMain } from "electron";
import { runtimeBackgroundAcceptance } from "./desktopRuntimeEnv.js";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { HostMessageTypes, InternalChannels, PlatformChannels, type Locale } from "@orvlet/shared";
import { createBrowserWindow } from "./desktopWindowChrome.js";
import {
  attachStartupWindowReveal,
  spawnHostWhenRuntimeEnvironmentReady,
} from "./desktopWindowStartup.js";
import type { HostInitMessage, WindowBootstrapOptions } from "./desktopHostProcess.js";
import type { StartupWorkspaceWarmupTarget } from "./startupWorkspace.js";
import { attachMainWindowCloseLifecycle } from "./desktopWindowCloseLifecycle.js";
import {
  parseWindowUnreadCount,
  sumWindowUnreadCounts,
  syncAppUnreadBadge,
} from "./unreadBadge.js";
import { attachDesktopWindowSizePersistence, type DesktopWindowSize } from "./desktopWindowSize.js";


export function createWindow(options: {
  iconPath: string;
  preloadPath: string;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  forceQuitRef: { current: boolean };
  windowHostProcessMap: Map<number, ElectronUtilityProcess>;
  spawnHostProcess: (
    win: BrowserWindow,
    label: string,
    initMessage: Omit<HostInitMessage, "orvletBuiltinProviderConfigFilePath">,
    spawnOptions?: { onPortReady?: (port: Electron.MessagePortMain) => void },
  ) => ElectronUtilityProcess;
  disposeHostProcess: (
    child: ElectronUtilityProcess,
    label: string,
    forceKillDelayMs?: number,
  ) => void;
  disposeRemoteWorkspaceSessionsForWindow: (windowId: number, reason: string) => void;
  reattachRemoteWorkspaceSessionsForWindow: (win: BrowserWindow, reason: string) => void;
  bootstrap?: WindowBootstrapOptions;
  agentWarmupTargets?: readonly StartupWorkspaceWarmupTarget[];
  agentSpawnFallbackCwd: string;
  initialDesktopZoomLevel?: number;
  initialWindowSize?: DesktopWindowSize;
  currentApplicationLocale?: () => Locale;
  persistWindowSize?: (state: DesktopWindowSize) => Promise<void>;
  /** The main module has begun collecting the abstract environment during initialization; this is usually completed before the renderer's dom-ready. */
  runtimeProcessEnvPatchPromise?: Promise<Record<string, string>>;
  /** Applied when the Host spawns (spawnHostWhenRuntimeEnvironmentReady). */
  finalizeRuntimeProcessEnvPatch?: (patch: Record<string, string>) => Promise<Record<string, string>>;
  /** The full crash patch can be computed without running the shell; a preheat failure/timeout still injects the Local Host. */
  runtimeProcessEnvFallbackPatch: Record<string, string>;
  /** Only for startup and test injection; after the timeout it must fail open and create the Local Host. */
  runtimeProcessEnvWaitTimeoutMs?: number;
  /**
   * The border-grid gate check before the first Local Host is created.
   *
   * A missing (undefined) time does not trigger await, and the dom-ready handler runs synchronously — guaranteeing there is a call
   * and a zero test return. Only injected by the desktop main: in spawnLocalHost, check once before the wait/rollout,
   * to avoid the cold-start { enabled:false } value at the head of the Host env never being overwritten by a successful outcome.
   */
  awaitFirstHostSpawnDecision?: () => Promise<void>;
  resolveBrowserViewOwner?: Parameters<typeof createBrowserWindow>[0]["resolveBrowserViewOwner"];
  reservePopupTab?: Parameters<typeof createBrowserWindow>[0]["reservePopupTab"];
  /** Returning false cancels the close (specs/desktop-windows.md §5); called before hiding. */
  confirmWindowClose?: (win: BrowserWindow, hasOtherVisibleMainWindow: boolean) => boolean;
  /** macOS opt-in native window tabbing (MAC-15; specs/desktop-windows.md). */
  nativeWindowTabbing?: boolean;
}) {
  const win = createBrowserWindow({
    iconPath: options.iconPath,
    preloadPath: options.preloadPath,
    windowKind: "main",
    nativeWindowTabbing: options.nativeWindowTabbing,
    bootstrap: {
      restoreSession: options.bootstrap?.restoreSession ?? true,
      supportsSettings: options.bootstrap?.supportsSettings ?? true,
      initialWorkspacePath: options.bootstrap?.initialWorkspacePath,
      initialWorkspacePurpose: options.bootstrap?.initialWorkspacePurpose,
      unavailableWorkspacePath: options.bootstrap?.unavailableWorkspacePath,
      ...(options.bootstrap?.mainWindowKey ? { mainWindowKey: options.bootstrap.mainWindowKey } : {}),
    },
    logger: options.logger,
    initialDesktopZoomLevel: options.initialDesktopZoomLevel,
    initialWindowSize: options.initialWindowSize,
    currentApplicationLocale: options.currentApplicationLocale,
    resolveBrowserViewOwner: options.resolveBrowserViewOwner,
    reservePopupTab: options.reservePopupTab,
  });
  const label = `local-${win.webContents.id}`;

  attachStartupWindowReveal(win, label, options.logger);

  if (options.persistWindowSize) {
    attachDesktopWindowSizePersistence(win, options.persistWindowSize, (error) => {
      options.logger.warn("[desktop-window] failed to persist main window size", error);
    });
  }


  const wcId = win.webContents.id;
  let domReadyGeneration = 0;
  let cancelRuntimeProcessEnvWait: (() => void) | null = null;

  const spawnHostWhenEnvironmentReady = (
    isCurrent: () => boolean,
    spawn: (runtimeProcessEnvPatch: Record<string, string>) => void,
    registerCancel: (cancel: () => void) => void,
    reason: string,
  ) =>
    spawnHostWhenRuntimeEnvironmentReady({
      win,
      label,
      logger: options.logger,
      awaitFirstHostSpawnDecision: options.awaitFirstHostSpawnDecision,
      runtimeProcessEnvPatchPromise: options.runtimeProcessEnvPatchPromise,
      runtimeProcessEnvFallbackPatch: options.runtimeProcessEnvFallbackPatch,
      runtimeProcessEnvWaitTimeoutMs: options.runtimeProcessEnvWaitTimeoutMs,
      ...(options.finalizeRuntimeProcessEnvPatch ? { finalizeRuntimeProcessEnvPatch: options.finalizeRuntimeProcessEnvPatch } : {}),
      isCurrent,
      spawn,
      registerCancel,
      reason,
    });

  const buildInitLocalMessage = (
    runtimeProcessEnvPatch: Record<string, string>,
  ): Omit<HostInitMessage, "orvletBuiltinProviderConfigFilePath"> => {
    const primaryWarmupTarget = options.agentWarmupTargets?.[0];
    return {
      type: HostMessageTypes.InitLocal,
      workspacePath: primaryWarmupTarget?.workspacePath,
      workspaceIdentity: primaryWarmupTarget?.workspaceIdentity,
      ...(options.agentWarmupTargets && options.agentWarmupTargets.length > 0
        ? { agentWarmupTargets: [...options.agentWarmupTargets] }
        : {}),
      runtimeProcessEnvPatch,
      // The same window indexes every restored workspace, not only the active one at startup. The fallback
      // follows the Local Host lifecycle, otherwise a deleted inactive history directory would repeat spawn failures.
      agentSpawnFallbackCwd: options.agentSpawnFallbackCwd,
    };
  };

  // Startup (specs/standalone-desktop.md, "Startup"): the first Local Host starts together with the window, in
  // parallel with the renderer load, instead of after dom-ready. Its service port is held in Main and handed to
  // the renderer on the first dom-ready, when the preload bridge and the renderer's message listener exist.
  let initialHost: {
    child?: ElectronUtilityProcess;
    port?: Electron.MessagePortMain;
  } | null = {};
  let initialDomReady = false;
  const deliverInitialHostPort = () => {
    if (!initialHost?.child || !initialDomReady || win.isDestroyed()) return;
    const { child, port } = initialHost;
    initialHost = null;
    const startupPayload = getDatabaseStartupPortPayload(child);
    if (port && startupPayload) {
      win.webContents.postMessage(InternalChannels.ServicePort, startupPayload, [port]);
    } else {
      port?.close();
      options.logger.warn(`[createWindow] initial host port unavailable (${label})`);
    }
    options.reattachRemoteWorkspaceSessionsForWindow(win, `${label}:renderer-ready`);
  };
  void spawnHostWhenEnvironmentReady(
    () => initialHost !== null,
    (runtimeProcessEnvPatch) => {
      const pending: { port?: Electron.MessagePortMain } = {};
      const child = options.spawnHostProcess(
        win,
        label,
        buildInitLocalMessage(runtimeProcessEnvPatch),
        {
          onPortReady: (port) => {
            pending.port = port;
          },
        },
      );
      options.windowHostProcessMap.set(wcId, child);
      if (initialHost) {
        initialHost = { child, port: pending.port };
        deliverInitialHostPort();
      }
    },
    () => undefined,
    "window-created",
  ).catch((error: unknown) => {
    initialHost = null;
    options.logger.warn(`[createWindow] initial host spawn failed (${label}):`, error);
  });

  win.webContents.on("dom-ready", async () => {
    cancelRuntimeProcessEnvWait?.();
    cancelRuntimeProcessEnvWait = null;
    const currentDomReadyGeneration = ++domReadyGeneration;
    options.logger.info(`[createWindow] dom-ready fired (${label})`);

    if (initialHost) {
      // First load: the Host was started with the window; hand over its port once it exists.
      initialDomReady = true;
      deliverInitialHostPort();
      return;
    }

    const oldChild = options.windowHostProcessMap.get(wcId);
    // When the renderer reloads:
    // Do not unconditionally kill the existing host process and rebuild it; otherwise, the host
    // and its attached CLI agent processes would terminate, causing running sessions to be lost.
    // The host/CLI lifecycle belongs to the window, not the renderer's reload cycle: a reload only needs to
    // connect a new RPC MessagePort to the surviving host (reusing the attachServicePort channel so the renderer
    // can resume state projection upon reconnecting). The old port ChannelServer is cleaned up when the renderer closes.
    if (oldChild && oldChild.pid !== undefined) {
      try {
        const startupPayload = getDatabaseStartupPortPayload(oldChild);
        if (!startupPayload) throw new Error("Previous Host startup binding is unavailable");
        const { port1, port2 } = new MessageChannelMain();
        oldChild.postMessage(
          {
            type: HostMessageTypes.AttachServicePort,
            requestId: randomUUID(),
            attachmentId: randomUUID(),
            clientMode: "desktop-continuous",
            scope: { kind: "local" },
          },
          [port2],
        );
        win.webContents.postMessage(InternalChannels.ServicePort, startupPayload, [port1]);
        options.logger.info(
          `[createWindow] renderer reloaded, reattached to existing host (${label}), pid=${oldChild.pid}`,
        );
        options.reattachRemoteWorkspaceSessionsForWindow(win, `${label}:renderer-reload`);
        return;
      } catch (error) {
        options.logger.warn(
          `[createWindow] reattach to existing host failed (${label}), falling back to respawn:`,
          error,
        );
      }
    }
    if (oldChild) {
      options.logger.info(
        `[createWindow] killing previous host process for (${label}), pid=${oldChild.pid ?? "unknown"}`,
      );
      options.disposeHostProcess(oldChild, `${label}:reload`, 150);
    }

    await spawnHostWhenEnvironmentReady(
      () => currentDomReadyGeneration === domReadyGeneration,
      (runtimeProcessEnvPatch) => {
        const child = options.spawnHostProcess(
          win,
          label,
          buildInitLocalMessage(runtimeProcessEnvPatch),
        );
        options.windowHostProcessMap.set(wcId, child);
        options.reattachRemoteWorkspaceSessionsForWindow(win, `${label}:renderer-ready`);
      },
      (cancel) => {
        cancelRuntimeProcessEnvWait = cancel;
      },
      "dom-ready",
    );
  });

  // Hide the last window instead of closing it (its Host keeps running); dispose only on a real close.
  attachMainWindowCloseLifecycle({
    win,
    label,
    forceQuit: () => options.forceQuitRef.current,
    confirmClose: (otherVisible) => options.confirmWindowClose?.(win, otherVisible) ?? true,
    hasOtherVisibleMainWindow: () =>
      [...options.windowHostProcessMap.keys()].some((otherId) => {
        if (otherId === win.webContents.id) return false;
        const other = BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.isDestroyed() && candidate.webContents.id === otherId,
        );
        return Boolean(other?.isVisible());
      }),
    onClosed: () => {
      cancelRuntimeProcessEnvWait?.();
      cancelRuntimeProcessEnvWait = null;
      options.logger.info(`[createWindow] window closed, killing host process (${label})`);
      const child = options.windowHostProcessMap.get(wcId);
      if (child) {
        options.disposeHostProcess(child, `${label}:window-closed`);
        options.windowHostProcessMap.delete(wcId);
      }
      options.disposeRemoteWorkspaceSessionsForWindow(wcId, `${label}:window-closed`);
    },
    logger: options.logger,
  });

  return win;
}

export function showCurrentWindowFromDock(primaryWindowCoordinator: {
  ensurePrimaryWindow(reason: string): Promise<void>;
}) {
  if (process.platform === "darwin" && !runtimeBackgroundAcceptance) {
    app.show();
  }

  void primaryWindowCoordinator.ensurePrimaryWindow("dock-show-current-window");
}

export function focusWorkspaceInExistingWindow(
  path: string,
  windowWorkspaceMap: Map<number, Set<string>>,
  options?: { skipWindowId?: number },
): { activated: boolean; winId?: number } {
  for (const [winId, pathSet] of windowWorkspaceMap) {
    if (options?.skipWindowId === winId) {
      continue;
    }
    if (!pathSet.has(path)) {
      continue;
    }

    const existingWin = BrowserWindow.fromId(winId);
    if (existingWin && !existingWin.isDestroyed()) {
      if (!runtimeBackgroundAcceptance && existingWin.isMinimized()) {
        existingWin.restore();
      }
      if (!runtimeBackgroundAcceptance) existingWin.focus();
      existingWin.webContents.send(PlatformChannels.FocusTab, path);
      return { activated: true, winId };
    }

    windowWorkspaceMap.delete(winId);
  }

  return { activated: false };
}

export function syncApplicationUnreadBadge(windowUnreadCountMap: Map<number, number>) {
  syncAppUnreadBadge({
    platform: process.platform,
    totalUnreadCount: sumWindowUnreadCounts(windowUnreadCountMap),
    setBadgeCount: (count) => {
      app.setBadgeCount(count);
    },
  });
}

export function handleWindowUnreadCountSync(
  win: BrowserWindow | null,
  payload: unknown,
  windowUnreadCountMap: Map<number, number>,
  logger: { warn: (...args: unknown[]) => void },
) {
  const unreadCount = parseWindowUnreadCount(payload);
  if (unreadCount == null) {
    logger.warn("[sync-window-unread-count] invalid payload:", payload);
    return false;
  }

  if (!win) {
    return false;
  }

  if (unreadCount === 0) {
    windowUnreadCountMap.delete(win.id);
  } else {
    windowUnreadCountMap.set(win.id, unreadCount);
  }
  syncApplicationUnreadBadge(windowUnreadCountMap);
  return true;
}

export {
  createDockProgressBarProjector,
  type ProgressBarWindow,
} from "./desktopDockProgress.js";

