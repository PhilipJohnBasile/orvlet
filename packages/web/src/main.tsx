import { connectViaWebSocket, type WebSocketConnectionCloseEvent } from "@orvlet/client";
import {
  AppErrorBoundary,
  installPageTranslationGuard,
  Root,
  OrvletIntlProvider,
  playTaskNotificationSound,
  type Theme,
} from "@orvlet/ui";
import "@orvlet/ui/styles.css";
import { createRoot } from "react-dom/client";


import type { IPlatformService, RemoteTarget, ServerRemoteInfo } from "@orvlet/shared";
import { createWebClipboard } from "./webClipboard.js";
import { WEB_DEFAULT_THEME, resolveWebInitialTheme } from "./webThemeSeed.js";
import { openExternalInWeb } from "./openExternalAcknowledgement.js";
import { createNativeMacPlatform, isNativeMacBridgeAvailable } from "./nativeMacBridge.js";
import {
  resolveMacDesktopRuntimeCapabilities,
  type NativeMacServerCapabilities,
} from "./nativeMacBridgeBrowserGuest.js";
import { showWebTaskNotification } from "./webTaskNotification.js";
import {
  WebBootstrapErrorScreen,
  formatWebSocketDisconnectMessage,
} from "./WebBootstrapErrorScreen.js";

installPageTranslationGuard();

function resolveWebThemePreference(defaultTheme: Theme = WEB_DEFAULT_THEME): Theme {
  const saved = localStorage.getItem("orvlet-theme");
  return resolveWebInitialTheme({ storedTheme: saved, defaultTheme });
}

// Initial theme: defaults to Orvlet dark; the useTheme hook takes over afterwards
// system mode requires a system preference; non-system modes use the stored value directly
{
  // Preserve the stored theme; the ordinary browser workspace defaults to dark.
  const saved = resolveWebThemePreference();
  const preferDimForSystemDark = localStorage.getItem("orvlet-prefer-dim-for-system-dark") === "true";
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? preferDimForSystemDark
          ? "dim"
          : "dark"
        : "light"
      : saved === "dim" || saved === "orvlet-dim"
        ? "dim"
        : saved === "dark" || saved === "orvlet-dark"
          ? "dark"
          : "light";
  const appliedTheme =
    saved === "system"
      ? resolved === "dim"
        ? "orvlet-dim"
        : resolved === "dark"
          ? "orvlet-dark"
          : "orvlet-light"
      : saved === "dark"
        ? "orvlet-dark"
        : saved === "dim"
          ? "orvlet-dim"
          : saved === "light"
            ? "orvlet-light"
            : saved;
  document.documentElement.classList.toggle("dark", resolved !== "light");
  document.documentElement.classList.toggle("theme-orvlet-light", appliedTheme === "orvlet-light");
  document.documentElement.classList.toggle("theme-orvlet-dim", appliedTheme === "orvlet-dim");
  document.documentElement.classList.toggle("theme-orvlet-dark", appliedTheme === "orvlet-dark");
  document.documentElement.setAttribute("data-theme-appearance", resolved);
}

async function resolveFeedbackUrl(): Promise<string | undefined> {
  return "https://github.com/PhilipJohnBasile/orvlet/issues";
}

const root = createRoot(document.getElementById("root")!);


interface WebBootstrapResult {
  wsUrl: string;
  initialWorkspaceAbsPath?: string;
  initialWorkspaceIdentity?: string;
  initialTaskId?: string;
  restoreSession?: boolean;
  allowOpenWorkspace?: boolean;
  nativeMacServerCapabilities?: NativeMacServerCapabilities;
}

function createWebPlatform(): IPlatformService {
  return {
    ...createWebClipboard(navigator.clipboard),
    canSelectFilePath: false,
    // The web side cannot open the system directory picker
    selectDirectory: () => Promise.resolve(null),
    // The web side cannot open the system file picker
    selectFile: () => Promise.resolve(null),
    selectFiles: () => Promise.resolve([]),
    getPathForFile: () => null,
    createTempTextAttachment: () =>
      Promise.reject(new Error("Temporary text attachments require a desktop host")),
    onRemoteConnectionLog: () => () => {},
    onRemoteSessionClosed: () => () => {},
    // Web No window management
    activateOrSetWorkspace: () => Promise.resolve({ activated: false }),
    // TODO(web-remote-workspace): normal web mode guarantees the server-side local workspace is available first.
    // remote WebSocket only exposes part of the service; Root/RemoteServiceAccess needs the full one
    // accessor not matched; opening ?remote=<id> directly lands on a project guide or front screen card
    connectRemote(options: RemoteTarget) {
      return Promise.resolve({
        success: false,
        error: `Remote connect is not supported in Web mode yet: ${options.kind}`,
      });
    },
    cancelPendingRemoteConnection: (_requestId?: string) => Promise.resolve(),
    disposeRemoteSession: () => Promise.resolve(),
    isDockerAvailable: () => Promise.resolve(false),
    listWSLDistros: () => Promise.resolve([]),
    listDockerContainers: () => Promise.resolve([]),
    listSSHConfigAliases: () => Promise.resolve([]),
    loadMcpFromUserDirectory: () => Promise.resolve({ servers: [] }),
    saveMcpToUserDirectory: () =>
      Promise.resolve({
        success: false,
        error: "MCP native directory management requires a desktop attachment",
      }),
    migrateLegacyCommonMcp: () =>
      Promise.resolve({
        servers: {},
        totalCount: 0,
        importedCount: 0,
        skippedCount: 0,
      }),
    openExternal: (url) =>
      openExternalInWeb(url, (targetUrl, target, features) => window.open(targetUrl, target, features)),
    openFeedback: async () => {
      const feedbackUrl = await resolveFeedbackUrl();
      if (!feedbackUrl) {
        return;
      }
      window.open(feedbackUrl, "_blank", "noopener,noreferrer");
    },
    openInFileManager: () =>
      Promise.resolve({ success: false, error: "Not supported in web mode" }),
    notifyRendererReady: () => {},
    showTaskNotification: (payload) => {
      showWebTaskNotification(payload, {
        hasFocus: () => document.hasFocus(),
        NotificationCtor:
          typeof window.Notification === "undefined" ? undefined : window.Notification,
        playSound: playTaskNotificationSound,
      });
    },
    // Web No need to cross the window tab management
    syncWindowTabs: () => {},
    // Web There is no host Dock / Task bar logo, keep the empty implementation to compatible unified platform interface
    syncWindowUnreadCount: () => {},
    syncActiveTaskSession: () => {},
    onFocusTab: () => () => {},
    onNewTab: () => () => {},
    onCloseActiveContextRequest: () => () => {},
    onOpenBrowserUrl: () => () => {},
    onNewTask: () => () => {},
    onOpenWorkspace: () => () => {},
    onWindowFullscreenChanged: () => () => {},
    onTaskNotificationClick: () => () => {},
    exportLogs: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    captureWindowScreenshot: () => Promise.resolve(null),
    importChromeBrowserData: (request) =>
      Promise.resolve({
        success: false,
        ...(request?.source ? { source: request.source } : {}),
        cookies: { imported: 0, skipped: 0, failed: 0, partitionedSkipped: 0 },
        localStorage: {
          originsImported: 0,
          entriesImported: 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
        error:
          request?.source === "safari"
            ? ("safari_import_not_supported" as const)
            : ("chrome_import_not_supported" as const),
      }),
    clearEmbeddedBrowserData: () =>
      Promise.resolve({ success: false, error: "Not supported in web mode" }),
    getDesktopSessionActivity: () => Promise.resolve({ runningAgentSessionCount: 0 }),
    getDesktopZoomLevel: () => Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: () => () => {},
    getInstalledEditors: () => Promise.resolve([]),
    openInEditor: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    executeDesktopCommand: () => Promise.resolve(),
    setApplicationLocale: (_locale) => Promise.resolve(),
    setTitleBarTheme: () => Promise.resolve(),
  };
}

function resolveDefaultWsOrigin(): string {
  return `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
}

async function resolveWebBootstrap(): Promise<WebBootstrapResult> {
  const params = new URLSearchParams(window.location.search);
  const remoteId = params.get("remote");
  const wsUrl = remoteId
    ? `${resolveDefaultWsOrigin()}/ws/remote/${remoteId}`
    : `${resolveDefaultWsOrigin()}/ws`;

  if (remoteId) {
    return { wsUrl };
  }

  try {
    const response = await fetch("/api/server-info", {
      cache: "no-store",
    });
    if (!response.ok) {
      return { wsUrl };
    }
    const serverInfo = (await response.json()) as Partial<ServerRemoteInfo> & {
      capabilities?: Partial<ServerRemoteInfo["capabilities"]> & NativeMacServerCapabilities;
    };
    const workspace = Array.isArray(serverInfo.workspaces) ? serverInfo.workspaces[0] : undefined;
    const caps = serverInfo.capabilities;
    const nativeMacServerCapabilities: NativeMacServerCapabilities | undefined = caps
      ? {
          ...(typeof caps.nativeMacHost === "boolean" ? { nativeMacHost: caps.nativeMacHost } : {}),
          ...(typeof caps.remoteWorkspaces === "boolean"
            ? { remoteWorkspaces: caps.remoteWorkspaces }
            : {}),
          ...(typeof caps.embeddedBrowser === "boolean"
            ? { embeddedBrowser: caps.embeddedBrowser }
            : {}),
          ...(typeof caps.persistentTerminals === "boolean"
            ? { persistentTerminals: caps.persistentTerminals }
            : {}),
        }
      : undefined;
    return {
      wsUrl,
      ...(workspace?.path ? { initialWorkspaceAbsPath: workspace.path } : {}),
      ...(workspace?.workspaceIdentity
        ? { initialWorkspaceIdentity: workspace.workspaceIdentity }
        : {}),
      ...(nativeMacServerCapabilities ? { nativeMacServerCapabilities } : {}),
    };
  } catch {
    return { wsUrl };
  }
}

function renderWebBootstrapError(error: unknown, title?: string): void {
  document.title = isNativeMacBridgeAvailable() ? "Orvlet" : "Orvlet - Web";
  root.render(
    <WebBootstrapErrorScreen
      title={title}
      message={error instanceof Error ? error.message : String(error)}
    />,
  );
}

async function bootstrapWebApp() {
  let bootstrap: WebBootstrapResult;
  try {
    bootstrap = await resolveWebBootstrap();
  } catch (error) {
    renderWebBootstrapError(error);
    return;
  }

  let unloading = false;
  window.addEventListener("pagehide", () => {
    unloading = true;
  });

  try {
    let connected = false;
    let closedEvent: WebSocketConnectionCloseEvent | null = null;
    const services = await connectViaWebSocket(bootstrap.wsUrl, {
      onClose: (event) => {
        closedEvent = event;
        if (!connected || unloading) {
          return;
        }
        renderWebBootstrapError(
          new Error(formatWebSocketDisconnectMessage(event)),
          "Connection lost",
        );
      },
    });
    if (closedEvent) {
      if (!unloading) {
        renderWebBootstrapError(
          new Error(formatWebSocketDisconnectMessage(closedEvent)),
          "Connection lost",
        );
      }
      return;
    }
    connected = true;
    const nativeMac = isNativeMacBridgeAvailable();
    const runtimeCapabilities = resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: nativeMac,
      source: window,
      origin: window.location.origin,
      serverCapabilities: bootstrap.nativeMacServerCapabilities,
    });
    const webPlatform = createWebPlatform();
    const platform = nativeMac ? createNativeMacPlatform(webPlatform) : webPlatform;
    document.title = nativeMac ? "Orvlet" : "Orvlet - Web + Server";

    root.render(
      <AppErrorBoundary>
        <OrvletIntlProvider
          settingService={services.settingService}
          broadcastService={services.broadcastService}
        >
          <Root
            services={services}
            platform={platform}
            isMacDesktop={nativeMac}
            initialWorkspaceAbsPath={bootstrap.initialWorkspaceAbsPath}
            initialWorkspaceIdentity={bootstrap.initialWorkspaceIdentity}
            initialTaskId={bootstrap.initialTaskId}
            restoreSession={bootstrap.restoreSession}
            allowOpenWorkspace={nativeMac || bootstrap.allowOpenWorkspace}
            preferDirectoryBrowser={!nativeMac}
            supportsEmbeddedBrowser={runtimeCapabilities.supportsEmbeddedBrowser}
            allowRemoteWorkspace={runtimeCapabilities.allowRemoteWorkspace}
            statusFirstWindowTitle
          />
        </OrvletIntlProvider>
      </AppErrorBoundary>,
    );
  } catch (error) {
    renderWebBootstrapError(error);
  }
}

void bootstrapWebApp();
