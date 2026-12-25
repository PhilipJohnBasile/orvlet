// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Electron glue for the LAN member relay (specs/lan-member-relay.md): the owning window's IPC calls,
// the relay of member requests to that window and its answers, window close and quit. Every channel
// is behind the IPC sender gate, and every renderer message is validated by the controller.
import { networkInterfaces } from "node:os";
import { app, BrowserWindow, ipcMain } from "electron";
import { observeCreatedWindows } from "../observeCreatedWindows.js";
import { lanRelayFeatureSchema, PlatformChannels } from "@orvlet/shared";
import { listRemoteControlInterfaces } from "../remoteControl/remoteControlNetwork.js";
import { LanRelayController } from "./lanRelayController.js";
import { lanRelayAssets } from "./lanRelayWebAssets.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function installLanRelay(options: { logger: Logger; listMainWindows: () => BrowserWindow[] }): { shutdown(): Promise<void> } {
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };
  const requireWindow = (sender: Electron.WebContents): BrowserWindow => {
    const window = windowOf(sender);
    if (!window) throw new Error("This is available only in a main window.");
    return window;
  };
  let controller: LanRelayController | null = null;
  const broadcast = () => {
    if (!controller) return;
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.LanRelayStateChanged, controller.getState(window.id));
      }
    }
  };
  controller = new LanRelayController({
    listInterfaces: () => listRemoteControlInterfaces(networkInterfaces()),
    now: Date.now,
    logger: options.logger,
    onStateChanged: broadcast,
    assets: lanRelayAssets,
    sendRequest: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.LanRelayRequest, request);
      return true;
    },
  });
  const control = controller;

  ipcMain.handle(PlatformChannels.LanRelayGetState, (event) => control.getState(windowOf(event.sender)?.id ?? null));
  ipcMain.handle(PlatformChannels.LanRelayStart, (event, request: unknown) => control.start(requireWindow(event.sender).id, request));
  ipcMain.handle(PlatformChannels.LanRelayStop, (event, feature: unknown) => {
    const parsed = lanRelayFeatureSchema.safeParse(feature);
    if (!parsed.success) throw new Error("Expected a feature.");
    return control.stop(requireWindow(event.sender).id, parsed.data);
  });
  ipcMain.handle(PlatformChannels.LanRelayIssueCode, (event, request: unknown) => control.issueCode(requireWindow(event.sender).id, request));
  ipcMain.handle(PlatformChannels.LanRelayRevoke, (event, request: unknown) => control.revoke(requireWindow(event.sender).id, request));
  ipcMain.on(PlatformChannels.LanRelayNotify, (event, request: unknown) => {
    const window = windowOf(event.sender);
    if (window) control.notify(window.id, request);
  });
  ipcMain.on(PlatformChannels.LanRelayResult, (event, result: unknown) => {
    const window = windowOf(event.sender);
    if (window) control.resolve(window.id, result);
  });

  const stopObserving = observeCreatedWindows(app, (window) => {
    const windowId = window.id;
    window.once("closed", () => void control.forgetWindow(windowId));
    window.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) void control.forgetWindow(windowId);
    });
  });
  return { shutdown: () => {
    stopObserving();
    return control.shutdown();
  } };
}
