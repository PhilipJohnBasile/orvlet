/* eslint-disable max-lines -- window chrome, webview security policy and popups for the same routing BrowserWindow cycle are kept together. */
import { applyEmbeddedBrowserGuestWebPreferences } from "./embeddedBrowserGuestPreferences.js";
import { app, BrowserWindow, clipboard, Menu, nativeTheme, screen, shell } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ContextMenuParams, WebContents, WindowOpenHandlerResponse } from "electron";
import type { Locale } from "@orvlet/shared";
import {
  DEFAULT_LOCALE,
  getDesktopMenuMessage,
  isTemporaryBrowserPartition,
  PlatformChannels,
} from "@orvlet/shared";
import { loadWindow, type WindowBootstrapOptions } from "./desktopHostProcess.js";
import { runtimeBackgroundAcceptance } from "./desktopRuntimeEnv.js";
import { revealMainWindow } from "./primaryWindowCoordinator.js";
import {
  MACOS_TRAFFIC_LIGHT_BASE_POSITION,
  syncWindowControlsOverlayForZoomLevel,
} from "./desktopWindowButtonPosition.js";
import {
  clampDesktopZoomLevel,
  resolveDesktopZoomFactorForLevel,
} from "./desktopZoom.js";
import { resolveDesktopWindowChromeState } from "./desktopWindowChromeState.js";
import { isAllowedEmbeddedBrowserUrl } from "./embeddedBrowserNavigationPolicy.js";
import { attachEmbeddedBrowserWindowOpenHandler } from "./embeddedBrowserWindowOpen.js";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import { getBrowserTaskProfiles, isTaskBrowserPartition } from "./browserTaskProfiles.js";
import { getBrowserTemporarySessions } from "./browserTemporarySessions.js";
import {
  ARTIFACT_PARTITION,
  applyArtifactWebviewAttach,
  isArtifactGuestWebContents,
} from "./artifacts/index.js";
import {
  createDesktopAppUrlMatcher,
  resolveAppSubframeNavigation,
  resolveAppWindowNavigation,
  resolveAppWindowOpen,
} from "./desktopRendererSecurityPolicy.js";
import {
  MIN_DESKTOP_WINDOW_HEIGHT,
  MIN_DESKTOP_WINDOW_WIDTH,
  type DesktopWindowSize,
} from "./desktopWindowSize.js";
import { resolveDesktopWindowPlacement } from "./desktopWindowPlacement.js";
import {
  classifyBrowserWindowKind,
  resolveNativeWindowTabbingOptions,
  type DesktopWindowKind,
} from "./desktopNativeWindowTabbing.js";
import {
  isSidePanePopoutWindowRequest,
  SIDE_PANE_POPOUT_WINDOW_OPTIONS,
} from "./sidePanePopoutWindowPolicy.row1390.js";
import {
  buildTextContextMenuTemplate,
  type TextContextMenuActions,
} from "./desktopNativeMenuTemplates.js";
// CDP-on-guest pivot: inbound browsers return `<webview>` rendering, so the host BrowserWindow needs to re-enable webviewTag,
// and in will/did-attach-webview performs guest hardening + URL whitelist + popup return to the inner tab.

const embeddedBrowserJavaScriptDialogPreloadPath = join(
  import.meta.dirname,
  "../preload/embeddedBrowserJavaScriptDialog.cjs",
);

let desktopAppUrlMatcher: ((url: string) => boolean) | null = null;

/** "This URL is the Orvlet interface": the packaged renderer files, or the development server when unpackaged. */
export function isDesktopAppUrl(url: string): boolean {
  desktopAppUrlMatcher ??= createDesktopAppUrlMatcher({
    rendererDirectoryUrl: pathToFileURL(join(import.meta.dirname, "../renderer/")).href,
    developmentServerUrl: app.isPackaged ? undefined : process.env["ELECTRON_RENDERER_URL"],
  });
  return desktopAppUrlMatcher(url);
}

/**
 * Keeps an Orvlet window on its own page: navigation elsewhere is cancelled, and `window.open` /
 * `target=_blank` never creates an Electron window. http(s) and mailto links go to the default
 * browser; every other scheme is dropped. See "Renderer security" in specs/standalone-desktop.md.
 */
export function restrictAppWindowNavigation(
  webContents: WebContents,
  logger: { warn: (...args: unknown[]) => void },
  surface: "owner" | "pane" = "owner",
): void {
  const openExternally = (url: string) => {
    void shell.openExternal(url).catch((error: unknown) => {
      logger.warn("[renderer-security] failed to open link in the default browser", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
  webContents.setWindowOpenHandler((details): WindowOpenHandlerResponse => {
    if (surface === "owner" && isSidePanePopoutWindowRequest(details)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: SIDE_PANE_POPOUT_WINDOW_OPTIONS,
      };
    }
    const decision = resolveAppWindowOpen(details.url);
    if (decision === "open-external") {
      openExternally(details.url);
    } else {
      logger.warn("[renderer-security] blocked window.open from the app window", {
        protocol: safeProtocol(details.url),
      });
    }
    return { action: "deny" };
  });
  webContents.on("did-create-window", (childWindow, details) => {
    if (surface !== "owner" || !isSidePanePopoutWindowRequest(details)) return;

    // Close the side-pane popout only on committed main-frame navigations (`did-navigate`),
    // never on `did-start-navigation`, so links blocked by `will-navigate` do not dismiss it.
    const closeChildOnOwnerNavigation = () => {
      if (!childWindow.isDestroyed()) childWindow.close();
    };
    webContents.on("did-navigate", closeChildOnOwnerNavigation);
    childWindow.once("closed", () => {
      webContents.off("did-navigate", closeChildOnOwnerNavigation);
    });

    // A detached preview keeps the same link checks and cannot open nested panes.
    restrictAppWindowNavigation(childWindow.webContents, logger, "pane");
    childWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
    attachNativeTextContextMenu(childWindow, { logger });
  });
  webContents.on("will-navigate", (event, url) => {
    const decision = surface === "pane"
      ? resolveAppWindowOpen(url)
      : resolveAppWindowNavigation(webContents.getURL(), url);
    if (decision === "allow") return;
    event.preventDefault();
    if (decision === "open-external") {
      openExternally(url);
      return;
    }
    logger.warn("[renderer-security] blocked app window navigation", {
      protocol: safeProtocol(url),
    });
  });
  // Subframes (such as local blob:/orvlet-media: PDF previews) never navigate to remote sites;
  // external http(s)/mailto links clicked inside them open in the default browser instead.
  webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) return;
    const decision = resolveAppSubframeNavigation(details.url, {
      currentFrameUrl: details.frame?.url,
      isMainFrameInitiator: details.initiator != null && details.initiator.parent === null,
    });
    if (decision === "allow") return;
    details.preventDefault();
    if (decision === "open-external") {
      openExternally(details.url);
      return;
    }
    logger.warn("[renderer-security] blocked app subframe navigation", {
      protocol: safeProtocol(details.url),
    });
  });
  // Server redirects of an allowed navigation are checked the same way.
  webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    const decision =
      isMainFrame === false
        ? resolveAppSubframeNavigation(url, { currentFrameUrl: event.frame?.url })
        : surface === "pane" ? "deny" : resolveAppWindowNavigation(webContents.getURL(), url);
    if (decision !== "allow") {
      event.preventDefault();
    }
  });
}

function safeProtocol(url: string): string {
  try {
    return new URL(url).protocol;
  } catch {
    return "invalid";
  }
}

function buildDesktopWindowVisualOptions() {
  if (process.platform !== "darwin") {
    // Linux: the native frame draws the window controls, a transparent window needs a compositor,
    // and the menu bar appears on Alt (specs/standalone-desktop.md, "Platform support").
    return {
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#1f1f1f" : "#ffffff",
      autoHideMenuBar: true,
    };
  }
  return {
    backgroundColor: "#00000000",
    titleBarStyle: "hidden" as const,
    trafficLightPosition: MACOS_TRAFFIC_LIGHT_BASE_POSITION,
    vibrancy: "under-window" as const,
    visualEffectState: "active" as const,
  };
}

function syncWindowFullscreenState(targetWindow: BrowserWindow) {
  if (targetWindow.isDestroyed()) {
    return;
  }

  targetWindow.webContents.send(
    PlatformChannels.WindowFullscreenChanged,
    targetWindow.isFullScreen(),
  );
}

function syncDesktopWindowChromeState(targetWindow: BrowserWindow) {
  if (targetWindow.isDestroyed()) return;

  targetWindow.webContents.send(
    PlatformChannels.DesktopWindowChromeStateChanged,
    resolveDesktopWindowChromeState(targetWindow.isMaximized()),
  );
}

export function createTextContextMenuActions(
  webContents: WebContents,
  params: ContextMenuParams,
  logger: { warn: (...args: unknown[]) => void },
): TextContextMenuActions {
  return {
    replaceMisspelling: (suggestion) => {
      if (!webContents.isDestroyed()) webContents.replaceMisspelling(suggestion);
    },
    learnSpelling: (word) => {
      if (webContents.isDestroyed()) return;
      if (!webContents.session.addWordToSpellCheckerDictionary(word)) {
        logger.warn("[context-menu] the spelling dictionary did not accept the word");
      }
    },
    lookUp: () => {
      if (process.platform === "darwin" && !webContents.isDestroyed()) {
        webContents.showDefinitionForSelection();
      }
    },
    openLink: (url) => {
      void shell.openExternal(url).catch((error: unknown) => {
        logger.warn("[context-menu] failed to open the link in the default browser", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    copyLink: (url) => clipboard.writeText(url),
    copyImage: () => {
      if (!webContents.isDestroyed()) webContents.copyImageAt(params.x, params.y);
    },
    // Electron shows the system save panel for a download without a save path.
    saveImage: () => {
      if (!webContents.isDestroyed()) webContents.downloadURL(params.srcURL);
    },
  };
}

/**
 * Attaches the native macOS text/link/image context menu to a BrowserWindow's WebContents
 * (specs/native-desktop-edges.md §2). Custom DOM context menus (file tree, task rows, diff lines,
 * terminal) call `event.preventDefault()` on DOM `contextmenu`, so Chromium never fires this event
 * for them and they remain untouched.
 */
export function attachNativeTextContextMenu(
  win: BrowserWindow,
  options: {
    logger: { warn: (...args: unknown[]) => void };
    currentApplicationLocale?: () => Locale;
  },
): void {
  win.webContents.on("context-menu", (_event, params) => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    // Spelling, Look Up, link, image, editing and Services items (specs/native-desktop-edges.md).
    // Labels are read on every right-click so they follow the application language.
    const locale = options.currentApplicationLocale?.() ?? DEFAULT_LOCALE;
    const template = buildTextContextMenuTemplate(params, {
      label: (id) => getDesktopMenuMessage(locale, id),
      actions: createTextContextMenuActions(win.webContents, params, options.logger),
    });

    if (!app.isPackaged) {
      if (template.length > 0) {
        template.push({ type: "separator" });
      }
      template.push({
        label: "Inspect Element",
        click: () => {
          if (!win.webContents.isDestroyed()) {
            win.webContents.inspectElement(params.x, params.y);
          }
        },
      });
    }

    if (template.length === 0) {
      return;
    }

    // Preventing and Terminal DOM Right menu doubles, no production environment Electron the original menu;
    // But the ordinary text selection zone and input box are not available DOM Menu, which leads to the right key copy/Close as being disabled. here only the original menu is added under the text editing vocabulary.
    Menu.buildFromTemplate(template).popup({
      window: win,
      // A Services submenu registers itself as the app's Services menu; give it back to the menu bar.
      callback: () => {
        if (process.platform === "darwin") {
          const appMenu = Menu.getApplicationMenu();
          if (appMenu) Menu.setApplicationMenu(appMenu);
        }
      },
    });
  });
}

const windowsPendingMaximize = new WeakSet<BrowserWindow>();

/**
 * Shows a main window created hidden by {@link createBrowserWindow} (a window restored as maximized is
 * maximized on its first show). Returns false when the window was already visible or destroyed.
 */
export function revealDesktopWindow(win: BrowserWindow): boolean {
  return revealMainWindow(win, runtimeBackgroundAcceptance);
}

export function createBrowserWindow(options: {
  iconPath: string;
  preloadPath: string;
  title?: string;
  bootstrap?: WindowBootstrapOptions;
  logger: { warn: (...args: unknown[]) => void };
  /** Desktop persistence page zooms in; the window is first applied when it is created, avoiding the first screen returning to the default size. */
  initialDesktopZoomLevel?: number;
  /** The main process set the service to read the latest ordinary window size with the maximum state. */
  initialWindowSize?: DesktopWindowSize;
  /** Opt-in macOS native window tabbing (MAC-15, default false). Ignored on all non-main window kinds. */
  nativeWindowTabbing?: boolean;
  /** Explicit window kind override; defaults to bootstrap?.windowRole ("task" | "quickEntry") or "main". */
  windowKind?: DesktopWindowKind;
  /** Read every time the original menu comes out and make sure that the application does not need to rebuild a window after changing the language. */
  currentApplicationLocale?: () => Locale;
  /** Records a popup of a tab the user does not control; returns the id its new tab must use. */
  reservePopupTab?: (openerWebContentsId: number) => string | undefined;
  resolveBrowserViewOwner?: (webContentsId: number) =>
    | {
        workspaceKey: string;
        remoteSessionId?: string;
        sessionId: string;
        browserId: string;
        browserGeneration: number;
        tabId: string;
      }
    | undefined;
}): BrowserWindow {
  const initialDesktopZoomLevel = clampDesktopZoomLevel(options.initialDesktopZoomLevel ?? 0);
  const initialDesktopZoomFactor = resolveDesktopZoomFactorForLevel(initialDesktopZoomLevel);
  // Size and position restore (specs/native-desktop-edges.md): a saved position is used only when it
  // is on a connected display, clamped to that display's work area; otherwise the window is centered.
  const initialWindowSize = resolveDesktopWindowPlacement(
    options.initialWindowSize,
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  );
  const windowKind = classifyBrowserWindowKind({
    windowKind: options.windowKind,
    windowRole: options.bootstrap?.windowRole,
  });
  const nativeTabbingOptions = resolveNativeWindowTabbingOptions({
    windowKind,
    nativeWindowTabbing: options.nativeWindowTabbing,
  });
  const win = new BrowserWindow({
    // Startup (specs/standalone-desktop.md): the window stays hidden until the renderer has painted the app
    // shell, so the first visible frame is the app, not an empty or flashing surface. See revealDesktopWindow.
    show: false,
    ...(runtimeBackgroundAcceptance ? { focusable: false } : {}),
    // A window restored as maximized is laid out at the work-area size from its first paint and maximized
    // when revealed, because maximize() would show the hidden window before it has painted.
    x: initialWindowSize.x,
    y: initialWindowSize.y,
    width: initialWindowSize.width,
    height: initialWindowSize.height,
    minWidth: MIN_DESKTOP_WINDOW_WIDTH,
    // 1280x720 The availability height of the desktop environment is usually lower than 768, A very high minimum height will result in the user’s failure to continue to shorten the window.
    minHeight: MIN_DESKTOP_WINDOW_HEIGHT,
    title: options.title,
    icon: options.iconPath,
    ...buildDesktopWindowVisualOptions(),
    ...nativeTabbingOptions,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // CDP-on-guest pivot: Inbound browsers are returned `<webview>` Rendering, the host must open webviewTag.
      webviewTag: true,
      v8CacheOptions: "bypassHeatCheck",
      // permanently backgroundThrottling=false We wake up the entire window renderer, all webview guest
      // and GPU. The window keeps default flow saving; the screening period only temporarily awakened owner renderer With the current objectives guest.
      ...(runtimeBackgroundAcceptance ? { backgroundThrottling: false } : {}),
      zoomFactor: initialDesktopZoomFactor,
    },
  });

  // The shrinking command originally only changed the current running window and was not restored after re-start.
  // When creating a window main The process first applied setting.json In the table shorten the archive, while covering Chromium Possibly remaining per-host zoom.
  win.webContents.setZoomFactor(initialDesktopZoomFactor);
  syncWindowControlsOverlayForZoomLevel(win, initialDesktopZoomLevel);

  if (initialWindowSize.maximized) {
    windowsPendingMaximize.add(win);
    // Whoever shows the window first (reveal, dock activation, a notification), it comes up maximized.
    win.once("show", () => {
      if (windowsPendingMaximize.delete(win) && !win.isDestroyed()) win.maximize();
    });
  }

  win.on("enter-full-screen", () => {
    syncWindowFullscreenState(win);
  });
  win.on("leave-full-screen", () => {
    syncWindowFullscreenState(win);
  });
  win.on("maximize", () => syncDesktopWindowChromeState(win));
  win.on("unmaximize", () => syncDesktopWindowChromeState(win));

  win.webContents.once("did-finish-load", () => {
    // Production package use loadFile(file://...) when the navigation, Chromium It may be reinstalled after the page is loaded
    // origin grade zoom Status, overwrites the default values for the persistence scale set by the window creation phase.
    // did-finish-load Then press again setting.json The archive is restored once, ensuring the production package and development mode localhost The behavior is consistent.
    win.webContents.setZoomFactor(initialDesktopZoomFactor);
    syncWindowControlsOverlayForZoomLevel(win, initialDesktopZoomLevel);
    syncWindowFullscreenState(win);
  });
  win.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // When navigation fails CDP target Data may remain original file:// URL, while renderer
      // actual document has entered chrome-error://; The recording master frame Failure can locate the real navigation root.
      options.logger.warn("[desktop-window] renderer did-fail-load", {
        errorCode,
        errorDescription,
        validatedURL,
        webContentsId: win.webContents.id,
      });
    },
  );

  restrictAppWindowNavigation(win.webContents, options.logger);

  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    // Artifact and MCP App guests use their own partition and policy (specs/artifacts.md).
    if (params.partition === ARTIFACT_PARTITION) {
      if (
        !applyArtifactWebviewAttach(
          webPreferences as unknown as Record<string, unknown>,
          params as unknown as Record<string, string | undefined>,
          options.logger,
        )
      ) {
        event.preventDefault();
      }
      return;
    }
    applyEmbeddedBrowserGuestWebPreferences(webPreferences, embeddedBrowserJavaScriptDialogPreloadPath);

    // Every guest lives in the shared embedded browser partition, a per-task browser partition or
    // a temporary signed-out partition (specs/browser-use.md, "Browser profiles"); all carry
    // default-deny permission handlers. A task or temporary partition is prepared before its first
    // guest attaches. Anything else is refused.
    if (params.partition !== EMBEDDED_BROWSER_PARTITION) {
      const prepared =
        (isTaskBrowserPartition(params.partition) &&
          getBrowserTaskProfiles()?.preparePartition(params.partition) === true) ||
        (isTemporaryBrowserPartition(params.partition) &&
          getBrowserTemporarySessions()?.preparePartition(params.partition) === true);
      if (!prepared) {
        options.logger.warn("[browser-pane] blocked webview outside the embedded browser partitions");
        event.preventDefault();
        return;
      }
    }

    delete params.preload;
    delete params.webpreferences;
    delete params.nodeintegration;
    // nodeIntegrationInSubFrames is guest Preference of creation; origination WebPreferences with original attach
    // The parameters are fixed true, Make sure that the real navigation occur frame Loading the same before the web script preload.
    // none src Heredity is empty frame Not to trigger preload, by preload The inner source frame The observer takes over.
    params.nodeintegrationinsubframes = "true";
    delete params.disablewebsecurity;
    delete params.allowpopups;

    // webview within target=_blank/window.open If completely banned popup It will appear as a click without response;
    // If you give up Electron The processing will create a separate Orvlet of BrowserWindow. It is reopened by the host
    // allowpopups, and in did-attach-webview Internal use setWindowOpenHandler United deny The window is created,
    // Again legally URL Routing to the inside Browser tab or a system browser.
    params.allowpopups = "true";
    const targetUrl = params.src ?? "about:blank";

    if (!isAllowedEmbeddedBrowserUrl(targetUrl)) {
      options.logger.warn(`[browser-pane] blocked unsupported webview url: ${targetUrl}`);
      event.preventDefault();
      return;
    }

  });

  win.webContents.on("did-attach-webview", (_event, guestWebContents) => {
    // Artifact guests never open windows or embedded browser tabs; their session denies popups.
    if (isArtifactGuestWebContents(guestWebContents)) return;
    attachEmbeddedBrowserWindowOpenHandler({
      guestWebContents,
      hostWebContents: win.webContents,
      resolveBrowserViewOwner: options.resolveBrowserViewOwner,
      reservePopupTab: options.reservePopupTab,
      // A popup of a temporary signed-out guest stays in that session's nonpersistent partition.
      resolveTemporaryPartition: (guest) =>
        getBrowserTemporarySessions()?.partitionOfSession(guest.session),
      logger: options.logger,
    });
  });

  win.webContents.on("did-start-navigation", (details) => {
    if (
      process.platform === "darwin" &&
      details.isMainFrame &&
      !details.isSameDocument &&
      !win.isDestroyed()
    ) {
      win.setRepresentedFilename("");
    }
  });

  attachNativeTextContextMenu(win, {
    logger: options.logger,
    currentApplicationLocale: options.currentApplicationLocale,
  });

  void Promise.resolve(loadWindow(win, "index", options.bootstrap)).catch((error: unknown) => {
    // loadFile/loadURL Return to navigation Promise The past was thrown away, the long run navigation failed
    // It will only appear chrome-error The page, the main process logs have no original abnormal tracking available.
    options.logger.warn("[desktop-window] renderer navigation rejected", error);
  });
  return win;
}
