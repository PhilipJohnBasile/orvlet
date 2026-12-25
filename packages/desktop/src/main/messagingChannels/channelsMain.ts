// Electron glue for messaging channels (specs/messaging-channels.md): Settings calls, the
// per-window relay channels and the OS-backed token encryption. Every channel is behind the IPC
// sender gate (only the Orvlet interface's main frame reaches it), and every renderer message is
// validated here. Tokens never go to a renderer.
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { formatZodError, PlatformChannels, type AutomationSlackChannelMessageEvent } from "@orvlet/shared";
import {
  messagingChannelsTaskReportSchema,
  messagingChannelsWindowResponseSchema,
  type MessagingChannelsState,
} from "@orvlet/shared/messaging-channels";
import { createDesktopCredentialEncryption } from "../desktopCredentialEncryption.js";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { createChannelConnector, resolveTestApiBaseUrl, TEST_API_BASE_URL_ENV } from "./channelFactory.js";
import { ChannelHandoffRegistry } from "./channelHandoff.row1524.js";
import { MessagingChannelsController } from "./channelsController.js";
import { ChannelsRelay } from "./channelsRelay.js";
import { ChannelsStore } from "./channelsStore.js";
import { onceWindowDocumentReplaced } from "../windowDocumentReplaced.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function installMessagingChannels(options: {
  logger: Logger;
  /** The main application windows, front to back. */
  listMainWindows: () => BrowserWindow[];
  /** Slack channel posts for automation triggers (specs/automation-mail-slack-triggers-v153-row-1406.md). */
  onSlackChannelPost?: (post: AutomationSlackChannelMessageEvent) => void;
}): { shutdown(): Promise<void> } {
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

  const relay = new ChannelsRelay({
    windowOrder: () =>
      options
        .listMainWindows()
        .filter((window) => !window.isDestroyed() && readyWindows.has(window.id))
        .map((window) => window.id),
    send: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.MessagingChannelsRequest, request);
      return true;
    },
    sendState: (windowId, state) => mainWindow(windowId)?.webContents.send(PlatformChannels.MessagingChannelsWindowState, state),
  });

  const broadcast = (state: MessagingChannelsState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.MessagingChannelsStateChanged, state);
      }
    }
  };

  const testBase = resolveTestApiBaseUrl(process.env[TEST_API_BASE_URL_ENV], logger);
  const encryption = createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage });
  const controller = new MessagingChannelsController({
    store: new ChannelsStore(join(dirname(resolveDesktopSettingsFilePath()), "messaging-channels.json"), encryption),
    handoff: new ChannelHandoffRegistry(join(dirname(resolveDesktopSettingsFilePath()), "messaging-channels-handoff.json")),
    relay,
    createConnector: (platform, tokens, state) => createChannelConnector(platform, tokens, testBase, state),
    // The WeChat QR login host: the fixed iLink host, or the loopback test server under the override.
    wechatLogin: testBase ? { apiBaseUrl: `${testBase}/wechat`, allowLoopback: true } : { allowLoopback: false },
    logger,
    onStateChanged: broadcast,
    ...(options.onSlackChannelPost ? { onChannelPost: options.onSlackChannelPost } : {}),
  });
  const ready = controller.initialize().catch((error: unknown) => {
    logger.warn("[messaging-channels] could not start", error instanceof Error ? error.name : "error");
  });

  ipcMain.handle(PlatformChannels.MessagingChannelsGetState, async () => {
    await ready;
    return controller.getState();
  });
  ipcMain.handle(PlatformChannels.MessagingChannelsCommand, async (_event, command: unknown) => {
    await ready;
    return controller.command(command);
  });
  ipcMain.on(PlatformChannels.MessagingChannelsHostReady, (event) => {
    const window = windowOf(event.sender);
    if (!window || readyWindows.has(window.id)) return;
    readyWindows.add(window.id);
    const windowId = window.id;
    relay.sendStateTo(windowId);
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
  ipcMain.on(PlatformChannels.MessagingChannelsResponse, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = messagingChannelsWindowResponseSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[messaging-channels] invalid window answer:", formatZodError(parsed.error));
      return;
    }
    relay.resolve(window.id, parsed.data);
  });
  ipcMain.on(PlatformChannels.MessagingChannelsTaskReport, (event, payload: unknown) => {
    if (!windowOf(event.sender)) return;
    const parsed = messagingChannelsTaskReportSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[messaging-channels] invalid task report:", formatZodError(parsed.error));
      return;
    }
    controller.handleReport(parsed.data);
  });

  return {
    shutdown: async () => {
      await ready;
      await controller.shutdown();
    },
  };
}
