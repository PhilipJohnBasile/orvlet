// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Electron glue for videos on the Orvlet Engine port (specs/local-video-endpoint.md, "Engine port"):
// the per-window channels and the engine event. Every renderer message is validated here and only a
// main window's main frame reaches these channels.
import { BrowserWindow, app, ipcMain } from "electron";
import { PlatformChannels, formatZodError } from "@orvlet/shared";
import { apiVideoWindowResponseSchema, orvletEngineApiVideosEventSchema } from "@orvlet/shared/engine-api-videos";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import type { OrvletEngineApiKeys } from "./orvletEngineApiKeys.js";
import { OrvletEngineApiVideos } from "./orvletEngineApiVideos.js";
import { onceWindowDocumentReplaced } from "./windowDocumentReplaced.js";

type Logger = { info(message: string): void; warn(message: string): void };

export function installOrvletEngineApiVideos(options: {
  logger: Logger;
  engine: OrvletEngineSupervisor;
  keys: OrvletEngineApiKeys;
  listMainWindows: () => BrowserWindow[];
}): OrvletEngineApiVideos {
  const readyWindows = new Set<number>();
  /** Window ids, most recently focused first. */
  const focusOrder: number[] = [];
  app.on("browser-window-focus", (_event, window) => {
    const index = focusOrder.indexOf(window.id);
    if (index >= 0) focusOrder.splice(index, 1);
    focusOrder.unshift(window.id);
    window.once("closed", () => {
      const at = focusOrder.indexOf(window.id);
      if (at >= 0) focusOrder.splice(at, 1);
    });
  });
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  const videos = new OrvletEngineApiVideos({
    keys: options.keys,
    windows: {
      // The focused window first, then the most recently focused, then the rest.
      order: () => {
        const ready = options.listMainWindows().filter((window) => !window.isDestroyed() && readyWindows.has(window.id)).map((window) => window.id);
        const focused = BrowserWindow.getFocusedWindow()?.id;
        const rank = (id: number) => (id === focused ? -1 : focusOrder.includes(id) ? focusOrder.indexOf(id) : focusOrder.length);
        return [...ready].sort((left, right) => rank(left) - rank(right));
      },
      send: (windowId, request) => {
        const window = mainWindow(windowId);
        if (!window) return false;
        window.webContents.send(PlatformChannels.ApiVideoRequest, request);
        return true;
      },
    },
    reply: (result) => options.engine.apiVideosResult(result),
    logger: options.logger,
  });

  options.engine.onApiVideos((raw) => {
    const parsed = orvletEngineApiVideosEventSchema.shape.apiVideos.safeParse(raw);
    if (!parsed.success) {
      options.logger.warn(`[orvlet-engine] ignored an apiVideos event: ${formatZodError(parsed.error)}`);
      return;
    }
    void videos.handle(parsed.data);
  });
  options.engine.onRunning(() => videos.reset());
  options.engine.onStateChange((state) => {
    if (state.process !== "running" && state.process !== "starting") videos.reset();
  });

  ipcMain.on(PlatformChannels.ApiVideoHostReady, (event) => {
    const window = windowOf(event.sender);
    if (!window || readyWindows.has(window.id)) return;
    readyWindows.add(window.id);
    const windowId = window.id;
    onceWindowDocumentReplaced(window.webContents, () => {
      readyWindows.delete(windowId);
      videos.forgetWindow(windowId);
    });
    window.once("closed", () => {
      readyWindows.delete(windowId);
      videos.forgetWindow(windowId);
    });
  });
  ipcMain.on(PlatformChannels.ApiVideoResponse, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = apiVideoWindowResponseSchema.safeParse(payload);
    if (!parsed.success) {
      options.logger.warn(`[orvlet-engine] invalid API video answer: ${formatZodError(parsed.error)}`);
      return;
    }
    videos.resolve(window.id, parsed.data);
  });
  return videos;
}
