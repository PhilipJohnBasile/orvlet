// Electron glue for "Use Orvlet from other apps" (specs/mcp-server-mode.md): Settings calls, the
// per-window relay channels and the "start a task?" sheet. Every channel is behind the IPC sender
// gate (only the Orvlet interface's main frame reaches it), and every renderer message is
// validated here. The token never leaves Main except in the bridge file.
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { PlatformChannels, formatZodError } from "@orvlet/shared";
import { mcpBridgeError, mcpBridgeParamsSchemas, mcpBridgeAutomationListParamsSchema, mcpBridgeAutomationManageParamsSchema, mcpBridgeTaskInterruptParamsSchema, mcpBridgeTaskUpdateParamsSchema, mcpBridgeWindowResponseSchema, type McpBridgeState } from "@orvlet/shared/mcp-bridge";
import type { HtmlPreviewRenderPayload, VisualReplyAppearance } from "@orvlet/shared/visual-replies";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { McpBridgeController, type McpBridgeStartConfirmation } from "./mcpBridgeController.js";
import { createLocalDeviceBackend } from "../mobileDevices/localDeviceBackend.js";
import { resolveMcpBridgePaths } from "./mcpBridgeFiles.js";
import { admitsRemoteBridgeMethod } from "./remoteBridgeAdmission.js";
import type { RemoteMcpBridge } from "../remoteMcp/remoteMcpTools.js";
import { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { buildMcpBridgeSnippet } from "./mcpBridgeSnippet.js";
import { describeMcpBridgeControlSheet, describeMcpBridgeSendSheet, describeMcpBridgeStartSheet } from "./mcpBridgeStartSheet.js";
import { describeMcpBridgeAttachmentsSheet } from "./mcpBridgeOrchestrator.js";
import { focusTaskNotificationWindow, openTaskFromNotification } from "../desktopNotifications.js";
import { onceWindowDocumentReplaced } from "../windowDocumentReplaced.js";
import { createCustomThemeStore } from "@orvlet/services/theme/customThemeStore";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface McpBridgeInstallation {
  shutdown(): Promise<void>;
  /** Main → window relay, shared with Shortcuts actions (specs/shortcuts-and-spotlight.md). */
  relay: McpBridgeRelay;
  /** Shows the "start a task?" sheet on a window; resolves true only for Start Task. */
  confirmStart(windowId: number, request: McpBridgeStartConfirmation, signal: AbortSignal): Promise<boolean>;
  /**
   * The remote MCP endpoint's in-process call (row 3060): answers only while "Use Orvlet from other
   * apps" is on, with the same validation and window relay as a socket request.
   */
  handleRemote: RemoteMcpBridge;
}

export function installMcpBridge(options: {
  logger: Logger;
  /** The main application windows, front to back. */
  listMainWindows: () => BrowserWindow[];
  /** Row 3063: opens a pairing session for `orvlet remote pair`. */
  remotePairing?: (scopes: readonly string[] | undefined) => Promise<{ code: string; expiresAt: number; scopes: string[]; includesAccessManagement: boolean }>;
  /** WS-1C: offscreen HTML preview service in Main's artifact sandbox. */
  previewHtml?: (input: { html: string; width: number; appearance: VisualReplyAppearance }) => Promise<HtmlPreviewRenderPayload>;
}): McpBridgeInstallation {
  const { logger } = options;
  const readyWindows = new Set<number>();
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  const relay = new McpBridgeRelay({
    windowOrder: () =>
      options
        .listMainWindows()
        .filter((window) => !window.isDestroyed() && readyWindows.has(window.id))
        .map((window) => window.id),
    send: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.McpBridgeRequest, request);
      return true;
    },
  });

  const broadcast = (state: McpBridgeState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.McpBridgeStateChanged, state);
      }
    }
  };

  /** A sheet on that window; resolves true only for the first button. The second is the default. */
  const confirmOnWindow = async (
    windowId: number,
    sheet: { message: string; detail: string },
    buttons: [string, string],
    signal: AbortSignal,
  ): Promise<boolean> => {
    const window = mainWindow(windowId);
    if (!window) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    try {
      const answer = await dialog.showMessageBox(window, {
        type: "question",
        buttons,
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: sheet.message,
        detail: sheet.detail,
        signal,
      });
      return !signal.aborted && answer.response === 0;
    } catch (error) {
      logger.warn("[mcp-bridge] confirmation failed", error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const paths = resolveMcpBridgePaths(app.getPath("userData"), tmpdir());
  const deviceBackend = createLocalDeviceBackend();
  const controller = new McpBridgeController({
    storePath: join(dirname(resolveDesktopSettingsFilePath()), "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: app.getVersion() }),
    logger,
    onStateChanged: broadcast,
    resolveSnippet: async () => {
      const { resolveDefaultOrvletAgentCommand } = await import("@orvlet/services/storage-startup");
      const home = app.getPath("home");
      const resolved = resolveDefaultOrvletAgentCommand({
        workspacePath: home,
        workspaceKey: home,
        // Main carries no ORVLET_RUNTIME_ENV; a packaged app never runs a checkout found from its cwd.
        workingDirectoryDiscovery: !app.isPackaged,
      });
      if (!resolved) return { error: "The Orvlet command could not be found in this installation." };
      return { snippet: buildMcpBridgeSnippet(resolved, paths.bridgeFile) };
    },
    ...(options.remotePairing ? { remotePairing: options.remotePairing } : {}),
    ...(options.previewHtml ? { previewHtml: options.previewHtml } : {}),
    confirmStart: (windowId, request, signal) => confirmStart(windowId, request, signal),
    openTask: (windowId, taskId) => {
      const window = mainWindow(windowId);
      if (window) openTaskFromNotification(window, taskId);
    },
    focusWindow: (windowId) => {
      const window = mainWindow(windowId);
      if (window && !window.isDestroyed()) focusTaskNotificationWindow(window);
    },
    confirmSend: (windowId, request, signal) =>
      confirmOnWindow(windowId, describeMcpBridgeSendSheet(request), ["Send", "Don't Send"], signal),
    confirmAttachments: (windowId, request, signal) =>
      confirmOnWindow(windowId, describeMcpBridgeAttachmentsSheet(request), ["Send Attachments", "Don't Send"], signal),
    confirmProject: (windowId, request, signal) =>
      confirmOnWindow(windowId, { message: request.action, detail: request.detail }, ["Allow", "Don't Allow"], signal),
    confirmIssue: (windowId, request, signal) =>
      confirmOnWindow(windowId, { message: request.action, detail: request.detail }, ["Allow", "Don't Allow"], signal),
    confirmPrCi: (windowId, request, signal) =>
      confirmOnWindow(windowId, { message: request.title, detail: request.detail }, [request.confirmLabel, request.cancelLabel], signal),
    deviceBackend,
    confirmDevice: (windowId, request, signal) =>
      confirmOnWindow(windowId, { message: request.title, detail: request.detail }, [request.confirmLabel, request.cancelLabel], signal),
    themeStore: createCustomThemeStore({ themesDir: join(app.getPath("userData"), "themes") }),
    confirmTheme: (windowId, request, signal) =>
      confirmOnWindow(windowId, { message: request.title, detail: request.detail }, [request.confirmLabel, request.cancelLabel], signal),
    confirmTaskControl: (windowId, request, signal) =>
      confirmOnWindow(
        windowId,
        describeMcpBridgeControlSheet(request),
        request.action === "move" ? ["Move Task", "Don't Move"] : request.action === "interrupt"
          ? ["Stop Task", "Don't Stop"]
          : request.action === "update"
            ? ["Update", "Don't Update"]
            : request.action === "queue"
              ? request.queue && "action" in request.queue
                ? request.queue.action === "edit"
                  ? ["Edit Queued", "Don't Edit"]
                  : request.queue.action === "reorder"
                    ? ["Reorder Queue", "Don't Reorder"]
                    : ["Steer Now", "Don't Steer"]
                : request.queue?.mode === "discard"
                  ? ["Discard Queued", "Don't Discard"]
                  : ["Drain Queue", "Don't Drain"]
              : ["Change", "Don't Change"],
        signal,
      ),
  });

  /** The "start a task?" sheet, shared with Shortcuts actions (specs/shortcuts-and-spotlight.md). */
  function confirmStart(windowId: number, request: McpBridgeStartConfirmation, signal: AbortSignal): Promise<boolean> {
    return confirmOnWindow(windowId, describeMcpBridgeStartSheet(request), ["Start Task", "Don't Start"], signal);
  }
  const ready = controller.initialize().catch((error: unknown) => {
    logger.warn("[mcp-bridge] could not start", error instanceof Error ? error.message : String(error));
  });

  ipcMain.handle(PlatformChannels.McpBridgeGetState, async () => {
    await ready;
    return controller.getState();
  });
  ipcMain.handle(PlatformChannels.McpBridgeConfigure, async (_event, config: unknown) => {
    await ready;
    return controller.configure(config);
  });
  ipcMain.on(PlatformChannels.McpBridgeHostReady, (event) => {
    const window = windowOf(event.sender);
    if (!window || readyWindows.has(window.id)) return;
    readyWindows.add(window.id);
    const windowId = window.id;
    // A reload unmounts the host; the next mount reports ready again. A subframe or <webview> load
    // (an artifact, an MCP App) keeps the host mounted, so only a new main document counts.
    onceWindowDocumentReplaced(window.webContents, () => {
      readyWindows.delete(windowId);
      relay.forgetWindow(windowId);
    });
    window.once("closed", () => {
      readyWindows.delete(windowId);
      relay.forgetWindow(windowId);
    });
  });
  ipcMain.on(PlatformChannels.McpBridgeResponse, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = mcpBridgeWindowResponseSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[mcp-bridge] invalid window answer:", formatZodError(parsed.error));
      return;
    }
    relay.resolve(window.id, parsed.data);
  });

  return {
    relay,
    confirmStart,
    handleRemote: async (method, params, client, signal, options) => {
      await ready;
      if (signal.aborted || !admitsRemoteBridgeMethod(method, options?.liveMode?.() ?? null, options?.preApproved)) {
        throw new McpBridgeRequestError(mcpBridgeError("refused", "This client does not have permission for this operation."));
      }
      if (!controller.isEnabled()) {
        throw new McpBridgeRequestError(mcpBridgeError("unavailable", "“Use Orvlet from other apps” is off (Settings → MCP). Nothing was done."));
      }
      if (method === "tasks.interrupt" || method === "tasks.update" || method === "automations.list" || method === "automations.manage") {
        const schema = {
          "tasks.interrupt": mcpBridgeTaskInterruptParamsSchema,
          "tasks.update": mcpBridgeTaskUpdateParamsSchema,
          "automations.list": mcpBridgeAutomationListParamsSchema,
          "automations.manage": mcpBridgeAutomationManageParamsSchema,
        }[method];
        const checked = schema.safeParse(params);
        if (!checked.success) throw new McpBridgeRequestError(mcpBridgeError("invalid_request", "The request is not valid."));
        return controller.operate(method, checked.data, signal);
      }
      const parsed = mcpBridgeParamsSchemas[method].safeParse(params);
      if (!parsed.success) throw new McpBridgeRequestError(mcpBridgeError("invalid_request", "The request is not valid."));
      if (options?.preApproved && (method === "tasks.start" || method === "tasks.send")) {
        return controller.handlePreApproved(method, parsed.data, client, signal);
      }
      return controller.handle(method, parsed.data, client, signal);
    },
    shutdown: async () => {
      await ready;
      await controller.shutdown();
      await deviceBackend.dispose();
    },
  };
}
