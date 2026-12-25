import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "@orvlet/ui/styles.css";
import {
  GlobalDatabaseStartupLoading,
  StartupErrorBoundary,
  StartupShell,
  applyBootTheme,
  getInitialStartupShellSnapshot,
  markStartupPhase,
} from "@orvlet/ui/startup-shell";
import { InternalChannels } from "@orvlet/shared/channels";
import {
  databaseStartupStateSchema,
  type DatabaseStartupControl,
} from "@orvlet/shared/database-startup";
import {
  LAUNCH_MARKS_QUERY_KEY,
  parseLaunchMarks,
  type LaunchMarks,
} from "@orvlet/shared/launch-marks";
import {
  parseTaskNotificationSoundMessage,
  type BundledNotificationSound,
} from "@orvlet/shared/notification-sounds";
import { startPerformanceTimelineCleanup } from "./performanceTimelineCleanup.js";
import { parseRemoteWorkspaceServicePortMessage } from "./remoteWorkspaceServicePortBridge.js";
import { StartupRootCoordinator } from "./startupRootCoordinator.js";

type DesktopRendererImportMetaEnv = {
  VITE_ORVLET_E2E_STORE_BRIDGE?: string;
};

type AppRootModule = typeof import("./appRootLoader.js");

const DESKTOP_WINDOW_ROLE_QUERY_KEY = "windowRole";

startPerformanceTimelineCleanup();

// T4: at the same time the renderer bundle starts, parse the main-injected T0-T3 from the loadURL query.
const rendererStartedAt = Date.now();
markStartupPhase("rendererStart", rendererStartedAt);
const searchParams = new URLSearchParams(window.location.search);
const launchMarks: LaunchMarks | null = parseLaunchMarks(
  searchParams.get(LAUNCH_MARKS_QUERY_KEY),
);
(
  window as Window & {
    __ORVLET_RENDERER_START__?: number;
    __ORVLET_LAUNCH_MARKS__?: LaunchMarks | null;
  }
).__ORVLET_RENDERER_START__ = rendererStartedAt;
(window as Window & { __ORVLET_LAUNCH_MARKS__?: LaunchMarks | null }).__ORVLET_LAUNCH_MARKS__ =
  launchMarks;
registerE2EStoreBridgesIfEnabled();

function registerE2EStoreBridgesIfEnabled() {
  const env = ((import.meta as ImportMeta & { env?: DesktopRendererImportMetaEnv }).env ??
    {}) as DesktopRendererImportMetaEnv;
  if (env.VITE_ORVLET_E2E_STORE_BRIDGE !== "1") {
    return;
  }

  void import("@orvlet/ui/e2e-store-bridge").then(({ registerE2EStoreBridges }) => {
    registerE2EStoreBridges();
  });
}

// Restore stored boot theme and sync --theme-stage-backdrop synchronously before the first
// StartupShell paint so Light, Dim, and Dark frames match the live workspace immediately.
applyBootTheme();

const isMacDesktop = navigator.userAgent.includes("Mac");
// On macOS, the hidden native title bar still participates in mouse dragging; the deep floating layer needs the platform label to avoid its height.
document.documentElement.classList.toggle("platform-mac-desktop", isMacDesktop);
const isLocalDevelopmentRuntime =
  (globalThis as typeof globalThis & { __ORVLET_LOCAL_DEVELOPMENT_RUNTIME__?: boolean })
    .__ORVLET_LOCAL_DEVELOPMENT_RUNTIME__ === true;

function readBooleanFlag(name: string, defaultValue: boolean): boolean {
  const value = searchParams.get(name);
  if (value == null) return defaultValue;
  return value !== "false" && value !== "0";
}

function readStringFlag(name: string): string | undefined {
  const value = searchParams.get(name);
  return value == null || value.trim() === "" ? undefined : value;
}

const restoreSession = readBooleanFlag("restoreSession", true);
const supportsSettings = readBooleanFlag("supportsSettings", true);
const initialWorkspaceAbsPath = readStringFlag("initialWorkspacePath");
const initialWorkspacePurpose = readStringFlag("initialWorkspacePurpose");
const unavailableWorkspacePath = readStringFlag("unavailableWorkspacePath");
// Task window (specs/desktop-windows.md): the task to open, and the page role set by Main.
const initialTaskId = readStringFlag("initialTaskId");
const windowRoleRaw = readStringFlag(DESKTOP_WINDOW_ROLE_QUERY_KEY);

const appRoot = createRoot(document.getElementById("root")!);
let rootModulePromise: Promise<AppRootModule> | null = null;

function ensureAppRootModuleLoading(): Promise<AppRootModule> {
  if (!rootModulePromise) {
    rootModulePromise = import("./appRootLoader.js");
    void rootModulePromise.then(
      (module) => startupCoordinator.attachRootModule(module),
      (error: unknown) => startupCoordinator.failRootModule(error),
    );
  }
  return rootModulePromise;
}

function playTaskNotificationSound(sound: BundledNotificationSound): Promise<void> {
  return ensureAppRootModuleLoading().then(
    (module) => module.playTaskNotificationSound(sound),
    () => undefined,
  );
}

const sendStartupControl = (control: DatabaseStartupControl) =>
  window.postMessage({ type: InternalChannels.DatabaseStartupControl, control }, "*");

function renderRootLoadFailure(error: Error): void {
  const summary = error.message.trim() || "Could not load application bundle.";
  appRoot.render(
    <div className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground">
      <div
        role="alert"
        data-testid="startup-root-load-error"
        className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-md"
      >
        <h1 className="text-ui-lg font-medium text-foreground">
          Orvlet could not finish loading
        </h1>
        <p className="mt-2 text-ui-base text-foreground-subtle">
          Reload this window to try again without losing your local data.
        </p>
        <div className="mt-4 rounded-lg border border-border bg-background px-3 py-2 font-mono text-ui-sm text-foreground-subtle">
          {summary}
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-7 items-center justify-center rounded-lg bg-primary px-3 text-ui-base font-medium text-primary-foreground hover:bg-primary/85"
          >
            Reload
          </button>
        </div>
      </div>
    </div>,
  );
}

const startupCoordinator = new StartupRootCoordinator<AppRootModule>({
  onMountRoot: (rootModule, port, pendingRemotePorts) => {
    clearTimeout(firstStartupStateTimer);
    rootModule.mountDesktopBusinessRoot({
      appRoot,
      port,
      pendingRemotePorts,
      isMacDesktop,
      isLocalDevelopmentRuntime,
      windowRoleRaw,
      restoreSession,
      supportsSettings,
      initialWorkspaceAbsPath,
      initialWorkspacePurpose,
      unavailableWorkspacePath,
      initialTaskId,
    });
  },
  onRemotePortReady: (rootModule, registration) => {
    rootModule.registerRemoteWorkspaceServicePort(registration);
  },
  onRootLoadError: (error) => {
    clearTimeout(firstStartupStateTimer);
    console.error("[startup] Failed to load lazy business root module:", error);
    renderRootLoadFailure(error);
  },
});

function StartupReadyNotifier() {
  useEffect(() => {
    // T5: React's first commit, which paints the full-bleed app shell before the Local Host is ready.
    (window as Window & { __ORVLET_REACT_COMMIT_AT__?: number }).__ORVLET_REACT_COMMIT_AT__ =
      Date.now();
    markStartupPhase("cachedShellCommit");
    requestAnimationFrame(() => requestAnimationFrame(() => markStartupPhase("cachedShellPainted")));
  }, []);

  return null;
}

function renderDatabaseStartup(): void {
  if (startupCoordinator.isMounted || startupCoordinator.loadError) return;
  const state = startupCoordinator.state;
  appRoot.render(
    <StartupErrorBoundary>
      <StartupReadyNotifier />
      <GlobalDatabaseStartupLoading
        state={state}
        onRetry={() => {
          if (state)
            sendStartupControl({
              action: "retry",
              attemptId: state.attemptId,
            });
        }}
        onCopy={(details) => navigator.clipboard.writeText(details)}
        onExit={() => sendStartupControl({ action: "exit" })}
        shell={
          <StartupShell
            snapshot={getInitialStartupShellSnapshot()}
            isMacDesktop={isMacDesktop}
          />
        }
      />
    </StartupErrorBoundary>,
  );
}

const firstStartupStateTimer = setTimeout(() => {
  const now = Date.now();
  if (
    !startupCoordinator.setFallbackStateIfEmpty({
      schemaVersion: 1,
      startupId: "unavailable",
      attemptId: "startup-channel-unavailable",
      sequence: 0,
      startedAt: rendererStartedAt,
      updatedAt: now,
      phase: "failed",
      errorCode: "startup_status_timeout",
      disk: [],
    })
  ) {
    return;
  }
  renderDatabaseStartup();
}, 30_000);

function handleServicePortMessage(event: MessageEvent): void {
  if (event.source === window && event.data?.type === InternalChannels.DatabaseStartupState) {
    const result = databaseStartupStateSchema.safeParse(event.data.state);
    if (!result.success || startupCoordinator.isMounted) return;
    const next = result.data;
    markStartupPhase("firstStartupState");
    if (next.phase === "ready") markStartupPhase("databaseReady");
    if (!startupCoordinator.acceptState(next)) return;
    clearTimeout(firstStartupStateTimer);
    renderDatabaseStartup();
    return;
  }

  const notificationSound = parseTaskNotificationSoundMessage(event.data);
  if (notificationSound) {
    void playTaskNotificationSound(notificationSound);
    return;
  }

  const remoteWorkspacePort = parseRemoteWorkspaceServicePortMessage(event);
  if (remoteWorkspacePort) {
    startupCoordinator.acceptRemoteWorkspacePort(remoteWorkspacePort);
    return;
  }

  if (
    event.source !== window ||
    event.data?.type !== InternalChannels.ServicePort ||
    startupCoordinator.isMounted
  )
    return;
  const port = event.ports[0];
  if (!port) return;
  markStartupPhase("servicePort");
  startupCoordinator.acceptServicePort({ databaseStartupId: event.data.databaseStartupId }, port);
}

// Register message listeners synchronously BEFORE first paint and BEFORE the lazy root import so
// early ServicePort / DatabaseStartupState / ScopedServicePort messages from preload can never race.
window.addEventListener("message", handleServicePortMessage);
// Startup (specs/standalone-desktop.md): commit the app shell synchronously so the window's first painted
// frame, which Main waits for before showing the window, is the full-bleed shell rather than an empty page.
flushSync(renderDatabaseStartup);
sendStartupControl({ action: "snapshot" });
// Begin loading the full business root bundle immediately in parallel with Local Host startup.
void ensureAppRootModuleLoading();
