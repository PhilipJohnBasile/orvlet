// Main's IPC for `/align-transcript` (specs/local-transcript-alignment.md, "Desktop entry point"): the
// open and save panels, the engine alignment and the one file write. The engine token, the paths and
// the file contents never reach a renderer.
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BrowserWindow, dialog, ipcMain } from "electron";
import { PlatformChannels, resolveVoicePreferences } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { MEETING_AUDIO_EXTENSIONS } from "./meetingNotes.js";
import { createTranscriptAlignmentFile, TRANSCRIPT_FILE_EXTENSIONS } from "./transcriptAlignmentFile.js";

async function openOne(options: Electron.OpenDialogOptions): Promise<string | null> {
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

export function registerTranscriptAlignmentFileIpc(
  media: OrvletEngineMediaService,
  readSettings: () => Promise<Parameters<typeof resolveVoicePreferences>[0] | null>,
): void {
  const flow = createTranscriptAlignmentFile({
    pickAudio: () =>
      openOne({
        title: "Choose the recording to align",
        properties: ["openFile"],
        filters: [{ name: "Audio", extensions: [...MEETING_AUDIO_EXTENSIONS] }],
      }),
    pickTranscript: (audioPath) =>
      openOne({
        title: "Choose its transcript",
        defaultPath: dirname(audioPath),
        properties: ["openFile"],
        filters: [{ name: "Text", extensions: [...TRANSCRIPT_FILE_EXTENSIONS] }],
      }),
    pickOutput: async (audioPath, defaultName) => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.SaveDialogOptions = {
        title: "Save the word timings",
        defaultPath: join(dirname(audioPath), defaultName),
        filters: [
          { name: "SubRip subtitles", extensions: ["srt"] },
          { name: "WebVTT subtitles", extensions: ["vtt"] },
          { name: "Tab-separated values", extensions: ["tsv"] },
          { name: "JSON", extensions: ["json"] },
        ],
      };
      const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      return result.canceled ? null : (result.filePath ?? null);
    },
    size: async (path) => (await stat(path)).size,
    readFile: async (path) => new Uint8Array(await readFile(path)),
    writeFile: (path, text) => writeFile(path, text, { encoding: "utf8" }),
    align: (request) => media.alignTranscript(request),
    language: async () => (await readSettings().catch(() => null))?.voiceLanguage ?? "system",
    whisperModelPath: async () => {
      const preferences = resolveVoicePreferences((await readSettings().catch(() => null)) ?? {});
      return preferences.engine === "localWhisper" ? preferences.whisperModelPath : undefined;
    },
  });
  ipcMain.handle(PlatformChannels.AlignTranscriptFile, () => flow.align());
}
