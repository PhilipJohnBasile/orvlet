import {
  formatZodError,
  InternalChannels,
  normalizeUnknownError,
  PlatformChannels,
  remoteTargetSchema,
  type RemoteTarget,
} from "@orvlet/shared";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { openPathInDefaultApp } from "./desktopMainIpcHelpers.js";
import { createOpenExternalHandler } from "./openExternalHandler.js";
import { isAllowedExternalOpenUrl } from "./desktopRendererSecurityPolicy.js";
import { dispatchTaskNotification } from "./desktopNotifications.js";
import {
  clearDeepLinkRoutesForWindow,
  deliverPendingDeepLink,
  markDeepLinkRendererNotReady,
} from "./desktopDeepLink.js";

export function registerRemoteIpcHandlers(options: {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  createRemoteWorkspaceSession: (
    win: BrowserWindow,
    target: RemoteTarget,
    requestId?: string,
    context?: { workspacePath: string; workspaceIdentity?: string },
  ) => Promise<string>;
  disposeRemoteWorkspaceSession: (
    sessionId: string,
    reason: string,
    signalGracePeriodMs?: number,
  ) => void;
  cancelPendingRemoteWorkspaceSessionsForWindow: (
    wcId: number,
    reason: string,
    requestId?: string,
  ) => void;
  bindRemoteWorkspaceSessionContext: (
    sessionId: string,
    context: { workspacePath: string; workspaceIdentity?: string },
    expectedWebContentsId?: number,
  ) => Promise<void>;
  confirmRendererAttachmentReady: (
    webContentsId: number,
    payload: { sessionId: string; attachmentId: string },
  ) => void;
  isDockerDaemonAvailable: () => Promise<boolean>;
  listAvailableWSLDistros: () => Promise<unknown[]>;
  listAvailableDockerContainers: () => Promise<unknown[]>;
  listSSHConfigAliases: () => Promise<unknown[]>;
  resolveSshHostCommand: (request: { command: unknown; username?: unknown }) => Promise<unknown>;
}) {

  ipcMain.on(InternalChannels.ScopedServicePortReady, (event, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== "object") return;
    const payload = rawPayload as { sessionId?: unknown; attachmentId?: unknown };
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    const attachmentId =
      typeof payload.attachmentId === "string" ? payload.attachmentId.trim() : "";
    if (!sessionId || !attachmentId) return;
    options.confirmRendererAttachmentReady(event.sender.id, { sessionId, attachmentId });
  });
  ipcMain.handle(
    PlatformChannels.OpenExternal,
    createOpenExternalHandler({
      isTrustedWindowSender: (event) => {
        if (!event || typeof event !== "object" || !("sender" in event)) return false;
        return BrowserWindow.fromWebContents((event as IpcMainInvokeEvent).sender) !== null;
      },
      isAllowedUrl: isAllowedExternalOpenUrl,
      openExternal: (url) => shell.openExternal(url),
      warn: (message) => options.logger.warn(message),
    }),
  );

  ipcMain.handle(PlatformChannels.OpenExternalFile, async (_event, rawPath: string) =>
    openPathInDefaultApp(rawPath, options.logger),
  );

  ipcMain.on(PlatformChannels.RendererReady, (event) => {
    deliverPendingDeepLink(event.sender);
  });

  ipcMain.on(PlatformChannels.ShowTaskNotification, (event, payload: unknown) => {
    dispatchTaskNotification({ event, payload, logger: options.logger });
  });
  ipcMain.handle(PlatformChannels.ShowTaskNotification, (event, payload: unknown) =>
    dispatchTaskNotification({ event, payload, logger: options.logger }),
  );

  app.on("browser-window-created", (_, win) => {
    const windowWebContentsId = win.webContents.id;
    // A reload replaces the renderer that subscribed to open-workspace requests; hold requests until the new
    // page reports RendererReady again.
    win.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        markDeepLinkRendererNotReady(windowWebContentsId);
      }
    });
    win.on("closed", () => {
      // BrowserWindow of closed in the stage webContents It may have been Electron to release.
      // Read directly here win.webContents.id, It will turn the normal window process into the main process not captured abnormal.
      // Advance cache id Then make a cleanup and avoid access to the objects that have been destroyed.
      clearDeepLinkRoutesForWindow(windowWebContentsId);
    });
  });

  ipcMain.handle(PlatformChannels.ConnectRemote, async (event, rawPayload: unknown) => {
    const wrappedPayload: {
      target: unknown;
      requestId?: unknown;
      workspacePath?: unknown;
      workspaceIdentity?: unknown;
      connectTrigger?: unknown;
    } =
      rawPayload && typeof rawPayload === "object" && "target" in rawPayload
        ? (rawPayload as {
            target: unknown;
            requestId?: unknown;
            workspacePath?: unknown;
            workspaceIdentity?: unknown;
            connectTrigger?: unknown;
          })
        : { target: rawPayload, requestId: undefined };
    const result = remoteTargetSchema.safeParse(wrappedPayload.target);
    if (!result.success) {
      const error = `Invalid connect-remote payload: ${formatZodError(result.error)}`;
      options.logger.warn("[connect-remote]", error);
      return { success: false, error };
    }
    const requestId =
      typeof wrappedPayload.requestId === "string" && wrappedPayload.requestId.trim().length > 0
        ? wrappedPayload.requestId.trim()
        : undefined;
    const workspacePath =
      typeof wrappedPayload.workspacePath === "string" &&
      wrappedPayload.workspacePath.trim().length > 0
        ? wrappedPayload.workspacePath
        : undefined;
    const workspaceIdentity =
      typeof wrappedPayload.workspaceIdentity === "string" &&
      wrappedPayload.workspaceIdentity.trim().length > 0
        ? wrappedPayload.workspaceIdentity
        : undefined;

    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) {
        throw new Error("Not found the current window, cannot create a distance session");
      }

      const sessionId = await options.createRemoteWorkspaceSession(
        win,
        result.data,
        requestId,
        workspacePath ? { workspacePath, workspaceIdentity } : undefined,
      );
      return { success: true, sessionId };
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      // Directly before here Error Subjects are delivered logger, When it falls will be JSON.stringify pressed `{}`.
      // Changes to manifest message/code/stack, Ensure that the real up-to-date text can be seen in the main process log when the remote connection fails.
      options.logger.error("[connect-remote] caught error:", {
        message: normalizedError.message,
        code: normalizedError.code,
        stack: error instanceof Error ? error.stack : undefined,
      });
      return { success: false, error: normalizedError.message };
    }
  });

  ipcMain.handle(PlatformChannels.ForgetSshHostKey, async (_event, rawPayload: unknown) => {
    const payload = rawPayload && typeof rawPayload === "object" ? (rawPayload as { host?: unknown; port?: unknown }) : {};
    const host = typeof payload.host === "string" ? payload.host.trim() : "";
    const port = typeof payload.port === "number" && Number.isInteger(payload.port) ? payload.port : 0;
    if (!host || port <= 0 || port > 65535) throw new Error("Forgetting a host key needs a host and a port");
    // Only Orvlet's own store is changed; ~/.ssh/known_hosts is never written.
    const [{ SshKnownHosts }, { getOrvletDataRootDir }, { join }] = await Promise.all([
      import("@orvlet/shared/node"),
      import("@orvlet/services/node"),
      import("node:path"),
    ]);
    const removed = await new SshKnownHosts({ orvletStorePath: join(getOrvletDataRootDir(), "ssh", "known_hosts") }).forget(host, port);
    options.logger.info("[ssh-host-key] forgot stored host key", { host, port, removed });
    return { removed };
  });

  ipcMain.handle(
    PlatformChannels.CancelPendingRemoteConnection,
    async (event, rawPayload: unknown) => {
      const payload =
        rawPayload && typeof rawPayload === "object" ? (rawPayload as { requestId?: unknown }) : {};
      const requestId =
        typeof payload.requestId === "string" && payload.requestId.trim().length > 0
          ? payload.requestId.trim()
          : undefined;
      // No connection before establishment sessionId, renderer No precise notification before main Cancel the current connection.
      // Priority now requestId Exactly delete the current connectivity that is launched in the window, and avoid erroneous damage to the other joint connections in the window.
      // if requestId The defect returns to the window to cancel, compatible with the old call end.
      options.cancelPendingRemoteWorkspaceSessionsForWindow(
        event.sender.id,
        `cancel-pending-remote-connection:${event.sender.id}`,
        requestId,
      );
    },
  );

  ipcMain.handle(
    PlatformChannels.BindRemoteWorkspaceSessionContext,
    async (event, rawPayload: unknown) => {
      if (!rawPayload || typeof rawPayload !== "object") {
        throw new Error("Invalid remote workspace context payload");
      }
      const payload = rawPayload as {
        remoteSessionId?: unknown;
        workspacePath?: unknown;
        workspaceIdentity?: unknown;
      };
      const remoteSessionId =
        typeof payload.remoteSessionId === "string" ? payload.remoteSessionId.trim() : "";
      const workspacePath = typeof payload.workspacePath === "string" ? payload.workspacePath : "";
      const workspaceIdentity =
        typeof payload.workspaceIdentity === "string" ? payload.workspaceIdentity.trim() : "";
      if (!remoteSessionId || !workspacePath.trim()) {
        throw new Error("Remote workspace context requires a session ID and workspace path");
      }
      await options.bindRemoteWorkspaceSessionContext(
        remoteSessionId,
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        },
        event.sender.id,
      );
    },
  );

  ipcMain.handle(PlatformChannels.DisposeRemoteSession, async (_event, sessionId: string) => {
    options.disposeRemoteWorkspaceSession(sessionId, `dispose-remote-session:${sessionId}`, 150);
  });

  ipcMain.handle(PlatformChannels.IsDockerAvailable, async () => {
    try {
      return await options.isDockerDaemonAvailable();
    } catch (error) {
      options.logger.warn("[is-docker-available] detect failed:", error);
      return false;
    }
  });

  ipcMain.handle(PlatformChannels.ListWSLDistros, async () => {
    try {
      return await options.listAvailableWSLDistros();
    } catch (error) {
      options.logger.warn("[list-wsl-distros] detect failed:", error);
      return [];
    }
  });

  ipcMain.handle(PlatformChannels.ListDockerContainers, async () => {
    try {
      return await options.listAvailableDockerContainers();
    } catch (error) {
      options.logger.warn("[list-docker-containers] detect failed:", error);
      return [];
    }
  });

  ipcMain.handle(PlatformChannels.ResolveSshHostCommand, async (_event, rawPayload: unknown) => {
    const payload = rawPayload && typeof rawPayload === "object" ? (rawPayload as { command?: unknown; username?: unknown }) : {};
    try {
      // The command text is the user's own and may hold secrets: only its length is logged.
      options.logger.info("[resolve-ssh-host-command] running", { length: typeof payload.command === "string" ? payload.command.length : 0 });
      return await options.resolveSshHostCommand({ command: payload.command, username: payload.username });
    } catch (error) {
      options.logger.warn("[resolve-ssh-host-command] failed:", { message: normalizeUnknownError(error).message });
      return { ok: false, error: "The host command could not be run." };
    }
  });

  ipcMain.handle(PlatformChannels.ListSSHConfigAliases, async () => {
    try {
      return await options.listSSHConfigAliases();
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      // Error The objects are directly scattered to be sequenced `{}`, SSH config Unable to identify specific points when analysis fails pattern.
      // Open the error field, keep UI Returns the compatibility behavior of the empty list while allowing the log to see the root.
      options.logger.warn("[list-ssh-config-aliases] detect failed:", {
        message: normalizedError.message,
        code: normalizedError.code,
        name: error instanceof Error ? error.name : undefined,
        stack: error instanceof Error ? error.stack : undefined,
      });
      return [];
    }
  });
}
