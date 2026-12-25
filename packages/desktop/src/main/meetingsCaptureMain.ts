import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { app, ipcMain, powerMonitor } from "electron";
import { PlatformChannels, resolveVoicePreferences, type AppSettings } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { createVoiceHelperClient } from "./voice/voiceHelperClient.js";
import { resolveVoiceHelperPath } from "./voice/voiceMain.js";
import { resolveVoiceTestMode } from "./voice/voiceTestMode.js";
import { createMeetingsCaptureController } from "./meetingsCapture.js";

export function registerMeetingsCaptureIpc(media: OrvletEngineMediaService, readSettings: () => Promise<AppSettings | null>, logger: { info(message: string): void; warn(message: string): void }, onStateChange?: () => void) {
  const controller = createMeetingsCaptureController({
    onStateChange,
    async createHelper() {
      const path = await resolveVoiceHelperPath();
      if (!path) throw new Error("Meeting recording is unavailable in this build.");
      const test = await resolveVoiceTestMode({ isPackaged: app.isPackaged, env: process.env, fileReadable: (file) => access(file, constants.R_OK).then(() => true, () => false) });
      const preferences = resolveVoicePreferences((await readSettings()) ?? {});
      return { helper: createVoiceHelperClient({ executablePath: path, args: test.testAudioFile ? ["--allow-test-audio"] : [], logger, onEvent: () => {} }), ...(test.testAudioFile ? { testAudioFile: test.testAudioFile } : {}), ...(preferences.selectedMicrophone ? { inputDevice: preferences.selectedMicrophone } : {}) };
    },
    async transcribe(audio, signal) {
      const preferences = resolveVoicePreferences((await readSettings()) ?? {});
      const result = await media.transcribe({ audio, fileName: "meeting.wav", ...(preferences.language === "system" ? {} : { language: preferences.language }), ...(preferences.engine === "localWhisper" && preferences.whisperModelPath ? { whisperModelPath: preferences.whisperModelPath } : {}), signal });
      return result.text;
    },
  });
  ipcMain.handle(PlatformChannels.IsMeetingCaptureActive, () => controller.isActive());
  const watched = new Set<number>();
  ipcMain.handle(PlatformChannels.StartMeetingCapture, async (event, payload: unknown) => {
    const owner = event.sender;
    if (!watched.has(owner.id)) {
      watched.add(owner.id);
      owner.once("destroyed", () => { watched.delete(owner.id); void controller.ownerGone(owner.id); });
      owner.on("render-process-gone", () => { void controller.ownerGone(owner.id); });
      owner.on("did-start-navigation", (details) => { if (details.isMainFrame && !details.isSameDocument) void controller.ownerGone(owner.id); });
    }
    const result = await controller.start(owner.id, payload);
    if (owner.isDestroyed()) { await controller.ownerGone(owner.id); throw new Error("The meeting window closed."); }
    return result;
  });
  ipcMain.handle(PlatformChannels.ReadMeetingCapture, (event, payload: unknown) => controller.read(event.sender.id, payload));
  powerMonitor.on("suspend", () => { void controller.interrupt("The Mac went to sleep. Recording stopped; check the final transcript for gaps."); });
  app.once("before-quit", () => { void controller.ownerGone(); });
  return controller;
}
