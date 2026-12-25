// Main's IPC for meeting notes (specs/meeting-notes.md): the open panel, the confirmation sheet with
// the Trash checkbox, the engine transcription and the Trash. The engine token never reaches a renderer.
import { readFile, stat } from "node:fs/promises";
import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";
import { createMeetingNotes, MEETING_AUDIO_EXTENSIONS } from "./meetingNotes.js";

export function registerMeetingNotesIpc(
  media: OrvletEngineMediaService,
  readSettings: () => Promise<{ voiceLanguage?: string } | null>,
): void {
  const notes = createMeetingNotes({
    pickFile: async () => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Choose a meeting recording",
        properties: ["openFile"],
        filters: [{ name: "Audio", extensions: [...MEETING_AUDIO_EXTENSIONS] }],
      };
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    confirm: async (fileName) => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.MessageBoxOptions = {
        type: "question",
        message: `Make meeting notes from ${fileName}?`,
        detail: "Orvlet transcribes the recording on this Mac with the Orvlet Engine; the audio is not sent anywhere. This task's model then writes the notes into meeting-notes/ in this project.",
        buttons: ["Make Notes", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        checkboxLabel: "Move the recording to the Trash after the notes are saved",
        checkboxChecked: true,
      };
      const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
      return result.response === 0 ? { trash: result.checkboxChecked } : null;
    },
    size: async (path) => (await stat(path)).size,
    readFile: async (path) => new Uint8Array(await readFile(path)),
    transcribe: (request) => media.transcribe(request),
    language: async () => (await readSettings().catch(() => null))?.voiceLanguage ?? "system",
    trash: (path) => shell.trashItem(path),
  });
  ipcMain.handle(PlatformChannels.TranscribeMeetingRecording, (_event, payload: unknown) => {
    const taskId = (payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId !== "string" || !taskId || taskId.length > 256) return { ok: false, message: "Unknown task." };
    return notes.transcribe(taskId);
  });
  ipcMain.handle(PlatformChannels.DiscardMeetingRecording, (_event, payload: unknown) => {
    const { recordingId, keep } = (payload as { recordingId?: unknown; keep?: unknown } | null) ?? {};
    if (typeof recordingId !== "string") return { ok: false, message: "Unknown recording." };
    return notes.discard(recordingId, { keep: keep === true });
  });
}
