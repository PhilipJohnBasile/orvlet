// Demonstration recorder in Electron Main (specs/demonstration-skill-recorder.md).
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import {
  demonstrationFileName,
  demonstrationScreenshotFiles,
  parseDemonstrationStartOptions,
  renderDemonstrationMarkdown,
  type DemonstrationDocument,
  type DemonstrationRecording,
  type DemonstrationStatus,
} from "@orvlet/shared/demonstration";
import type { ChronicleWindowPolicy } from "@orvlet/shared/chronicle";
import type { ComputerUseController } from "../computerUse/computerUseController.js";
import { createDemonstrationRecorder, type DemonstrationRecorder } from "./demonstrationRecorder.js";

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

export function toDemonstrationDocument(recording: DemonstrationRecording): DemonstrationDocument {
  return {
    fileName: demonstrationFileName(recording.startedAt),
    markdown: renderDemonstrationMarkdown(recording),
    steps: recording.steps.length,
    actions: recording.actions.length,
    notes: recording.notes.length,
    ...(recording.includeScreenshots ? { screenshots: demonstrationScreenshotFiles(recording) } : {}),
  };
}

export function createDesktopDemonstrationRecorder(options: {
  controller: Promise<ComputerUseController>;
  windowPolicy: () => ChronicleWindowPolicy;
  logger: { warn(message: string): void };
}): DemonstrationRecorder {
  // The latest finished recording, kept (in memory) for Attach the last recording.
  let lastDocument: DemonstrationDocument | null = null;
  const recorder = createDemonstrationRecorder({
    windowPolicy: options.windowPolicy,
    capture: async () => {
      const result = await (await options.controller).captureFrontmostWindow();
      if (!result.ok) return { ok: false, code: result.code };
      return {
        ok: true,
        app: result.app,
        ...(result.bundleId ? { bundleId: result.bundleId } : {}),
        ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
        mimeType: result.mimeType,
        data: result.data,
      };
    },
    recognizeText: async (image) => (await options.controller).recognizeText({ data: image.data }),
    startActionCapture: async () => (await options.controller).startDemonstrationInputCapture(),
    drainActionCapture: async () => (await options.controller).drainDemonstrationInputCapture(),
    stopActionCapture: async () => (await options.controller).stopDemonstrationInputCapture(),
    discardActionCapture: async () => (await options.controller).discardDemonstrationInputCapture(),
    onStatus: (status) => broadcast(PlatformChannels.DemonstrationStatusChanged, status),
    onAutoStop: (recording) => {
      lastDocument = toDemonstrationDocument(recording);
      // Only a focused Orvlet window attaches it now; otherwise it waits in Settings.
      if (BrowserWindow.getFocusedWindow()) broadcast(PlatformChannels.DemonstrationFinished, lastDocument);
    },
    logger: options.logger,
  });
  const unavailable: DemonstrationStatus = { state: "unavailable", reason: "Recording a demonstration is available on macOS." };
  ipcMain.handle(PlatformChannels.DemonstrationStart, (_event, startOptions: unknown) =>
    process.platform === "darwin" ? recorder.start(parseDemonstrationStartOptions(startOptions)) : { ok: false, code: "unavailable", message: unavailable.reason },
  );
  ipcMain.handle(PlatformChannels.DemonstrationStop, async () => {
    const recording = await recorder.stop();
    if (!recording) return null;
    lastDocument = toDemonstrationDocument(recording);
    return lastDocument;
  });
  ipcMain.handle(PlatformChannels.DemonstrationTakeLast, () => lastDocument);
  ipcMain.handle(PlatformChannels.DemonstrationNote, (_event, text: unknown) => (typeof text === "string" ? recorder.note(text) : false));
  ipcMain.handle(PlatformChannels.DemonstrationGetStatus, () => (process.platform === "darwin" ? recorder.status() : unavailable));
  return recorder;
}
