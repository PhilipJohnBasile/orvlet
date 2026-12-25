/**
 * Types and small helpers of the voice controller (voiceController.ts): the session owner, options,
 * the controller interface, timeouts and the session record (specs/voice-input.md,
 * specs/voice-conversation.md).
 */
import type {
  LocalSpeechTranscribeRoute,
  VoiceCommandResult,
  VoiceConversationEvent,
  VoiceConversationStartResult,
  VoiceDictationEngine,
  VoiceEvent,
  VoiceHelperEvent,
  VoiceInputDevicesResult,
  VoiceLanguageOption,
  VoiceMicPurpose,
  VoicePermissionKind,
  VoiceRecentDictation,
  VoiceStartResult,
  VoiceStatus,
} from "@orvlet/shared";
import type { VoiceActivityDetector } from "./voiceActivity.js";
import type { EngineRealtimeEvent, EngineRealtimeSession } from "./engineRealtimeTranscription.js";
import { VoiceHelperError, type VoiceHelperClient } from "./voiceHelperClient.js";

/** The window that started a session. */
export interface VoiceSessionOwner {
  readonly id: number;
  send(event: VoiceEvent): void;
  /** Conversation events (specs/voice-conversation.md); only windows that start conversations need it. */
  sendConversation?(event: VoiceConversationEvent): void;
}

/** The wake-word listener is owned by Main itself, not by a window. */
export const WAKE_OWNER: VoiceSessionOwner = { id: -1, send: () => undefined };

/** What Main reads from the settings at the start of each session. */
export interface VoiceSessionPreferences {
  language: string;
  punctuation: boolean;
  engine?: VoiceDictationEngine;
  /** Dictation dictionary (`voiceCustomVocabulary`), sent to the recognizer as contextual strings. */
  vocabulary?: readonly string[];
  /** Chosen microphone (`selectedMicrophone`, a Core Audio UID); absent means the system default. */
  inputDevice?: string;
  /** Remove filler words ("um", "uh") from dictation text (`voiceRemoveFillerWords`, default on). */
  removeFillerWords?: boolean;
  /** Core Audio hardware voice processing / AEC (`voiceProcessingEnabled`, default off). */
  voiceProcessing?: boolean;
  /** `localWhisper`: the chosen Whisper checkpoint folder and Silero VAD model. */
  whisperModelPath?: string;
  vadModelPath?: string;
}

/** What Main asks of the engine for a `localWhisper` conversation. */
export interface RealtimeTranscriptionRequest {
  whisperModelPath: string;
  vadModelPath: string;
  signal: AbortSignal;
  onEvent(event: EngineRealtimeEvent): void;
}

export interface VoiceControllerOptions {
  platform: NodeJS.Platform;
  darwinMajorVersion: number;
  helperPath: string | null;
  createHelper(hooks: { onEvent(event: VoiceHelperEvent): void; onExit(): void }): VoiceHelperClient;
  readPreferences(): Promise<VoiceSessionPreferences>;
  /**
   * Transcribes a record-mode recording with the Orvlet Engine (specs/voice-input.md,
   * "Transcription engine"). Absent when this build has no engine.
   */
  transcribe?(audio: Uint8Array, language: string | undefined, signal: AbortSignal, whisperModelPath?: string): Promise<string>;
  /**
   * Local speech ASR dictation (specs/local-speech-routes.md, "Desktop"): the recording transcribed by
   * `orvlet speech transcribe --route <sensevoice|granite-speech5|phonon2|ming3-asr>`. Absent when no local speech service exists.
   */
  transcribeSenseVoice?(
    audio: Uint8Array,
    language: string | undefined,
    signal: AbortSignal,
    route?: LocalSpeechTranscribeRoute,
  ): Promise<string>;
  /**
   * A voice profile recording (specs/local-speech-routes.md, "Desktop"): Main keeps the WAV for the
   * owner window and returns the clip id it may create a profile from.
   */
  saveProfileClip?(ownerId: number, wav: Uint8Array): Promise<{ clipId: string; name: string }>;
  /**
   * `localWhisper` conversations (specs/voice-silero-whisper-v153-row1124.md): streaming Whisper
   * transcription with Silero VAD in the Orvlet Engine. Absent when this build has no engine.
   */
  openRealtimeTranscription?(request: RealtimeTranscriptionRequest): Promise<EngineRealtimeSession>;
  /** Unpackaged test mode only: feed this file instead of the microphone. */
  testAudioFile?: string | null;
  /** Unpackaged test mode only: report this microphone state without asking macOS. */
  testMicrophone?: "denied" | "restricted" | null;
  /**
   * Unpackaged test mode only (with `testAudioFile`): conversation and wake-word sessions record
   * instead of recognizing, and successive utterances get these texts in order.
   */
  testTranscripts?: readonly string[] | null;
  permissionOwnerPath?: string;
  /** The helper is stopped after this long without a session. */
  idleShutdownMs?: number;
  createSessionId?: () => string;
  /** Clock for voice activity timestamps (epoch ms). */
  now?: () => number;
  /** The microphone opened or closed, and for what (specs/voice-conversation.md, "Microphone indicator"). */
  onMicStateChange?(purpose: VoiceMicPurpose | null): void;
  logger: { info(message: string): void; warn(message: string): void };
}

export interface VoiceController {
  getStatus(language?: string): Promise<VoiceStatus>;
  listLanguages(): Promise<VoiceLanguageOption[]>;
  requestPermission(kind: VoicePermissionKind): Promise<VoiceStatus>;
  installLanguage(language: string): Promise<VoiceCommandResult>;
  /** The connected microphones (Settings → Voice → Microphone); never in test mode. */
  listInputDevices(): Promise<VoiceInputDevicesResult>;
  /** The last dictations' final text, newest first, kept in memory only. */
  recentDictations(): VoiceRecentDictation[];
  clearRecentDictations(): void;
  start(owner: VoiceSessionOwner): Promise<VoiceStartResult>;
  /** Records a voice profile clip (record mode); `stop` ends it and `ended` carries the clip. */
  startProfileRecording(owner: VoiceSessionOwner): Promise<VoiceStartResult>;
  /** Voice conversation mode for `owner` (specs/voice-conversation.md). */
  startConversation(owner: VoiceSessionOwner): Promise<VoiceConversationStartResult>;
  /** True only while this exact owner and session have an active conversation. */
  ownsActiveConversation(ownerId: number, sessionId: string): boolean;
  stop(owner: VoiceSessionOwner, sessionId: string): Promise<VoiceCommandResult>;
  cancel(owner: VoiceSessionOwner, sessionId: string): Promise<VoiceCommandResult>;
  /**
   * Starts the wake-word listener unless any session runs. `onDetected` runs once when the phrase
   * is heard; `onEnded` when the listener ends for any other reason (`error` true on a failure).
   */
  startWakeListening(handlers: { onDetected(): void; onEnded(error: boolean): void }): Promise<boolean>;
  /** Ends the wake-word listener, if it runs. */
  stopWakeListening(): Promise<void>;
  /** What the microphone is open for now, or null. */
  micPurpose(): VoiceMicPurpose | null;
  /** The owner window closed or navigated: its session is cancelled. */
  ownerGone(ownerId: number): void;
  dispose(): Promise<void>;
}

/** SFSpeechRecognizer on-device dictation needs macOS 14 (Darwin 23). */
export const MINIMUM_DARWIN_MAJOR = 23;
export const START_TIMEOUT_MS = 20_000;
export const STOP_TIMEOUT_MS = 15_000;
export const PROMPT_TIMEOUT_MS = 5 * 60_000;
export const INSTALL_TIMEOUT_MS = 30 * 60_000;
/** Engine transcription of up to ten minutes of audio, including a cold engine start. */
export const TRANSCRIBE_TIMEOUT_MS = 2 * 60_000;

export interface Session {
  id: string;
  owner: VoiceSessionOwner;
  state: "starting" | "active" | "stopping" | "transcribing";
  mode: "recognize" | "record" | "conversation" | "wake";
  language?: string;
  voiceProcessingActive?: boolean;
  /** When the session started (epoch ms), for the recent dictations' duration. */
  startedAt?: number;
  /** Dictation: filler words are removed from its text. */
  removeFillerWords?: boolean;
  /** Record mode: the engine transcription in flight, and its cancel. */
  transcription?: Promise<void>;
  abort?: AbortController;
  /** Conversation and wake: voice activity, whether the helper recognizes, and the commit chain. */
  vad?: VoiceActivityDetector;
  recognizes?: boolean;
  commits?: Promise<void>;
  /** Record mode with `localWhisper`: the Whisper checkpoint that transcribes the recording. */
  whisperModelPath?: string;
  /** Record mode: a local speech ASR route transcribes the recording, or it is kept as a voice profile clip. */
  recordRoute?: "senseVoice" | "profileClip";
  localSpeechRoute?: LocalSpeechTranscribeRoute;
  /**
   * `localWhisper` conversation: the engine's realtime session, PCM that arrived before it was
   * ready (bounded), and the partial text of the utterance being spoken.
   */
  realtime?: EngineRealtimeSession;
  pendingAudio?: Uint8Array[];
  partialText?: string;
  utteranceStartedAt?: number;
  utteranceEndedAt?: number;
  wake?: { onDetected(): void; onEnded(error: boolean): void };
}

export function purposeOf(current: Session | null): VoiceMicPurpose | null {
  if (!current) return null;
  if (current.mode === "conversation") return "conversation";
  if (current.mode === "wake") return "wakeWord";
  return "dictation";
}

export function voiceControllerUnsupportedReason(
  options: Pick<VoiceControllerOptions, "platform" | "darwinMajorVersion" | "helperPath">,
): VoiceStatus["unsupportedReason"] {
  if (options.platform !== "darwin") return "platform";
  if (options.darwinMajorVersion < MINIMUM_DARWIN_MAJOR) return "os-version";
  if (!options.helperPath) return "helper-missing";
  return undefined;
}

export function decodeRecording(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

export function failure(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof VoiceHelperError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
}
