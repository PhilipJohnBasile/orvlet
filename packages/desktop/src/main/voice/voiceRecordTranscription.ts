/**
 * Record mode (specs/voice-input.md, "Transcription engine"): the helper handed over the recording
 * and the Orvlet Engine turns it into text, with Apple's recognizer or, for `localWhisper`, the
 * chosen Whisper checkpoint (specs/voice-silero-whisper-v153-row1124.md). Moved out of
 * voiceController.ts unchanged apart from the checkpoint; the controller still owns the session.
 */
import { VOICE_TRANSCRIPT_MAX_CHARS, localSpeechDictationRoute, type VoiceEvent } from "@orvlet/shared";
import {
  decodeRecording,
  TRANSCRIBE_TIMEOUT_MS,
  type Session,
  type VoiceControllerOptions,
  type VoiceSessionPreferences,
} from "./voiceControllerTypes.js";
import { localWhisperRefusal } from "./voiceLocalWhisper.js";
import { cleanedText } from "./voiceSessionExtras.js";

type EndEvent = Omit<Extract<VoiceEvent, { type: "ended" }>, "sessionId" | "type">;

export function createRecordTranscription(context: {
  options: Pick<VoiceControllerOptions, "transcribe" | "transcribeSenseVoice" | "saveProfileClip" | "logger">;
  getSession(): Session | null;
  endSession(current: Session, event: EndEvent): void;
}) {
  const { options, getSession, endSession } = context;
  /** A voice profile recording: Main keeps the clip for the owner; nothing is transcribed. */
  const keepProfileClip = (current: Session, audio: string, reason: "stopped" | "timeLimit" | "endOfAudio"): void => {
    const save = options.saveProfileClip;
    if (!save) {
      endSession(current, { reason: "error", text: "", error: { code: "recording_failed", message: "Voice profiles are not available in this build." } });
      return;
    }
    current.state = "transcribing";
    current.transcription = (async () => {
      try {
        const clip = await save(current.owner.id, decodeRecording(audio));
        if (getSession() !== current) return;
        endSession(current, { reason: reason === "timeLimit" ? "timeLimit" : "stopped", text: "", clip: { ...clip, source: "recording" } });
      } catch (error) {
        if (getSession() !== current) return;
        endSession(current, {
          reason: "error",
          text: "",
          error: { code: "recording_failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) },
        });
      }
    })();
  };
  return (current: Session, audio: string, reason: "stopped" | "timeLimit" | "endOfAudio"): void => {
    if (current.recordRoute === "profileClip") {
      keepProfileClip(current, audio, reason);
      return;
    }
    const engineTranscribe = options.transcribe;
    const senseVoice = options.transcribeSenseVoice;
    const transcribe =
      current.recordRoute === "senseVoice"
        ? senseVoice && ((wav: Uint8Array, language: string | undefined, signal: AbortSignal) => senseVoice(wav, language, signal, current.localSpeechRoute))
        : engineTranscribe;
    if (!transcribe) {
      endSession(current, {
        reason: "error",
        text: "",
        error: {
          code: "transcription_failed",
          message: current.recordRoute === "senseVoice" ? "Local speech is not available in this build." : "The Orvlet Engine is not available in this build.",
        },
      });
      return;
    }
    current.state = "transcribing";
    const abort = new AbortController();
    current.abort = abort;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]);
    current.transcription = (async () => {
      try {
        const raw = await transcribe(decodeRecording(audio), current.language, signal, current.whisperModelPath);
        const text = cleanedText(current, raw).slice(0, VOICE_TRANSCRIPT_MAX_CHARS);
        // A cancelled, superseded or closed session's result is dropped.
        if (getSession() !== current) return;
        current.owner.send({ sessionId: current.id, type: "transcript", text, final: true });
        endSession(current, { reason: reason === "timeLimit" ? "timeLimit" : "stopped", text });
      } catch (error) {
        if (getSession() !== current) return;
        const message = error instanceof Error ? error.message : String(error);
        options.logger.warn(`[voice] engine transcription failed for session ${current.id}`);
        endSession(current, {
          reason: "error",
          text: "",
          error: { code: "transcription_failed", message: message.slice(0, 2_000) },
        });
      }
    })();
  };
}

export type DictationPurpose = "dictation" | "profileClip";

/**
 * How a dictation start records (specs/voice-input.md, "Transcription engine"): live recognition, or
 * record mode for the Orvlet Engine, local Whisper, SenseVoice (`orvlet speech`,
 * specs/local-speech-routes.md) and voice profile clips. A refusal comes before the microphone opens.
 */
export function dictationPlan(
  preferences: VoiceSessionPreferences,
  options: Pick<VoiceControllerOptions, "transcribe" | "transcribeSenseVoice" | "openRealtimeTranscription">,
  purpose: DictationPurpose,
):
  | { ok: true; mode: "record" | "recognize"; preferences: VoiceSessionPreferences; fields: Partial<Session> }
  | { ok: false; code: string; message: string } {
  // A profile clip keeps every sound: no filler-word removal, and nothing transcribes it.
  if (purpose === "profileClip") return { ok: true, mode: "record", preferences: { ...preferences, removeFillerWords: false }, fields: { recordRoute: "profileClip" } };
  const speechRoute = localSpeechDictationRoute(preferences.engine);
  if (speechRoute) {
    if (!options.transcribeSenseVoice) return { ok: false, code: "not_supported", message: "Local speech is not available in this build." };
    return {
      ok: true,
      mode: "record",
      preferences,
      fields: {
        recordRoute: "senseVoice",
        ...(speechRoute !== "sensevoice" ? { localSpeechRoute: speechRoute } : {}),
      },
    };
  }
  const localWhisper = preferences.engine === "localWhisper";
  if (preferences.engine !== "orvletEngine" && !localWhisper) return { ok: true, mode: "recognize", preferences, fields: {} };
  if (!options.transcribe) return { ok: false, code: "not_supported", message: "The Orvlet Engine is not available in this build." };
  const missing = localWhisper ? localWhisperRefusal(preferences, options, false) : null;
  if (missing) return missing;
  return { ok: true, mode: "record", preferences, fields: localWhisper && preferences.whisperModelPath ? { whisperModelPath: preferences.whisperModelPath } : {} };
}
