/**
 * Voice input (on-device dictation) contracts shared by Electron Main, the preload bridge and the
 * renderer. The behavior is specified in specs/voice-input.md.
 */
import { z } from "zod";
import {
  ORVLET_ENGINE_NEURAL_SPEECH_MODEL,
  ORVLET_ENGINE_SPEECH_MODEL,
  neuralSpeechEmotionSchema,
  neuralSpeechVoiceIdSchema,
  type NeuralSpeechStatus,
  type OrvletEngineVoice,
} from "./orvlet-engine.js";
import { getDefaultShortcutBindings } from "./shortcutCommands.js";
import { voicePermissionStateSchema, type VoicePermissionState } from "./voiceHardwareContracts.js";
export * from "./voiceHardwareContracts.js";

/**
 * Version of the stdin/stdout protocol spoken by the native voice helper. Bumped with every change
 * to its methods, params, modes or events, so a stale helper binary is refused at `ready`.
 */
export const VOICE_HELPER_PROTOCOL_VERSION = 6;
/** Most dictionary terms sent to the helper (it keeps at most this many as contextual strings). */
export const VOICE_VOCABULARY_MAX_TERMS = 100;
/** Recent dictations kept when the user turned the list on (specs/voice-input.md). */
export const VOICE_RECENT_DICTATIONS_MAX = 20;
/** Longest transcript carried by one event (characters). */
export const VOICE_TRANSCRIPT_MAX_CHARS = 20_000;
/** Maximum word timing records carried by one transcript event. */
export const VOICE_WORD_TIMESTAMPS_MAX_WORDS = 4_096;
/** Maximum audio time represented by one voice session, in seconds. */
export const VOICE_WORD_TIMESTAMPS_MAX_SECONDS = 600;
/** `voiceLanguage` value that follows the Mac's current locale. */
export const VOICE_LANGUAGE_SYSTEM = "system";

/** `"system"` or a BCP-47 style tag such as `en-US` or `zh-Hans-CN`. */
export const voiceLanguageTagSchema = z
  .string()
  .trim()
  .max(35)
  .regex(/^(system|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/u);

export const voiceLanguageAvailabilitySchema = z.enum(["installed", "downloadable", "unsupported"]);
export type VoiceLanguageAvailability = z.infer<typeof voiceLanguageAvailabilitySchema>;

export const voiceEngineSchema = z.enum(["speechAnalyzer", "sfSpeech"]);
export type VoiceEngine = z.infer<typeof voiceEngineSchema>;

/**
 * `voiceDictationEngine`: live on-device recognition, record and transcribe with the Orvlet Engine,
 * a user-chosen local Whisper checkpoint with Silero VAD in the Orvlet Engine
 * (specs/voice-silero-whisper-v153-row1124.md), or a local speech ASR route via `orvlet speech`
 * (`senseVoice`, `granite-speech5`, `phonon2`, `ming3-asr`; specs/local-speech-routes.md, row 2415).
 */
export const voiceDictationEngineSchema = z.enum(["onDevice", "orvletEngine", "localWhisper", "senseVoice", "granite-speech5", "phonon2", "ming3-asr"]);
export type VoiceDictationEngine = z.infer<typeof voiceDictationEngineSchema>;

export function isLocalSpeechDictationEngine(engine: string | undefined): engine is "senseVoice" | "granite-speech5" | "phonon2" | "ming3-asr" {
  return engine === "senseVoice" || engine === "granite-speech5" || engine === "phonon2" || engine === "ming3-asr";
}

export function localSpeechDictationRoute(engine: string | undefined): "sensevoice" | "granite-speech5" | "phonon2" | "ming3-asr" | null {
  if (engine === "senseVoice") return "sensevoice";
  return engine === "granite-speech5" || engine === "phonon2" || engine === "ming3-asr" ? engine : null;
}
/** Longest PCM chunk one helper `audio` event carries, as base64 (1 s of 16 kHz 16-bit mono). */
export const VOICE_AUDIO_CHUNK_MAX_BASE64_CHARS = Math.ceil((16_000 * 2) / 3) * 4;
/** An absolute local path setting (a Whisper checkpoint folder or a Silero VAD .mlmodelc folder). */
export const voiceLocalModelPathSchema = z
  .string()
  .trim()
  .min(2)
  .max(4096)
  .refine((path) => path.startsWith("/") && !path.includes("\u0000"), "Use an absolute local path.");
/** Longest recording the helper hands Main in record mode, as base64 (10 minutes of 16 kHz 16-bit mono WAV). */
export const VOICE_RECORDING_MAX_BASE64_CHARS = Math.ceil(((600 * 16_000 * 2 + 44) / 3) * 4) + 4;

export type VoiceUnsupportedReason = "platform" | "os-version" | "helper-missing";

export interface VoiceLanguageStatus {
  requested: string;
  resolved?: string;
  availability: VoiceLanguageAvailability;
}

export interface VoiceStatus {
  supported: boolean;
  unsupportedReason?: VoiceUnsupportedReason;
  engine?: VoiceEngine;
  /** null when the state could not be read. */
  microphone: VoicePermissionState | null;
  speechRecognition: VoicePermissionState | null;
  language?: VoiceLanguageStatus;
  punctuationSupported?: boolean;
  /** `testAudio` only in an unpackaged build started with ORVLET_VOICE_TEST_AUDIO_FILE. */
  inputSource: "microphone" | "testAudio";
  /** Development builds: the app bundle that owns the macOS permissions. */
  permissionOwnerPath?: string;
  error?: string;
}

export interface VoiceLanguageOption {
  id: string;
  installed: boolean;
}

export const voiceStatusRequestSchema = z
  .object({ language: voiceLanguageTagSchema.optional() })
  .strict()
  .optional();
export const voiceSessionRequestSchema = z.object({ sessionId: z.string().uuid() }).strict();
export const voiceInstallLanguageRequestSchema = z
  .object({ language: voiceLanguageTagSchema })
  .strict();

export type VoiceSessionRequest = z.infer<typeof voiceSessionRequestSchema>;

export type VoiceStartResult =
  | { ok: true; sessionId: string; resolvedLanguage: string }
  | { ok: false; code: string; message: string };

export type VoiceCommandResult = { ok: true } | { ok: false; code: string; message: string };

export const voiceEndReasonSchema = z.enum([
  "stopped",
  "cancelled",
  "endOfAudio",
  "timeLimit",
  "error",
  "superseded",
]);
export type VoiceEndReason = z.infer<typeof voiceEndReasonSchema>;

const voiceErrorSchema = z.object({ code: z.string().max(64), message: z.string().max(2_000) });
const transcriptTextSchema = z.string().max(VOICE_TRANSCRIPT_MAX_CHARS);
export const voiceWordTimestampSchema = z
  .object({
    text: z.string().min(1).max(VOICE_TRANSCRIPT_MAX_CHARS),
    start: z.number().finite().min(0).max(VOICE_WORD_TIMESTAMPS_MAX_SECONDS).nullable(),
    end: z.number().finite().min(0).max(VOICE_WORD_TIMESTAMPS_MAX_SECONDS).nullable(),
  })
  .strict()
  .refine(
    ({ start, end }) =>
      (start === null && end === null) || (start !== null && end !== null && end > start),
    {
      message: "Word timing needs either two missing ranges or a positive source-audio interval.",
    },
  );
export const voiceWordTimestampsSchema = z
  .array(voiceWordTimestampSchema)
  .max(VOICE_WORD_TIMESTAMPS_MAX_WORDS)
  .superRefine((words, context) => {
    let previousStart = -Infinity;
    let previousEnd = -Infinity;
    let totalCharacters = 0;
    words.forEach((word, index) => {
      totalCharacters += word.text.length;
      if (totalCharacters > VOICE_TRANSCRIPT_MAX_CHARS) {
        context.addIssue({
          code: "custom",
          path: [index, "text"],
          message: "Word text exceeds the transcript limit.",
        });
      }
      if (word.start === null || word.end === null) return;
      if (word.start < previousStart || word.end < previousEnd) {
        context.addIssue({
          code: "custom",
          path: [index],
          message: "Word intervals must remain in transcript order.",
        });
        return;
      }
      previousStart = word.start;
      previousEnd = word.end;
    });
  });
export type VoiceWordTimestamp = z.infer<typeof voiceWordTimestampSchema>;

/** Main → renderer: events of the session the renderer started. */
export const voiceEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      sessionId: z.string().uuid(),
      type: z.literal("transcript"),
      text: transcriptTextSchema,
      final: z.boolean(),
      /** Local recognizer source-audio ranges; absent on the record-and-transcribe path. */
      words: voiceWordTimestampsSchema.optional(),
    })
    .strict(),
  z.object({
      sessionId: z.string().uuid(),
      type: z.literal("ended"),
      reason: voiceEndReasonSchema,
      text: transcriptTextSchema,
      error: voiceErrorSchema.optional(),
      /**
       * A voice profile recording (specs/local-speech-routes.md, "Desktop"): the clip Main now holds
       * for that window. Never the audio itself.
       */
      clip: z.object({ clipId: z.string().uuid(), name: z.string().max(200), source: z.literal("recording") }).strict().optional(),
    })
    .strict(),
]);
export type VoiceEvent = z.infer<typeof voiceEventSchema>;

/** What the Quick Entry panel needs; read by Main from the settings file. */
export interface VoicePreferences {
  language: string;
  punctuation: boolean;
  engine: VoiceDictationEngine;
  toggleBindings: string[];
  pushToTalkBindings: string[];
  /** Voice conversation mode (specs/voice-conversation.md): voice may answer ordinary approvals. Default off. */
  conversationApprovals: boolean;
  /** The "Hey Orvlet" wake word. Default off. */
  wakeWord: boolean;
  /** Dictation dictionary terms, passed to the recognizer as contextual strings (at most 100 are sent). */
  customVocabulary: string[];
  /** Chosen microphone: a Core Audio device UID; absent means the system default input. */
  selectedMicrophone?: string;
  /** Filler words ("um", "uh") are removed from dictation and voice-mode text. Default on. */
  removeFillerWords: boolean;
  /** Core Audio hardware voice processing / AEC (`voiceProcessingEnabled`). Default off. */
  voiceProcessingEnabled: boolean;
  /** `localWhisper`: the Whisper checkpoint folder and the Silero VAD model, when chosen. */
  whisperModelPath?: string;
  vadModelPath?: string;
}

export function resolveVoicePreferences(settings: {
  voiceLanguage?: string;
  voiceInsertPunctuation?: boolean;
  voiceDictationEngine?: string;
  voiceConversationApprovals?: boolean;
  voiceWakeWordEnabled?: boolean;
  voiceCustomVocabulary?: string[];
  selectedMicrophone?: string;
  voiceRemoveFillerWords?: boolean;
  voiceProcessingEnabled?: boolean;
  voiceWhisperModelPath?: string;
  voiceSileroVadModelPath?: string;
  shortcutBindings?: Record<string, string[]>;
}): VoicePreferences {
  const language = voiceLanguageTagSchema.safeParse(settings.voiceLanguage);
  const engine = voiceDictationEngineSchema.safeParse(settings.voiceDictationEngine);
  const whisperModelPath = voiceLocalModelPathSchema.safeParse(settings.voiceWhisperModelPath);
  const vadModelPath = voiceLocalModelPathSchema.safeParse(settings.voiceSileroVadModelPath);
  return {
    language: language.success ? language.data : VOICE_LANGUAGE_SYSTEM,
    punctuation: settings.voiceInsertPunctuation !== false,
    engine: engine.success ? engine.data : "onDevice",
    ...(whisperModelPath.success ? { whisperModelPath: whisperModelPath.data } : {}),
    ...(vadModelPath.success ? { vadModelPath: vadModelPath.data } : {}),
    conversationApprovals: settings.voiceConversationApprovals === true,
    wakeWord: settings.voiceWakeWordEnabled === true,
    customVocabulary: Array.isArray(settings.voiceCustomVocabulary)
      ? settings.voiceCustomVocabulary.map((s) => String(s).trim()).filter(Boolean)
      : [],
    selectedMicrophone:
      typeof settings.selectedMicrophone === "string" && settings.selectedMicrophone.trim()
        ? settings.selectedMicrophone.trim()
        : undefined,
    removeFillerWords: settings.voiceRemoveFillerWords !== false,
    voiceProcessingEnabled: settings.voiceProcessingEnabled === true,
    toggleBindings: [
      ...(settings.shortcutBindings?.toggleDictation ??
        getDefaultShortcutBindings("toggleDictation")),
    ],
    pushToTalkBindings: [
      ...(settings.shortcutBindings?.pushToTalkDictation ??
        getDefaultShortcutBindings("pushToTalkDictation")),
    ],
  };
}

// ── Filler words (specs/voice-input.md, "Filler words") ──

/** Hesitation sounds only; real words ("like", "so", "mm" for millimetres) are never removed. */
const FILLER_WORD = /^(?:u+m+|u+h+|u+h+m+|e+r+m+|h+m+)$/iu;
/** Candidate words: letters, digits, `_`, apostrophes and hyphens ("uh-huh" is one word, not a filler). */
const WORD = /[\p{L}\p{N}_'’-]+/gu;
/** A filler starts after the start of the text, whitespace or clause punctuation (never `/`, `.`, `_`). */
const FILLER_BEFORE = /[\s,;:("“]/u;
/** …and ends at the end, whitespace or punctuation; a `.` or `…` directly before a letter ("um.js") is not an end. */
const FILLER_AFTER = /[\s,;:!?)"”]/u;

function isFillerAt(text: string, start: number, word: string): boolean {
  if (!FILLER_WORD.test(word)) return false;
  // Spoken fillers are lower case or capitalized; "UM" and "UH" are acronyms.
  if (word !== word.toLowerCase() && word !== word[0]!.toUpperCase() + word.slice(1).toLowerCase())
    return false;
  const before = start === 0 ? "" : text[start - 1]!;
  if (before && !FILLER_BEFORE.test(before)) return false;
  const end = start + word.length;
  const after = text[end] ?? "";
  if (!after || FILLER_AFTER.test(after)) return true;
  if (after === "." || after === "…") return !/[\p{L}\p{N}_]/u.test(text[end + 1] ?? "");
  return false;
}

/** Removes the filler at [start, start + length) and tidies only the text right around it. */
function removeFillerAt(text: string, start: number, length: number): string {
  const filler = text.slice(start, start + length);
  let end = start + length;
  if (text[end] === ",") end += 1;
  const before = text.slice(0, start);
  const trimmedBefore = before.replace(/[ \t]+$/u, "");
  const atLineStart = trimmedBefore === "" || trimmedBefore.endsWith("\n");
  const sentenceStart = atLineStart || /[.!?…]$/u.test(trimmedBefore);
  // "wait... um... okay" and "Hmm." alone: the filler's own trailing punctuation goes with it.
  const trailing = /^[.!?…]+/u.exec(text.slice(end))?.[0] ?? "";
  if (trailing && (atLineStart || /[.!?…]$/u.test(trimmedBefore))) end += trailing.length;
  let after = text.slice(end);
  let head: string;
  if (atLineStart) {
    head = before;
    after = after.replace(/^[ \t]+/u, "");
  } else {
    head = trimmedBefore;
    // "fine, um" at the end of a sentence: no dangling comma.
    if (/^(?:$|\n|[.!?…])/u.test(after) && head.endsWith(",")) head = head.slice(0, -1);
  }
  // A capitalized filler marked a sentence start: the next word takes the capital when it is plain
  // lower case ("Um, so" → "So"); mixed-case words ("iPhone", "macOS") are never changed.
  if (sentenceStart && filler[0] !== filler[0]!.toLowerCase()) {
    after = after.replace(
      /^(\s*)(\p{Ll}+)(?![\p{L}\p{N}_])/u,
      (_match, space: string, word: string) => space + word[0]!.toUpperCase() + word.slice(1),
    );
  }
  return head + after;
}

/**
 * Removes hesitation fillers ("um", "uh", "erm", "hmm" and their drawn-out spellings) from dictated
 * text. Text without a filler is returned unchanged; around each removed filler only its comma, its
 * own trailing punctuation and one space go with it. A filler is a whole word: "um.js", "foo_um",
 * "/usr/um", "uh-huh" and the acronym "UM" are kept. Text that was only fillers becomes empty.
 */
export function removeFillerWords(text: string): string {
  if (!text) return text;
  let out = text;
  let removed = false;
  // Right to left, so earlier positions stay valid after each removal.
  const matches = [...text.matchAll(WORD)]
    .filter((match) => isFillerAt(text, match.index, match[0]))
    .reverse();
  for (const match of matches) {
    out = removeFillerAt(out, match.index, match[0].length);
    removed = true;
  }
  if (!removed) return text;
  // Nothing but punctuation left: the whole utterance was a filler.
  return /^[\p{P}\s]*$/u.test(out) ? "" : out;
}

// ── Orvlet Engine voices for Read aloud (specs/task-quick-actions.md §7) ──

/**
 * Renderer → Main: render one Read aloud chunk with an Orvlet Engine voice. `model` absent means the
 * Apple voice path; the neural model (specs/neural-voice-synthesis.md) takes a neural voice id and
 * may take `emotion`, which the Apple path refuses.
 */
const engineSpeechRequestObject = z
  .object({
    text: z.string().trim().min(1).max(4096),
    voice: z.string().trim().min(1).max(256),
    speed: z.number().min(0.25).max(2).optional(),
    /** Semitones (specs/neural-voice-synthesis.md); absent means the voice's own pitch. */
    pitch: z.number().min(-12).max(12).optional(),
    model: z.enum([ORVLET_ENGINE_SPEECH_MODEL, ORVLET_ENGINE_NEURAL_SPEECH_MODEL]).optional(),
    emotion: neuralSpeechEmotionSchema.optional(),
  })
  .strict();
function checkEngineSpeechModel(
  request: { model?: string | undefined; voice: string; emotion?: string | undefined },
  context: z.RefinementCtx,
): void {
  const neural = request.model === ORVLET_ENGINE_NEURAL_SPEECH_MODEL;
  if (neural && !neuralSpeechVoiceIdSchema.safeParse(request.voice).success) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["voice"], message: "Choose a neural voice." });
  }
  if (!neural && request.emotion !== undefined && request.emotion !== "neutral") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["emotion"], message: "Emotion needs the neural voice." });
  }
}
export const engineSpeechRequestSchema = engineSpeechRequestObject.superRefine(checkEngineSpeechModel);
export type EngineSpeechRequest = z.infer<typeof engineSpeechRequestSchema>;
/** The per-render identifier carried only between the renderer, preload and Main. */
export const engineSpeechRequestIdSchema = z.string().uuid();
export const engineSpeechIpcRequestSchema = engineSpeechRequestObject
  .extend({ requestId: engineSpeechRequestIdSchema })
  .strict()
  .superRefine(checkEngineSpeechModel);
export type EngineSpeechIpcRequest = z.infer<typeof engineSpeechIpcRequestSchema>;
/** A 24 kHz mono 16-bit WAV file, or the engine's message. */
export type EngineSpeechResult =
  | { ok: true; audio: Uint8Array }
  | { ok: false; message: string; cancelled?: boolean };
export type EngineVoicesResult =
  | { ok: true; voices: OrvletEngineVoice[] }
  | { ok: false; message: string };
/** The neural speech model's state, or why it could not be read or changed. */
export type NeuralSpeechResult =
  | { ok: true; status: NeuralSpeechStatus }
  | { ok: false; message: string };

// ── Helper wire messages (validated by Main) ──

export const voiceHelperReadySchema = z.object({
  type: z.literal("ready"),
  protocolVersion: z.number(),
  helperVersion: z.string().optional(),
  osVersion: z.string().optional(),
  engine: voiceEngineSchema,
  /** True for a helper started with `--allow-test-audio` (it never opens a real device). */
  testAudio: z.boolean().optional(),
});

export const voiceHelperEventSchema = z.discriminatedUnion("event", [
  z.object({
    type: z.literal("event"),
    session: z.string().max(64),
    event: z.literal("transcript"),
    text: transcriptTextSchema,
    final: z.boolean(),
    /** SpeechAnalyzer/SFSpeechRecognizer word ranges for the whole current session transcript. */
    words: voiceWordTimestampsSchema.optional(),
  }),
  z.object({
    type: z.literal("event"),
    session: z.string().max(64),
    event: z.literal("ended"),
    reason: voiceEndReasonSchema,
    text: transcriptTextSchema,
    error: voiceErrorSchema.optional(),
    /** Record mode: the recording as a base64 WAV file. */
    audio: z
      .string()
      .max(VOICE_RECORDING_MAX_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
      .optional(),
  }),
  /** Streaming conversation sessions (protocol 4): 16 kHz mono PCM16 as base64, about every 100 ms. */
  z.object({
    type: z.literal("event"),
    session: z.string().max(64),
    event: z.literal("audio"),
    pcm: z
      .string()
      .min(4)
      .max(VOICE_AUDIO_CHUNK_MAX_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/u),
  }),
  /** Conversation sessions (specs/voice-conversation.md): the input level about every 100 ms. */
  z.object({
    type: z.literal("event"),
    session: z.string().max(64),
    event: z.literal("level"),
    db: z.number().min(-100).max(0),
  }),
  /** Native ANE `Speech.SpeechDetector` speech activity transitions (protocol 6, macOS 26+). */
  z.object({
    type: z.literal("event"),
    session: z.string().max(64),
    event: z.literal("activity"),
    speaking: z.boolean(),
    source: z.literal("speechDetector").optional(),
    atMs: z.number().finite().min(0),
  }),
]);
export type VoiceHelperEvent = z.infer<typeof voiceHelperEventSchema>;

export const voiceHelperStatusResultSchema = z.object({
  engine: voiceEngineSchema,
  microphone: voicePermissionStateSchema,
  speechRecognition: voicePermissionStateSchema,
  language: z.object({
    requested: z.string(),
    resolved: z.string().optional(),
    availability: voiceLanguageAvailabilitySchema,
  }),
  punctuationSupported: z.boolean(),
  active: z.boolean().optional(),
});

export const voiceHelperLanguagesResultSchema = z.object({
  languages: z.array(z.object({ id: z.string().max(35), installed: z.boolean() })).max(500),
});

export const voiceHelperStartResultSchema = z.object({
  resolvedLanguage: z.string().max(35),
  /** `testAudio`, `default` (the system input) or the Core Audio UID of the chosen microphone. */
  input: z.string().max(512).optional(),
  /** Dictionary terms that reached a recognizer (0 when the session only records). */
  vocabularyTerms: z.number().int().min(0).max(VOICE_VOCABULARY_MAX_TERMS).optional(),
  /** Whether hardware voice processing (AEC/beamforming) is active on the capture source. */
  voiceProcessing: z.boolean().optional(),
});

export const voiceHelperInstallResultSchema = z.object({
  availability: voiceLanguageAvailabilitySchema,
});
