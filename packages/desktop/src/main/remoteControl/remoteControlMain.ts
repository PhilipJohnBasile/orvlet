// Electron glue for remote control (specs/remote-control.md): Settings calls, the per-window relay
// channels and the OS-backed encryption. Every channel is behind the IPC sender gate (only the
// Orvlet interface's main frame reaches it), and every renderer message is validated here.
import type { MilestoneSource } from "@orvlet/shared/mcp-events-publisher";
import { McpWebhookSinkManager } from "@orvlet/services/mcp-events";
import { pairingAnswer } from "./remoteControlPairingAnswer.js";
import { createHostBrowserTabs } from "../browserTabs/hostBrowserTabs.js";
import type { BrowserTabsBackend } from "./remoteControlBrowserTabs.js";
import { readDesktopProjectPrefs } from "./remoteControlProjectPrefs.js";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { observeCreatedWindows } from "../observeCreatedWindows.js";
import { PlatformChannels, type RemoteControlState } from "@orvlet/shared";
import { createDesktopCredentialEncryption, isOsBackedEncryptionAvailable } from "../desktopCredentialEncryption.js";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { RemoteControlController, type RemoteControlControllerDeps } from "./remoteControlController.js";
import { createFileBackedPreviewTunnelPolicySource } from "./previewTunnelServer.js";
import { registerRemoteControlRelayIpc } from "./remoteControlRelayIpc.js";
import { isManagedFeatureAllowed } from "@orvlet/shared/managed-requirements";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import { randomUUID } from "node:crypto";
import { createRemoteDictation, type RemoteDictationDeps } from "./remoteControlDictation.js";
import { createPhoneRoutes, type PhoneRoutesDeps } from "./remoteControlPhoneRoutes.js";
import { createPhoneSchedulesHandler, type PhoneScheduleDeps } from "./remoteControlPhoneSchedules.js";
import { createPhoneSettingsHandler, readStartupDiagnostics } from "./remoteControlPhoneSettings.js";
import { createPhoneWorkspace } from "./remoteControlPhoneWorkspace.js";
import { remoteControlPhoneOpResultSchema } from "@orvlet/shared/remoteControlPhoneOps";
import { listRemoteControlInterfaces } from "./remoteControlNetwork.js";
import { RemoteControlRelay } from "./remoteControlRelay.js";
import { RemoteControlStore } from "./remoteControlStore.js";
import { REMOTE_MCP_GRANTS_FILE_NAME } from "../remoteMcp/remoteMcpGrantStore.js";
import { createRemoteMcpService } from "../remoteMcp/remoteMcpService.js";
import { remoteMcpAccessChoiceSchema } from "@orvlet/shared/mcp-access";
import type { RemoteMcpBridge } from "../remoteMcp/remoteMcpTools.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const TICK_MS = 15_000;

export function installRemoteControl(options: {
  logger: Logger;
  verifySettingsPairing: () => Promise<boolean>;
  /** The main application windows, front to back. */
  listMainWindows: () => BrowserWindow[];
  /**
   * Whether the HTTPS listener is running (specs/remote-control.md, "Always-on Mac"). Main keeps
   * the Mac awake while it is, so a paired phone can start a task without the app being asleep.
   */
  onListenerState?: (running: boolean) => void;
  /** The Labs switch for environment links (specs/peer-environments.md); off when absent. */
  linksEnabled?: () => boolean;
  /** This Mac's settings, for the speech model the user chose (row 3157). */
  readSettings?: RemoteDictationDeps["readSettings"];
  /** The Mac's transcribers (row 3157); null until voice is set up. */
  transcribers?: () => Pick<RemoteDictationDeps, "transcribe" | "transcribeSenseVoice"> | null;
  /** This Mac's settings service for the phone's Settings page (row 3220). */
  settings?: {
    read(): Promise<Record<string, unknown>>;
    update(patch: Record<string, unknown>): Promise<void>;
    lockedKeys(): Promise<readonly string[]>;
  };
  /** The Mac's log folder, for the seven-day startup diagnostics (row 3220). */
  logDir?: () => string;
  /** Live browser tabs for the phone's picture-in-picture (row 3056); null until the browser exists. */
  browserPreview?: () => {
    list(): Array<{ tabId: string; title: string; ownerKey: string }>;
    capture(tabId: string, ownerKey: string): Promise<{ ok: true; png: Buffer } | { ok: false; reason: "closed" | "owner-changed" | "failed" }>;
  } | null;
  /** The simulator and emulator screens (row 3162); null until they exist. */
  deviceScreens?: () => PhoneRoutesDeps["screens"] | null;
  /** Peer endpoints for linked environments (resources, usage, routed source control). */
  peer?: RemoteControlControllerDeps["peer"];
  /** Connected peer environments a paired phone may cycle to (row 3221). */
  peerHosts?: RemoteControlControllerDeps["peerHosts"];
  /** The in-process MCP bridge for the remote MCP endpoint (row 3060); late-bound, null while unavailable. */
  remoteMcpMilestones?: { source: MilestoneSource; available(): boolean };
  remoteMcpBridge?: () => RemoteMcpBridge | null;
}): { shutdown(): Promise<void>; startPairing(scopes: readonly string[] | undefined): ReturnType<typeof pairingAnswer> extends infer R ? Promise<R> : never; readonly browserTabs: BrowserTabsBackend | undefined } {
  const { logger } = options;
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  let controller: RemoteControlController | null = null;
  const relay = new RemoteControlRelay({
    now: Date.now,
    windowOrder: () => options.listMainWindows().filter((window) => !window.isDestroyed()).map((window) => window.id),
    sendWindowState: (windowId, state) => {
      mainWindow(windowId)?.webContents.send(PlatformChannels.RemoteControlWindowState, state);
    },
    sendAction: (windowId, action) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.RemoteControlAction, action);
      return true;
    },
    sendStart: (windowId, start) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.RemoteControlStart, start);
      return true;
    },
    sendArtifactRequest: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.RemoteControlArtifactRequest, request);
      return true;
    },
    sentMessages: () => controller?.sentMessages().slice(0, 200) ?? [],
  });

  const encryption = createDesktopCredentialEncryption({
    whenReady: () => app.whenReady(),
    safeStorage,
  });
  const store = new RemoteControlStore(
    join(dirname(resolveDesktopSettingsFilePath()), "remote-control.json"),
    encryption,
  );
  // Remote MCP endpoint (specs/remote-mcp-oauth.md): sealed grants beside remote-control.json.
  const source = options.remoteMcpMilestones?.source;
  const events = source ? { source, webhooks: new McpWebhookSinkManager(source) } : null;
  const remoteMcp = createRemoteMcpService({
    events: () => options.remoteMcpMilestones?.available() ? events : null,
    filePath: join(dirname(resolveDesktopSettingsFilePath()), REMOTE_MCP_GRANTS_FILE_NAME),
    encryption,
    now: Date.now,
    version: app.getVersion(),
    devices: () => controller?.devices() ?? [],
    isAuthLocked: (source) => controller?.mcpAuthLocked(source) ?? true,
    recordAuthFailure: (source) => controller?.recordMcpAuthFailure(source),
    spendPairingCode: (code, source) =>
      controller ? controller.spendPairingCodeForMcpApproval(code, source) : Promise.resolve({ ok: false as const, reason: "noSession" as const }),
    bridge: (method, params, client, signal, bridgeOptions) => {
      const bridge = options.remoteMcpBridge?.();
      if (!bridge) return Promise.reject({ error: { code: "unavailable", message: "Orvlet's MCP tools are not available right now." } });
      return bridge(method, params, client, signal, bridgeOptions);
    },
    onError: (error) => logger.warn("[remote-mcp] request failed", error),
  });
  const broadcast = (state: RemoteControlState) => {
    options.onListenerState?.(state.running);
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.RemoteControlStateChanged, state);
      }
    }
  };
  const dictation =
    options.readSettings && options.transcribers
      ? createRemoteDictation({
          readSettings: options.readSettings,
          transcribe: (audio, language, signal, model) => {
            const run = options.transcribers?.()?.transcribe;
            if (!run) return Promise.reject(new Error("unavailable"));
            return run(audio, language, signal, model);
          },
          transcribeSenseVoice: (audio, language, signal) => {
            const run = options.transcribers?.()?.transcribeSenseVoice;
            if (!run) return Promise.reject(new Error("unavailable"));
            return run(audio, language, signal);
          },
          now: Date.now,
        })
      : undefined;
  // Scheduled tasks live in a window's automation service: one operation at a time is relayed to the frontmost window.
  const pendingPhoneOps = new Map<string, { windowId: number; timer: NodeJS.Timeout; resolve(result: { ok: boolean; message?: string; data?: unknown }): void }>();
  const requestPhoneOp: PhoneScheduleDeps["request"] = (request) => {
    const window = options.listMainWindows().find((candidate) => !candidate.isDestroyed() && !candidate.webContents.isDestroyed());
    if (!window) return Promise.resolve({ ok: false, message: "No window is open on your Mac." });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingPhoneOps.delete(requestId)) resolve({ ok: false, message: "The Mac did not answer. Try again or use the Mac." });
      }, 20_000);
      pendingPhoneOps.set(requestId, { windowId: window.id, timer, resolve });
      window.webContents.send(PlatformChannels.RemoteControlPhoneOp, { ...request, requestId });
    });
  };
  ipcMain.on(PlatformChannels.RemoteControlPhoneOpResult, (event, payload: unknown) => {
    const parsed = remoteControlPhoneOpResultSchema.safeParse(payload);
    if (!parsed.success) return;
    const pending = pendingPhoneOps.get(parsed.data.requestId);
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!pending || !sender || sender.id !== pending.windowId) return;
    pendingPhoneOps.delete(parsed.data.requestId);
    clearTimeout(pending.timer);
    pending.resolve({ ok: parsed.data.ok, ...(parsed.data.message ? { message: parsed.data.message } : {}), ...(parsed.data.data !== undefined ? { data: parsed.data.data } : {}) });
  });
  const workspace = createPhoneWorkspace({
    projects: () => controller?.phoneProjects() ?? [],
    commentsPath: join(dirname(resolveDesktopSettingsFilePath()), "remote-control-phone-review.json"),
    now: Date.now,
    warn: (message) => logger.warn(`[remote-control] ${message}`),
  });
  const settingsFilePath = resolveDesktopSettingsFilePath();
  const previewTunnelPolicy = createFileBackedPreviewTunnelPolicySource({
    settingsFilePath,
    logger,
  });
  const settings = options.settings;
  const phoneRoutes = createPhoneRoutes({
    now: Date.now,
    newId: () => randomUUID(),
    ...(dictation ? { dictation } : {}),
    ...(options.browserPreview
      ? {
          browser: {
            list: async () => (options.browserPreview?.()?.list() ?? []).map((tab) => ({ tabId: tab.tabId, title: tab.title })),
            open: async (tabId: string) => {
              const tab = options.browserPreview?.()?.list().find((candidate) => candidate.tabId === tabId);
              return tab ? { ok: true as const, title: tab.title, ownerKey: tab.ownerKey } : { ok: false as const, message: "That browser tab is not open on your Mac." };
            },
            capture: async (tabId: string, ownerKey: string) => {
              const captured = await options.browserPreview?.()?.capture(tabId, ownerKey);
              if (captured?.ok) return { ok: true as const, mimeType: "image/png", data: captured.png.toString("base64"), capturedAt: Date.now() };
              const message = captured?.reason === "owner-changed" ? "This tab moved to another task or window, so the preview ended." : captured?.reason === "closed" ? "This tab was closed, so the preview ended." : "The tab could not be captured.";
              return { ok: false as const, message };
            },
          },
        }
      : {}),
    advancedClosers: { closeAll: () => workspace.closeAll(), closeDevice: (deviceId) => workspace.closeDevice(deviceId) },
    advanced: {
      workspace: workspace.handler,
      schedules: createPhoneSchedulesHandler({ projects: () => controller?.phoneProjects() ?? [], models: () => controller?.phoneModels() ?? [], request: requestPhoneOp }),
      ...(settings
        ? {
            settings: createPhoneSettingsHandler({
              read: settings.read,
              update: async (patch) => {
                await settings.update(patch);
                previewTunnelPolicy.notifyChanged?.();
              },
              lockedKeys: settings.lockedKeys,
              diagnostics: () => (options.logDir ? readStartupDiagnostics(options.logDir(), Date.now()) : Promise.resolve([])),
              clientStorageKeys: ["orvlet-remote-control-drafts", "orvlet-remote-control-view", "orvlet-remote-control-pending"],
            }),
          }
        : {}),
    },
    screens: {
      list: async () => (await options.deviceScreens?.()?.list()) ?? { supported: false, devices: [], notes: [] },
      capture: async (request) => (await options.deviceScreens?.()?.capture(request)) ?? { ok: false, code: "unavailable", message: "Simulators are not available." },
    },
  });
  controller = new RemoteControlController({
    phoneRoutes,
    store,
    relay,
    listInterfaces: () => listRemoteControlInterfaces(networkInterfaces()),
    encryptionAvailable: async () => {
      await app.whenReady();
      return isOsBackedEncryptionAvailable(safeStorage);
    },
    projectPrefs: readDesktopProjectPrefs,
    onStateChanged: broadcast,
    logger,
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: app.getVersion() }),
    uploadsPath: join(dirname(settingsFilePath), "remote-control-uploads"),
    // The administrator may turn remote access off (specs/managed-policy.md, row 3125).
    remoteAccessAllowed: async () => isManagedFeatureAllowed((await loadAdministratorRequirements()).requirements, "remoteAccess"),
    previewTunnelPolicy,
    ...(options.linksEnabled ? { linksEnabled: options.linksEnabled } : {}),
    ...(options.peer ? { peer: options.peer } : {}),
    ...(options.peerHosts ? { peerHosts: options.peerHosts } : {}),
    remoteMcp,
    // Environment-owned browser tabs: the first tab downloads one pinned headless Chrome (row 3028).
    browserTabs: createHostBrowserTabs({ chrome: { dir: join(dirname(resolveDesktopSettingsFilePath()), "browsers") } }),
  });
  const ready = controller.initialize().catch((error: unknown) => {
    logger.warn("[remote-control] could not start", error);
  });

  const control = controller;
  ipcMain.handle(PlatformChannels.RemoteControlGetState, async () => {
    await ready;
    return control.getState();
  });
  ipcMain.handle(PlatformChannels.RemoteControlConfigure, async (_event, config: unknown) => {
    await ready;
    return control.configure(config);
  });
  ipcMain.handle(PlatformChannels.RemoteControlStartPairing, async (event, scopes: unknown, linkCeiling: unknown) => {
    await ready;
    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string"))) {
      throw new Error("Pairing expects a list of permission names.");
    }
    if (linkCeiling !== undefined && linkCeiling !== "full" && linkCeiling !== "limited" && linkCeiling !== "read") {
      throw new Error("Choose an access level for the link.");
    }
    if (process.platform === "darwin") {
      let navigated = false;
      const trackNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) navigated = true;
      };
      if (event.sender.isDestroyed() || event.senderFrame === null) {
        throw new Error("The pairing window is no longer available.");
      }
      event.sender.on("did-start-navigation", trackNavigation);
      try {
        const approved = await options.verifySettingsPairing();
        if (!approved || navigated || event.sender.isDestroyed() || event.senderFrame === null) {
          throw new Error("Device-owner verification is required to create a pairing code.");
        }
      } finally {
        event.sender.removeListener("did-start-navigation", trackNavigation);
      }
    }
    return control.startPairing(scopes as string[] | undefined, linkCeiling as "full" | "limited" | "read" | undefined);
  });
  ipcMain.handle(PlatformChannels.RemoteControlSetTailscaleHttps, async (_event, enabled: unknown) => {
    await ready;
    return control.setTailscaleHttps(enabled);
  });
  ipcMain.handle(PlatformChannels.RemoteControlCancelPairing, async () => {
    await ready;
    return control.cancelPairing();
  });
  ipcMain.handle(PlatformChannels.RemoteMcpListClients, async () => {
    await ready;
    if (control.getState().running) {
      await remoteMcp.start();
      if (remoteMcp.unavailableReason()) throw new Error("Approved MCP clients cannot be read right now.");
    }
    return remoteMcp.listGrants().map(({ clientId: _clientId, ...view }) => view);
  });
  ipcMain.handle(PlatformChannels.RemoteMcpRevokeClient, async (_event, grantId: unknown) => {
    await ready;
    if (typeof grantId !== "string" || grantId.length > 64) throw new Error("Revoke expects a client id.");
    if (control.getState().running) {
      await remoteMcp.start();
      if (remoteMcp.unavailableReason()) throw new Error("Approved MCP clients cannot be read right now.");
    }
    await remoteMcp.revoke(grantId);
    return remoteMcp.listGrants().map(({ clientId: _clientId, ...view }) => view);
  });
  ipcMain.handle(PlatformChannels.RemoteMcpSetAccess, async (_event, grantId: unknown, access: unknown) => {
    await ready;
    if (typeof grantId !== "string" || grantId.length > 64) throw new Error("Choose a client.");
    const parsed = remoteMcpAccessChoiceSchema.safeParse(access);
    if (!parsed.success) throw new Error("Choose an access mode and projects.");
    if (control.getState().running) {
      await remoteMcp.start();
      if (remoteMcp.unavailableReason()) throw new Error("Approved MCP clients cannot be read right now.");
    }
    await remoteMcp.setAccess(grantId, parsed.data);
    return remoteMcp.listGrants().map(({ clientId: _clientId, ...view }) => view);
  });
  ipcMain.handle(PlatformChannels.RemoteControlRevokeDevice, async (_event, deviceId: unknown) => {
    await ready;
    if (typeof deviceId !== "string") throw new Error("Revoke expects a device id.");
    return control.revokeDevice(deviceId);
  });
  ipcMain.handle(PlatformChannels.RemoteControlSetPhoneAccess, async (_event, deviceId: unknown, access: unknown) => {
    await ready;
    return control.setPhoneAccess(deviceId, access);
  });
  ipcMain.handle(PlatformChannels.RemoteControlSetStartProjects, async (_event, projects: unknown) => {
    await ready;
    return control.setStartProjects(projects);
  });
  ipcMain.handle(PlatformChannels.RemoteControlSetArtifactShare, async (_event, share: unknown) => {
    await ready;
    return control.setArtifactShare(share);
  });
  ipcMain.handle(PlatformChannels.RemoteControlRevokeArtifactShare, async (_event, shareId: unknown) => {
    await ready;
    if (typeof shareId !== "string") throw new Error("Stop sharing expects a share id.");
    return control.revokeArtifactShare(shareId);
  });

  registerRemoteControlRelayIpc({ relay, windowOf, logger });

  const stopObserving = observeCreatedWindows(app, (window) => {
    const windowId = window.id;
    window.once("closed", () => relay.forgetWindow(windowId));
  });

  const timer = setInterval(() => {
    void control.tick().catch((error: unknown) => logger.warn("[remote-control] housekeeping failed", error));
  }, TICK_MS);
  timer.unref();

  return {
    shutdown: async () => {
      stopObserving();
      clearInterval(timer);
      await control.shutdown();
    },
    /** `orvlet remote pair` (row 3063): a pairing session with exactly these scopes, or every permission when none. */
    startPairing: async (scopes: readonly string[] | undefined) => await ready.then(async () => pairingAnswer(await control.startPairing(scopes), scopes)),
    /** Environment tabs for the in-task Browser tool bridge (row 3028). */
    get browserTabs(): BrowserTabsBackend | undefined { return control.browserTabs; },
  };
}
