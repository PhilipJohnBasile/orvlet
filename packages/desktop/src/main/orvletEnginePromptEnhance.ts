import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { createEnginePromptEnhanceHandler } from "./orvletEnginePromptEnhanceHandler.js";

export function registerOrvletEnginePromptEnhanceIpcHandlers(media: OrvletEngineMediaService): void {
  const handle = createEnginePromptEnhanceHandler(media);
  ipcMain.handle(PlatformChannels.EnginePromptEnhance, async (event, payload: unknown) => {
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
