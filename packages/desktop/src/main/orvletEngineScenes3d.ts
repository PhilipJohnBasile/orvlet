import { ipcMain, shell } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { createEngineScenes3dHandler } from "./orvletEngineScene3dFiles.js";

/** The 3D panel's IPC (specs/orvlet-engine-row567-3d-generation.md, "3D panel"); see orvletEngineScene3dFiles.ts. */
export function registerOrvletEngineScenes3dIpcHandlers(media: OrvletEngineMediaService, scenesDirectory: () => string): void {
  const handle = createEngineScenes3dHandler(media, scenesDirectory, (path) => shell.showItemInFolder(path));
  ipcMain.handle(PlatformChannels.EngineScenes3d, async (event, payload: unknown) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    event.sender.once("destroyed", abort);
    try {
      return await handle(event.sender.id, payload, controller.signal);
    } finally {
      event.sender.removeListener("destroyed", abort);
    }
  });
}
