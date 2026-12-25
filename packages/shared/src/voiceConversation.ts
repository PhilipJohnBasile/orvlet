/**
 * Voice conversation mode and the wake word (specs/voice-conversation.md): contracts shared by
 * Electron Main, the preload bridge and the renderer. Runtime-validated on both sides.
 */
import { z } from "zod";
import { VOICE_TRANSCRIPT_MAX_CHARS, voiceEndReasonSchema } from "./voiceInput.js";

const sessionIdSchema = z.string().uuid();
const textSchema = z.string().max(VOICE_TRANSCRIPT_MAX_CHARS);
const timeSchema = z.number().int().nonnegative();

/** Main → the window that started the conversation. */
export const voiceConversationEventSchema = z.discriminatedUnion("type", [
  z
    .object({ sessionId: sessionIdSchema, type: z.literal("activity"), speaking: z.boolean(), at: timeSchema })
    .strict(),
  /** The text heard since the last utterance (on-device recognition only). */
  z.object({ sessionId: sessionIdSchema, type: z.literal("transcript"), text: textSchema }).strict(),
  /** The user paused: one utterance, with when its speech started and ended (epoch ms). */
  z
    .object({
      sessionId: sessionIdSchema,
      type: z.literal("utterance"),
      text: textSchema,
      startedAt: timeSchema,
      endedAt: timeSchema,
    })
    .strict(),
  /** A problem that did not end the conversation (for example one failed engine transcription). */
  z
    .object({
      sessionId: sessionIdSchema,
      type: z.literal("notice"),
      code: z.string().max(64),
      message: z.string().max(2_000),
    })
    .strict(),
  z
    .object({
      sessionId: sessionIdSchema,
      type: z.literal("ended"),
      reason: voiceEndReasonSchema,
      error: z.object({ code: z.string().max(64), message: z.string().max(2_000) }).optional(),
    })
    .strict(),
]);
export type VoiceConversationEvent = z.infer<typeof voiceConversationEventSchema>;

/**
 * The start result tells the renderer whether live transcripts arrive (on-device recognition) or
 * only utterances (Orvlet Engine transcription), which changes the barge-in rule. `hearing` names
 * the transcription route Main actually started and `input` what it captures, so the panel shows
 * the real route (specs/voice-conversation.md, "Panel"); older Mains omit both.
 */
export type VoiceConversationStartResult =
  | {
      ok: true;
      sessionId: string;
      resolvedLanguage: string;
      liveTranscripts: boolean;
      hearing?: VoiceConversationHearing;
      input?: VoiceConversationInput;
      /** Hardware voice processing reported by the native start response. */
      voiceProcessingActive?: boolean;
      /** Hardware processing was requested and the native microphone used standard capture. */
      voiceProcessingFallback?: boolean;
    }
  | { ok: false; code: string; message: string };

/**
 * How a conversation hears the user: Apple's on-device recognizer in the voice helper, the Orvlet
 * Engine transcribing each utterance, the engine's streaming local Whisper with Silero VAD (with the
 * checkpoint folder's name), or the scripted transcripts of an unpackaged test run.
 */
export type VoiceConversationHearing =
  | { engine: "onDevice" }
  | { engine: "orvletEngine" }
  | { engine: "localWhisper"; model: string }
  | { engine: "testScript" };

/** What the session captures: the microphone, or a test audio file of an unpackaged build. */
export type VoiceConversationInput = "microphone" | "testAudio";

/**
 * What hears the wake phrase: the helper's on-device recognizer (which needs the language's speech
 * model), or the Orvlet Engine transcribing each utterance (Orvlet Engine or local Whisper).
 */
export type VoiceWakeWordRecognizer = "onDevice" | "engine";

/** Why the wake word is or is not being listened for (Settings → Voice). */
export const voiceWakeWordStateSchema = z.enum([
  "off",
  "listening",
  "paused",
  "needsMicrophone",
  "needsLanguage",
  "unavailable",
]);
export type VoiceWakeWordState = z.infer<typeof voiceWakeWordStateSchema>;

export const voiceMicPurposeSchema = z.enum(["dictation", "conversation", "wakeWord"]);
export type VoiceMicPurpose = z.infer<typeof voiceMicPurposeSchema>;

/** Main → every window: whether the microphone is open, and for what. */
export const voiceMicStateSchema = z
  .object({
    live: z.boolean(),
    purpose: voiceMicPurposeSchema.nullable(),
    wakeWord: voiceWakeWordStateSchema,
  })
  .strict();
export type VoiceMicState = z.infer<typeof voiceMicStateSchema>;

export const VOICE_MIC_STATE_IDLE: VoiceMicState = { live: false, purpose: null, wakeWord: "off" };

/** Main → the focused (else last focused) window: the wake word was heard. */
export const voiceWakeEventSchema = z.object({ at: timeSchema }).strict();
export type VoiceWakeEvent = z.infer<typeof voiceWakeEventSchema>;

/** Main → the front window: the system-wide voice mode shortcut was pressed (start or stop voice mode). */
export const voiceModeToggleEventSchema = z.object({ at: timeSchema }).strict();
export type VoiceModeToggleEvent = z.infer<typeof voiceModeToggleEventSchema>;

/** The system-wide voice mode shortcut (Settings → Voice): off, registered, or why not. */
export interface VoiceModeShortcutStatus {
  supported: boolean;
  enabled: boolean;
  /** The effective accelerator (the setting, else the default). */
  shortcut: string;
  registered: boolean;
  error: "invalid" | "in-use" | null;
}

/** Default system-wide voice mode shortcut: ⌥⌘; (Ctrl+Alt+; elsewhere); unused by macOS and by Orvlet window shortcuts. */
export const DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT = "CmdOrCtrl+Alt+;";

/** Default global dictation shortcut: ⌥⌘' (Ctrl+Alt+' elsewhere), off until enabled in Voice settings. */
export const DEFAULT_GLOBAL_DICTATION_SHORTCUT = "CmdOrCtrl+Alt+'";

// ── Helper wire messages (validated by Main) ──

/** Base64 WAV of at most two minutes of 16 kHz 16-bit mono audio. */
export const VOICE_UTTERANCE_MAX_BASE64_CHARS = Math.ceil(((120 * 16_000 * 2 + 44) / 3) * 4) + 4;

export const voiceHelperCommitResultSchema = z.object({
  text: textSchema,
  audio: z
    .string()
    .max(VOICE_UTTERANCE_MAX_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
    .optional(),
});
