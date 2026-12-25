// Meeting notes from a recording (specs/meeting-notes.md): Main picks the audio file with the user,
// transcribes it with the Orvlet Engine on this Mac, and later moves it to the Trash when asked. The
// recording's path stays here, keyed by a random id; the audio is never copied, stored or logged.
import { randomUUID } from "node:crypto";
import { basename, extname } from "node:path";
import type { MeetingNotesDiscardResult, MeetingNotesTranscribeResult } from "@orvlet/shared";

export const MEETING_AUDIO_EXTENSIONS = ["wav", "mp3", "m4a", "aiff", "aif", "flac", "caf"] as const;
export const MEETING_AUDIO_MAX_BYTES = 25 * 1024 * 1024;
export const MEETING_RECORDING_TTL_MS = 10 * 60_000;
export const MEETING_NOTES_BUSY_MESSAGE = "Meeting notes are already being made for this task.";

export interface MeetingNotesPorts {
  /** The macOS open panel; null when cancelled. */
  pickFile(): Promise<string | null>;
  /** The confirmation sheet with the Trash checkbox; null when cancelled. */
  confirm(fileName: string): Promise<{ trash: boolean } | null>;
  size(path: string): Promise<number>;
  readFile(path: string): Promise<Uint8Array>;
  transcribe(request: { audio: Uint8Array; fileName: string; language?: string }): Promise<{ text: string; durationSeconds: number; language: string }>;
  /** The Voice language setting; "system" sends none. */
  language(): Promise<string>;
  trash(path: string): Promise<void>;
  now?: () => number;
}

interface Pending {
  path: string;
  trash: boolean;
  expiresAt: number;
  taskId: string;
}

export function createMeetingNotes(ports: MeetingNotesPorts) {
  const now = ports.now ?? Date.now;
  const pending = new Map<string, Pending>();
  // Tasks with a flow in progress, across every window (one Main): task id → when the claim lapses.
  const claims = new Map<string, number>();

  const sweep = () => {
    for (const [id, entry] of pending) if (entry.expiresAt <= now()) pending.delete(id);
    for (const [taskId, expiresAt] of claims) if (expiresAt <= now()) claims.delete(taskId);
  };

  const transcribePicked = async (path: string, taskId: string): Promise<MeetingNotesTranscribeResult> => {
    const fileName = basename(path);
    const extension = extname(path).slice(1).toLowerCase();
    if (!(MEETING_AUDIO_EXTENSIONS as readonly string[]).includes(extension)) {
      return { ok: false, message: "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording." };
    }
    const confirmed = await ports.confirm(fileName);
    if (!confirmed) return { ok: false, cancelled: true };
    const size = await ports.size(path);
    if (size > MEETING_AUDIO_MAX_BYTES) {
      return { ok: false, message: "The recording is larger than 25 MiB; export it at a lower bitrate or split it." };
    }
    if (size === 0) return { ok: false, message: "The recording is empty." };
    const language = await ports.language();
    let transcript;
    try {
      transcript = await ports.transcribe({
        audio: await ports.readFile(path),
        fileName,
        ...(language && language !== "system" ? { language } : {}),
      });
    } catch (error) {
      return { ok: false, message: `The recording could not be transcribed: ${error instanceof Error ? error.message : String(error)}` };
    }
    const text = transcript.text.trim();
    if (!text) return { ok: false, message: "Nothing was recognized in the recording." };
    const recordingId = randomUUID();
    pending.set(recordingId, { path, trash: confirmed.trash, expiresAt: now() + MEETING_RECORDING_TTL_MS, taskId });
    return {
      ok: true,
      recordingId,
      fileName,
      transcript: text,
      durationSeconds: transcript.durationSeconds,
      language: transcript.language,
      trashRequested: confirmed.trash,
    };
  };

  return {
    /**
     * Picks, confirms and transcribes a recording for `taskId`. A task whose flow is still in progress
     * (in any window) is refused; the claim lasts until `discard`, a cancel or failure here, or the
     * recording id's lifetime.
     */
    async transcribe(taskId: string): Promise<MeetingNotesTranscribeResult> {
      sweep();
      if (claims.has(taskId)) return { ok: false, message: MEETING_NOTES_BUSY_MESSAGE };
      claims.set(taskId, now() + MEETING_RECORDING_TTL_MS);
      let keepClaim = false;
      try {
        const path = await ports.pickFile();
        if (!path) return { ok: false, cancelled: true };
        const result = await transcribePicked(path, taskId);
        keepClaim = result.ok;
        return result;
      } finally {
        if (!keepClaim) claims.delete(taskId);
      }
    },

    /**
     * Ends a flow: moves the picked recording to the Trash, once, when the user asked for it and the
     * notes were started; with `keep` it only forgets the recording. Either way the task is released.
     */
    async discard(recordingId: string, options: { keep?: boolean } = {}): Promise<MeetingNotesDiscardResult> {
      sweep();
      const entry = pending.get(recordingId);
      if (!entry) return { ok: false, message: "That recording is no longer known." };
      pending.delete(recordingId);
      claims.delete(entry.taskId);
      if (options.keep || !entry.trash) return { ok: true, trashed: false };
      try {
        await ports.trash(entry.path);
        return { ok: true, trashed: true };
      } catch (error) {
        return { ok: false, message: `The recording could not be moved to the Trash: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
