// Main's IPC for Settings → Voice → Speaker identification
// (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Desktop entry point"): the open panel,
// the engine's diarization model, speaker identification and voiceprints. The engine token, the
// recording's path and its bytes never reach a renderer.
import { readFile, stat } from "node:fs/promises";
import { BrowserWindow, dialog, ipcMain } from "electron";
import { PlatformChannels, resolveVoicePreferences, type AppSettings } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { MEETING_AUDIO_EXTENSIONS } from "./meetingNotes.js";
import { createSpeakerIdentification } from "./speakerIdentification.js";

export function registerSpeakerIdentificationIpc(
  media: OrvletEngineMediaService,
  readSettings: () => Promise<AppSettings | null>,
): void {
  const flow = createSpeakerIdentification({
    pickFile: async () => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Choose a recording to identify its speakers",
        properties: ["openFile"],
        filters: [{ name: "Audio", extensions: [...MEETING_AUDIO_EXTENSIONS] }],
      };
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    size: async (path) => (await stat(path)).size,
    readFile: async (path) => new Uint8Array(await readFile(path)),
    transcription: async () => {
      const preferences = resolveVoicePreferences((await readSettings().catch(() => null)) ?? {});
      return {
        language: preferences.language,
        ...(preferences.engine === "localWhisper" && preferences.whisperModelPath
          ? { whisperModelPath: preferences.whisperModelPath }
          : {}),
      };
    },
    engine: media,
  });
  ipcMain.handle(PlatformChannels.GetSpeakerDiarizationStatus, () => flow.status());
  ipcMain.handle(PlatformChannels.InstallSpeakerDiarization, () => flow.install());
  ipcMain.handle(PlatformChannels.CancelSpeakerDiarizationInstall, () => flow.cancelInstall());
  ipcMain.handle(PlatformChannels.RemoveSpeakerDiarization, () => flow.remove());
  ipcMain.handle(PlatformChannels.IdentifySpeakers, async (event, payload: unknown) => {
    // A window that closes or reloads mid-run cancels it, so the engine job and its staged upload end.
    const sender = event.sender;
    const gone = () => flow.cancel();
    sender.once("destroyed", gone);
    try {
      return await flow.identify(payload, (progress) => {
        if (!sender.isDestroyed()) sender.send(PlatformChannels.SpeakerIdentificationProgress, progress);
      });
    } finally {
      if (!sender.isDestroyed()) sender.removeListener("destroyed", gone);
    }
  });
  ipcMain.handle(PlatformChannels.CancelSpeakerIdentification, () => flow.cancel());
  ipcMain.handle(PlatformChannels.ListVoiceprints, () => flow.listVoiceprints());
  ipcMain.handle(PlatformChannels.SaveVoiceprint, (_event, payload: unknown) => flow.saveVoiceprint(payload));
  ipcMain.handle(PlatformChannels.RenameVoiceprint, (_event, payload: unknown) => flow.renameVoiceprint(payload));
  ipcMain.handle(PlatformChannels.DeleteVoiceprint, (_event, payload: unknown) => flow.deleteVoiceprint(payload));
}
