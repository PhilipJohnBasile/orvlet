/**
 * Which transcription route a voice session actually uses (specs/voice-conversation.md, "Wake word"
 * and "Panel"). Pure: the controller decides from the user's preferences and what this build has.
 */
import { basename } from "node:path";
import { isLocalSpeechDictationEngine, type VoiceConversationHearing, type VoiceWakeWordRecognizer } from "@orvlet/shared";
import type { VoiceSessionPreferences } from "./voiceControllerTypes.js";

/** The route the wake listener hears with, or why it cannot listen. */
export type WakeWordRoute =
  | { kind: "onDevice" }
  | { kind: "engine"; whisperModelPath?: string }
  | { kind: "refused"; code: "not_supported" | "model_missing" };

/**
 * The wake word follows the dictation engine: on-device recognition in the helper, else the Orvlet
 * Engine transcribing each committed utterance (with the chosen Whisper checkpoint for local
 * Whisper). Local Whisper needs only the checkpoint here: Main's level-based detection makes the
 * turns, so no Silero VAD model is involved.
 */
export function wakeWordRoute(preferences: VoiceSessionPreferences, engineAvailable: boolean): WakeWordRoute {
  const engine = preferences.engine ?? "onDevice";
  // Local speech batch ASR routes are dictation engines only (specs/local-speech-routes.md): the wake word stays on-device.
  if (engine === "onDevice" || isLocalSpeechDictationEngine(engine)) return { kind: "onDevice" };
  if (!engineAvailable) return { kind: "refused", code: "not_supported" };
  if (engine === "localWhisper") {
    return preferences.whisperModelPath
      ? { kind: "engine", whisperModelPath: preferences.whisperModelPath }
      : { kind: "refused", code: "model_missing" };
  }
  return { kind: "engine" };
}

/**
 * The wake listener's helper session: whether the helper recognizes on device, and the checkpoint
 * the engine transcribes with. Scripted test transcripts record without a recognizer or engine.
 */
export function wakeSessionPlan(
  preferences: VoiceSessionPreferences,
  input: { engineAvailable: boolean; scripted: boolean },
): { ok: true; recognizes: boolean; fields: { whisperModelPath?: string } } | { ok: false; code: string } {
  if (input.scripted) return { ok: true, recognizes: false, fields: {} };
  const route = wakeWordRoute(preferences, input.engineAvailable);
  if (route.kind === "refused") return { ok: false, code: route.code };
  if (route.kind === "onDevice") return { ok: true, recognizes: true, fields: {} };
  return { ok: true, recognizes: false, fields: route.whisperModelPath ? { whisperModelPath: route.whisperModelPath } : {} };
}

/** The recognizer the wake-word gate checks: only on-device recognition needs the language model. */
export function wakeWordRecognizer(engine: VoiceSessionPreferences["engine"]): VoiceWakeWordRecognizer {
  return engine === "orvletEngine" || engine === "localWhisper" ? "engine" : "onDevice";
}

/** What the conversation panel reports as the route that hears the user. */
export function conversationHearing(input: {
  testTranscripts: boolean;
  streams: boolean;
  recognizes: boolean;
  preferences: VoiceSessionPreferences;
}): VoiceConversationHearing {
  if (input.testTranscripts) return { engine: "testScript" };
  if (input.streams) return { engine: "localWhisper", model: basename(input.preferences.whisperModelPath ?? "") || "Whisper" };
  return input.recognizes ? { engine: "onDevice" } : { engine: "orvletEngine" };
}
