import { BrowserWindow, ipcMain } from "electron";
import {
  PlatformChannels,
  type UserChromeExtensionPairing,
  type UserChromeStatus,
} from "@orvlet/shared";
import type { UserChromeBackend } from "./userChromeBackend.js";
import type { UserChromeSiteGrants } from "./userChromeSiteGrants.js";
import { ensureUserChromeIdentity } from "./userChromeIdentity.js";
import type { UserChromeExtensionBridge } from "./userChromeExtensionBridge.js";
import {
  findFreeLoopbackPort,
  launchUserChrome,
  userChromeLaunchCommand,
  userChromeProfileDirectory,
} from "./userChromeLauncher.js";

/**
 * Settings → Browser Use → "Use my Chrome" (specs/browser-use.md, "Your Chrome"): Main-side IPC
 * for status, launch, connect and disconnect, and the status broadcast that drives the indicator.
 */

const EXAMPLE_PORT = 9222;

export function registerUserChromeIpc(deps: {
  backend: UserChromeBackend;
  extensionBridge?: UserChromeExtensionBridge;
  grants: UserChromeSiteGrants;
  userDataPath: string;
  resolveExecutable: () => Promise<string | null>;
  isEnabled: () => Promise<boolean>;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}): void {
  const profileDirectory = userChromeProfileDirectory(deps.userDataPath);
  let executable: string | null | undefined;
  let lastError: string | undefined;
  const findExecutable = async () => {
    executable ??= await deps.resolveExecutable().catch(() => null);
    return executable;
  };

  const buildStatus = async (): Promise<UserChromeStatus> => {
    const state = deps.backend.getState();
    const extensionState = deps.extensionBridge?.getState();
    const executablePath = await findExecutable();
    const error = state.error ?? extensionState?.error ?? lastError;
    return {
      state:
        state.state === "disconnected" && extensionState?.state === "pairing"
          ? "connecting"
          : state.state,
      ...(state.transport ? { transport: state.transport } : {}),
      ...(state.port !== undefined ? { port: state.port } : {}),
      ...(state.launchedByOrvlet ? { launchedByOrvlet: true } : {}),
      ...(state.browser ? { browser: state.browser } : {}),
      ...(state.extensionVersion ? { extensionVersion: state.extensionVersion } : {}),
      ...(error && state.state !== "connected" ? { error } : {}),
      siteGrants: await deps.grants.list(),
      identityId: (await ensureUserChromeIdentity(profileDirectory).catch(() => undefined))?.id,
      executableFound: Boolean(executablePath),
      profileDirectory,
      launchCommand: userChromeLaunchCommand(executablePath, EXAMPLE_PORT, profileDirectory),
    };
  };

  const broadcast = () => {
    void buildStatus().then((status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed())
          win.webContents.send(PlatformChannels.UserChromeStatusChanged, status);
      }
    });
  };
  deps.backend.onStateChange(() => broadcast());
  deps.extensionBridge?.onStateChange(() => broadcast());

  const requireEnabled = async () => {
    if (!(await deps.isEnabled())) {
      throw new Error('Turn on "Use my Chrome" in Settings → Browser Use first.');
    }
  };

  ipcMain.handle(PlatformChannels.GetUserChromeStatus, () => buildStatus());

  ipcMain.handle(PlatformChannels.LaunchUserChrome, async () => {
    lastError = undefined;
    try {
      await requireEnabled();
      deps.extensionBridge?.disconnect();
      executable = undefined;
      const executablePath = await findExecutable();
      if (!executablePath) throw new Error("No installed Google Chrome or Chromium was found.");
      const port = await findFreeLoopbackPort();
      await launchUserChrome({ executablePath, profileDirectory, port });
      await deps.backend.connect(port, { launchedByOrvlet: true });
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      deps.logger.warn("[user-chrome] launch failed", { error: lastError });
    }
    const status = await buildStatus();
    broadcast();
    return status;
  });

  ipcMain.handle(PlatformChannels.ConnectUserChrome, async (_event, port: unknown) => {
    lastError = undefined;
    try {
      await requireEnabled();
      deps.extensionBridge?.disconnect();
      await deps.backend.connect(port as number);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    const status = await buildStatus();
    broadcast();
    return status;
  });

  ipcMain.handle(PlatformChannels.PrepareUserChromeExtension, async (): Promise<UserChromeExtensionPairing> => {
    lastError = undefined;
    try {
      await requireEnabled();
      if (!deps.extensionBridge) throw new Error("The packaged Chrome extension is unavailable.");
      const pairing = await deps.extensionBridge.preparePairing();
      broadcast();
      // The one-time pairing code is returned only to the invoking settings view and is never broadcast.
      return pairing;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      broadcast();
      throw error;
    }
  });

  const pageChannel = () => {
    const channel = deps.extensionBridge?.getPageChannel();
    if (!channel) throw new Error("Connect the Orvlet browser extension first.");
    return channel;
  };
  ipcMain.handle(PlatformChannels.ListUserBrowserTabs, () => pageChannel().listTabs());
  ipcMain.handle(PlatformChannels.GetUserBrowserTabText, (_event, tabId: unknown) => {
    if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0) {
      throw new Error("Choose an open tab first.");
    }
    return pageChannel().tabText(tabId);
  });
  deps.extensionBridge?.onPageShare((share) => {
    const target = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (target && !target.isDestroyed()) {
      target.webContents.send(PlatformChannels.UserBrowserPageShared, share);
    }
  });

  deps.grants.onChange(() => broadcast());
  ipcMain.handle(PlatformChannels.GrantUserChromeSite, async (_event, site: unknown) => {
    if (typeof site !== "string") throw new Error("Enter a site such as https://example.com.");
    await requireEnabled();
    await deps.grants.grant(site);
    return buildStatus();
  });
  ipcMain.handle(PlatformChannels.RevokeUserChromeSite, async (_event, site: unknown) => {
    if (typeof site !== "string") throw new Error("Choose a site to revoke.");
    await deps.grants.revoke(site);
    return buildStatus();
  });

  ipcMain.handle(PlatformChannels.DisconnectUserChrome, async () => {
    lastError = undefined;
    deps.extensionBridge?.disconnect();
    deps.backend.disconnect();
    return buildStatus();
  });
}
