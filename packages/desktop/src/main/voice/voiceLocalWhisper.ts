/**
 * `localWhisper` voice sessions (specs/voice-silero-whisper-v153-row1124.md): the checks before a
 * session starts, and opening the engine's realtime transcription for a streaming conversation.
 * The voice controller stays the session owner; this module acts only on the session it is handed.
 */
import type { ConversationRuntime } from "./voiceConversationRuntime.js";
import type { Session, VoiceControllerOptions, VoiceSessionPreferences } from "./voiceControllerTypes.js";

export const LOCAL_WHISPER_MODELS_MISSING =
  "Choose a Whisper checkpoint folder and a Silero VAD model in Settings → Voice, or choose another transcription engine.";

type Refusal = { ok: false; code: string; message: string };

/** Why a `localWhisper` session cannot start, or null. Voice mode also needs the VAD model. */
export function localWhisperRefusal(
  preferences: VoiceSessionPreferences,
  options: Pick<VoiceControllerOptions, "transcribe" | "openRealtimeTranscription">,
  streaming: boolean,
): Refusal | null {
  if (streaming ? !options.openRealtimeTranscription : !options.transcribe) {
    return { ok: false, code: "not_supported", message: "The Orvlet Engine is not available in this build." };
  }
  if (!preferences.whisperModelPath || (streaming && !preferences.vadModelPath)) {
    return { ok: false, code: "model_missing", message: LOCAL_WHISPER_MODELS_MISSING };
  }
  return null;
}

/**
 * Opens the realtime session for a streaming conversation that the helper already started. PCM the
 * helper sent meanwhile was held by the runtime and is flushed in order. Null when it is running.
 */
export async function attachLocalWhisperRealtime(args: {
  current: Session;
  preferences: VoiceSessionPreferences;
  open: NonNullable<VoiceControllerOptions["openRealtimeTranscription"]>;
  conversation: ConversationRuntime;
  isCurrent(): boolean;
  fail(message: string): void;
}): Promise<Refusal | null> {
  const { current, preferences, conversation } = args;
  const abort = new AbortController();
  current.abort = abort;
  try {
    const realtime = await args.open({
      whisperModelPath: preferences.whisperModelPath ?? "",
      vadModelPath: preferences.vadModelPath ?? "",
      signal: abort.signal,
      onEvent: (event) => conversation.handleRealtime(current, event),
    });
    if (!args.isCurrent()) {
      realtime.cancel();
      return { ok: false, code: "superseded", message: "Another voice session started." };
    }
    current.realtime = realtime;
    conversation.realtimeReady(current);
    return null;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
    if (args.isCurrent()) args.fail(message);
    return { ok: false, code: "transcription_failed", message };
  }
}

/**
 * Ends a streaming conversation normally: the engine is sent trailing silence so the utterance being
 * spoken is committed and its transcript delivered (bounded by the connector's finalization timeout).
 * A failure here only ends the turn early; the session ends either way.
 */
export async function finishLocalWhisperTurn(current: Session): Promise<void> {
  const realtime = current.realtime;
  if (!realtime) return;
  try {
    await realtime.stop();
  } catch {
    // The connector reported the failure; the caller still ends the session.
  }
}
