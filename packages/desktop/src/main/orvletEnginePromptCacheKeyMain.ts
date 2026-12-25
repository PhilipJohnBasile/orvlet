// Main wiring of encrypted cold prompt-cache snapshots (specs/orvlet-engine-cache-and-reasoning.md,
// "Encrypted cold snapshots"): the key file beside the settings, sealed with Electron safeStorage,
// handed to every engine start; Settings reads a status (never the key) and can replace the key.
import { dirname, join } from "node:path";
import { app, ipcMain, safeStorage } from "electron";
import { ORVLET_PROMPT_CACHE_KEY_FILE_NAME, PlatformChannels } from "@orvlet/shared";
import { createDesktopCredentialEncryption, isOsBackedEncryptionAvailable } from "./desktopCredentialEncryption.js";
import { createOrvletEnginePromptCacheKey, type PromptCacheKeyEngine } from "./orvletEnginePromptCacheKey.js";

type Logger = { info(message: string): void; warn(message: string): void };

export function createDesktopPromptCacheKey(options: {
  settingsFile: string;
  engine: PromptCacheKeyEngine;
  logger: Logger;
}) {
  const key = createOrvletEnginePromptCacheKey({
    filePath: join(dirname(options.settingsFile), ORVLET_PROMPT_CACHE_KEY_FILE_NAME),
    encryption: createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage }),
    osEncryptionAvailable: () => isOsBackedEncryptionAvailable(safeStorage),
    engine: options.engine,
    logger: options.logger,
  });
  ipcMain.handle(PlatformChannels.GetOrvletPromptCacheEncryption, () => key.status());
  ipcMain.handle(PlatformChannels.RotateOrvletPromptCacheKey, () => key.rotate());
  return key;
}
