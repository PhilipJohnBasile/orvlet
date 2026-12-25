// Settings → Voice → Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md,
// "Desktop entry point"): Main picks a recording with the user, sends it to the Orvlet Engine on this
// Mac and returns speakers (and, when asked, a transcript with speakers) to the renderer. The
// recording's path and bytes stay in Main and are never copied, stored or logged; the engine token
// never reaches a renderer. One identification runs at a time.
import { basename, extname } from "node:path";
import {
  deleteVoiceprintRequestSchema,
  identifySpeakersRequestSchema,
  renameVoiceprintRequestSchema,
  saveVoiceprintRequestSchema,
  type SavedVoiceprints,
  type SpeakerDiarizationStatus,
  type SpeakerDiarizationStatusResult,
  type SpeakerIdentification,
  type SpeakerIdentificationProgress,
  type SpeakerIdentificationResult,
  type VoiceprintsResult,
} from "@orvlet/shared";
import type { OrvletEngineSpeakerCalls } from "@orvlet/services/node";
import { MEETING_AUDIO_EXTENSIONS, MEETING_AUDIO_MAX_BYTES } from "./meetingNotes.js";

export const SPEAKER_IDENTIFICATION_BUSY_MESSAGE = "Speakers are already being identified in a recording.";

export interface SpeakerIdentificationPorts {
  /** The macOS open panel; null when cancelled. */
  pickFile(): Promise<string | null>;
  size(path: string): Promise<number>;
  readFile(path: string): Promise<Uint8Array>;
  /** The Voice settings that choose the transcriber: language ("system" sends none) and a Whisper folder. */
  transcription(): Promise<{ language: string; whisperModelPath?: string }>;
  engine: Pick<
    OrvletEngineSpeakerCalls,
    | "speakerDiarizationStatus"
    | "installSpeakerDiarization"
    | "cancelSpeakerDiarizationInstall"
    | "removeSpeakerDiarization"
    | "diarize"
    | "transcribeWithSpeakers"
    | "listVoiceprints"
    | "saveVoiceprint"
    | "renameVoiceprint"
    | "deleteVoiceprint"
    | "deleteAllVoiceprints"
  >;
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

export function createSpeakerIdentification(ports: SpeakerIdentificationPorts) {
  let running: AbortController | null = null;

  const status = async (operation: () => Promise<SpeakerDiarizationStatus>): Promise<SpeakerDiarizationStatusResult> => {
    try {
      return { ok: true, status: await operation() };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };
  const voiceprints = async (operation: () => Promise<SavedVoiceprints>): Promise<VoiceprintsResult> => {
    try {
      return { ok: true, saved: await operation() };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };

  const identifyPicked = async (
    path: string,
    request: { transcribe: boolean; speakers?: number },
    signal: AbortSignal,
    onProgress?: (progress: SpeakerIdentificationProgress) => void,
  ): Promise<SpeakerIdentificationResult> => {
    const fileName = basename(path);
    const extension = extname(path).slice(1).toLowerCase();
    if (!(MEETING_AUDIO_EXTENSIONS as readonly string[]).includes(extension)) {
      return { ok: false, message: "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording." };
    }
    const size = await ports.size(path);
    if (size > MEETING_AUDIO_MAX_BYTES) {
      return { ok: false, message: "The recording is larger than 25 MiB; export it at a lower bitrate or split it." };
    }
    if (size === 0) return { ok: false, message: "The recording is empty." };
    const audio = await ports.readFile(path);
    const base = { audio, fileName, signal, ...(request.speakers !== undefined ? { speakers: request.speakers } : {}) };
    let identification: SpeakerIdentification;
    try {
      if (request.transcribe) {
        const settings = await ports.transcription();
        identification = await ports.engine.transcribeWithSpeakers({
          ...base,
          ...(settings.language && settings.language !== "system" ? { language: settings.language } : {}),
          ...(settings.whisperModelPath ? { whisperModelPath: settings.whisperModelPath } : {}),
        }, onProgress);
      } else {
        identification = await ports.engine.diarize(base, onProgress);
      }
    } catch (error) {
      if (signal.aborted) return { ok: false, cancelled: true };
      return { ok: false, message: `Speakers could not be identified: ${message(error)}` };
    }
    if (signal.aborted) return { ok: false, cancelled: true };
    return { ok: true, identification };
  };

  return {
    status: () => status(() => ports.engine.speakerDiarizationStatus()),
    /** Only the user's Download action reaches this; nothing downloads on its own or retries. */
    install: () => status(() => ports.engine.installSpeakerDiarization()),
    cancelInstall: () => status(() => ports.engine.cancelSpeakerDiarizationInstall()),
    remove: () => status(() => ports.engine.removeSpeakerDiarization()),

    /** Picks a recording and identifies its speakers; refused while another identification runs. */
    async identify(payload: unknown, onProgress?: (progress: SpeakerIdentificationProgress) => void): Promise<SpeakerIdentificationResult> {
      const parsed = identifySpeakersRequestSchema.safeParse(payload ?? {});
      if (!parsed.success) return { ok: false, message: "Speaker identification sent an invalid request." };
      if (running) return { ok: false, message: SPEAKER_IDENTIFICATION_BUSY_MESSAGE };
      const controller = new AbortController();
      running = controller;
      try {
        const path = await ports.pickFile();
        if (!path || controller.signal.aborted) return { ok: false, cancelled: true };
        return await identifyPicked(path, parsed.data, controller.signal, onProgress);
      } catch (error) {
        if (controller.signal.aborted) return { ok: false, cancelled: true };
        return { ok: false, message: `The recording could not be read: ${message(error)}` };
      } finally {
        if (running === controller) running = null;
      }
    },
    /** Stops the running identification; the engine cancels the job and removes its staged upload. */
    cancel(): void {
      running?.abort();
    },
    get busy(): boolean {
      return running !== null;
    },

    listVoiceprints: () => voiceprints(() => ports.engine.listVoiceprints()),
    async saveVoiceprint(payload: unknown): Promise<VoiceprintsResult> {
      const parsed = saveVoiceprintRequestSchema.safeParse(payload);
      if (!parsed.success) {
        return { ok: false, message: parsed.error.issues[0]?.message ?? "The voiceprint request is invalid." };
      }
      return voiceprints(() => ports.engine.saveVoiceprint(parsed.data));
    },
    async renameVoiceprint(payload: unknown): Promise<VoiceprintsResult> {
      const parsed = renameVoiceprintRequestSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "Give the voiceprint a name of 1–120 characters." };
      return voiceprints(() => ports.engine.renameVoiceprint(parsed.data.id, parsed.data.name));
    },
    async deleteVoiceprint(payload: unknown): Promise<VoiceprintsResult> {
      const parsed = deleteVoiceprintRequestSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "Unknown voiceprint." };
      const request = parsed.data;
      return voiceprints(() => ("all" in request ? ports.engine.deleteAllVoiceprints() : ports.engine.deleteVoiceprint(request.id)));
    },
  };
}
