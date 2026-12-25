import { z } from "zod";
import {
  OPEN_SPEECH_ASR_ROUTE_IDS,
  type DiscoveredOpenSpeechAsrCheckpoint,
  type DiscoveredOpenSpeechCheckpoint,
  type OpenSpeechAsrRouteId,
  type OpenSpeechRouteId,
} from "./open-speech-models.js";

// Desktop use of the local speech routes (specs/local-speech-routes.md, "Desktop"): Kokoro, Maya 2 Native and
// consented voice profiles as the Read aloud / voice mode voice, SenseVoice and open MLX ASR routes as dictation engines.
// Main runs `orvlet speech`; the renderer never names a Python, a model folder or a file to run.

/** The exact consent statement `orvlet speech profile create --consent` requires. */
export const VOICE_PROFILE_CONSENT_STATEMENT =
  "I am the speaker in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac.";

/** A Kokoro voice file name without `.safetensors` (American English `a…`, British `b…`). */
export const kokoroVoiceNameSchema = z.string().regex(/^[a-z]{2}_[a-z0-9]{1,24}$/u);
export const DEFAULT_KOKORO_VOICE = "af_heart";

/** Maya 2 Native voices and languages (rows 2415, 2717). */
/** The 20 named voices in the checkpoint's voices/voices.json (mlx-audio's maya2 VOICES lists the same names). */
export const MAYA2_VOICES = [
  "Ahana",
  "Vaidehi",
  "Malini",
  "Charvi",
  "Jahnavi",
  "Anirban",
  "Nakul",
  "Vasant",
  "Siddhant",
  "Satvik",
  "Abhay",
  "Nivedita",
  "Ishwari",
  "Ritvik",
  "Vrinda",
  "Sreekar",
  "Kayal",
  "Shaunak",
  "Akshat",
  "Tanushree",
] as const;
export const DEFAULT_MAYA2_VOICE = "Ahana";
export const MAYA2_LANGUAGES = ["as", "bn", "en", "gu", "hi", "kn", "ml", "mr", "or", "pa", "ta", "te"] as const;
export type Maya2Language = (typeof MAYA2_LANGUAGES)[number];
export const DEFAULT_MAYA2_LANGUAGE: Maya2Language = "hi";
export const maya2VoiceNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u);
export const maya2LanguageSchema = z.enum(MAYA2_LANGUAGES);

/** Local speech transcription routes (`orvlet speech transcribe --route <route>`). */
export const LOCAL_SPEECH_TRANSCRIBE_ROUTES = ["sensevoice", ...OPEN_SPEECH_ASR_ROUTE_IDS] as const;
export type LocalSpeechTranscribeRoute = "sensevoice" | OpenSpeechAsrRouteId;
export const localSpeechTranscribeRouteSchema = z.enum(LOCAL_SPEECH_TRANSCRIBE_ROUTES);
export function isLocalSpeechTranscribeRoute(value: string | undefined): value is LocalSpeechTranscribeRoute {
  return typeof value === "string" && (LOCAL_SPEECH_TRANSCRIBE_ROUTES as readonly string[]).includes(value);
}
export const voiceProfileIdSchema = z
  .string()
  .regex(/^vp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

/** A designed voice (row 1636): `dv-<uuid>`. */
export const designedVoiceIdSchema = z
  .string()
  .regex(/^dv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

const speechTextSchema = z.string().trim().min(1).max(2_000);

/** A bracketed delivery control (`[whispers]`): lower case letters/digits/spaces/`_`/`-`, 1–32. */
export const speechDeliveryControlSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9 _-]{0,31}$/u);

/**
 * Calibrated defaults for the local speech output guards; every value is a user setting. Pinned by
 * measuring real Kokoro takes (specs/local-speech-output-guards-row-2024.md, "Calibration
 * decision"): clear takes pad 500–780 ms of trailing silence and voice 0.40–0.60 of the expected
 * seconds, so both thresholds sit outside that envelope with headroom.
 */
export const SPEECH_OUTPUT_GUARD_DEFAULTS = {
  silenceDbfs: -40,
  silenceMs: 1000,
  shortReplyRatio: 0.3,
  pitchJumpSemitones: 6,
  maxRedraws: 2,
  redrawBudgetMs: 15_000,
  allowedControls: [] as string[],
} as const;

export const localSpeechRequestSchema = z.discriminatedUnion("route", [
  z
    .object({
      route: z.literal("kokoro"),
      text: speechTextSchema,
      voice: kokoroVoiceNameSchema.optional(),
      speed: z.number().min(0.5).max(2).optional(),
    })
    .strict(),
  // Row 2717: Maya 2 Native, named voices (specs/maya2-native-mlx.md).
  z
    .object({
      route: z.literal("maya2"),
      text: speechTextSchema,
      voice: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u).optional(),
      language: z.enum(["as", "bn", "en", "gu", "hi", "kn", "ml", "mr", "or", "pa", "ta", "te"]).optional(),
    })
    .strict(),
  z.object({ route: z.literal("voiceProfile"), text: speechTextSchema, profileId: voiceProfileIdSchema }).strict(),
  z.object({ route: z.literal("designedVoice"), text: speechTextSchema, voiceId: designedVoiceIdSchema }).strict(),
  // Row 2991: open local MLX speech routes (specs/local-speech-routes.md).
  z
    .object({
      route: z.enum(["voxcpm2", "zonos2", "fish-s2-pro"]),
      text: speechTextSchema,
      seed: z.number().int().min(0).max(2_147_483_647).optional(),
      temperature: z.number().min(0).max(2).optional(),
    })
    .strict(),
  z
    .object({
      route: z.enum(["indextts", "indextts2"]),
      text: speechTextSchema,
      profileId: voiceProfileIdSchema.optional(),
      designedVoiceId: designedVoiceIdSchema.optional(),
      seed: z.number().int().min(0).max(2_147_483_647).optional(),
      temperature: z.number().min(0).max(2).optional(),
    })
    .strict()
    .refine((value) => (value.profileId !== undefined) !== (value.designedVoiceId !== undefined), {
      message: "Reference-conditioned open speech routes need either profileId or designedVoiceId.",
    }),
]);
export type LocalSpeechRequest = z.infer<typeof localSpeechRequestSchema>;
export const localSpeechRequestIdSchema = z.string().uuid();
export const localSpeechIpcRequestSchema = z.object({ request: localSpeechRequestSchema, requestId: localSpeechRequestIdSchema }).strict();

/** The outcome of one measured take (specs/local-speech-output-guards-row-2024.md). */
export type SpeechGuardDecision = "accept" | "stop" | "redraw";
export type SpeechGuardReason = "clear" | "silent-take" | "ended-in-silence" | "short-reply" | "pitch-register-jump";

export interface SpeechGuardAttemptReport {
  /** 1 for the first render, 2 for the first redraw, … */
  attempt: number;
  durationSeconds: number;
  voicedSeconds: number;
  expectedSeconds: number;
  rmsDbfs: number;
  trailingSilenceSeconds: number;
  longestSilenceSeconds: number;
  medianPitchHz: number | null;
  startPitchHz: number | null;
  endPitchHz: number | null;
  pitchJumpSemitones: number;
  decision: SpeechGuardDecision;
  reason: SpeechGuardReason;
  /** A redraw was wanted but a hard bound was reached, so this take was accepted instead. */
  bound?: "max-redraws" | "time-budget";
}

export interface SpeechOutputGuardReport {
  attempts: SpeechGuardAttemptReport[];
  redraws: number;
  elapsedMs: number;
  droppedControls: string[];
  allowedControls: string[];
  /** True when the take was stopped instead of played. */
  stopped: boolean;
}

export type LocalSpeechRenderedRoute = "kokoro" | "qwen3-tts-clone" | "maya2-native" | OpenSpeechRouteId;

/** One rendered WAV (the model's rate), or the CLI's reason. */
export type LocalSpeechResult =
  | {
      ok: true;
      audio: Uint8Array;
      route: LocalSpeechRenderedRoute;
      seconds: number;
      sampleRate: number;
      wavSha256?: string;
      wallTimeSeconds?: number;
      elapsedSeconds?: number;
      loadSeconds?: number;
      realTimeFactor?: number;
      deterministic?: boolean;
      /** Kokoro only: false when misaki's espeak-ng fallback was unusable and unknown words were skipped. */
      espeakFallback?: boolean;
      /** Present when output guards ran (specs/local-speech-output-guards-row-2024.md). */
      guard?: SpeechOutputGuardReport;
    }
  | { ok: false; message: string; code?: string; cancelled?: boolean; guard?: SpeechOutputGuardReport };

export type OpenSpeechDiscoveryResult =
  | {
      ok: true;
      models: DiscoveredOpenSpeechCheckpoint[];
      asrModels?: DiscoveredOpenSpeechAsrCheckpoint[];
      searchedDirs: string[];
    }
  | { ok: false; message: string };

export interface VoiceProfileSummary {
  id: string;
  name: string;
  createdAt: string;
  seconds: number;
  transcript: string;
  consent: { source: "file" | "recording"; givenAt: string; originalName: string };
}

export type VoiceProfilesResult = { ok: true; profiles: VoiceProfileSummary[] } | { ok: false; message: string };
export type VoiceProfileResult = { ok: true; profile: VoiceProfileSummary } | { ok: false; message: string };
export type LocalSpeechActionResult = { ok: true } | { ok: false; message: string };

/** A clip Main holds for a profile: a WAV the user chose, or a recording just made. */
export interface VoiceProfileClip {
  clipId: string;
  name: string;
  source: "file" | "recording";
}
export const voiceProfileClipIdSchema = z.string().uuid();

export const voiceProfileCreateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    transcript: z.string().trim().min(1).max(1_000),
    consent: z.literal(VOICE_PROFILE_CONSENT_STATEMENT),
    clipId: voiceProfileClipIdSchema,
  })
  .strict();
export type VoiceProfileCreateRequest = z.infer<typeof voiceProfileCreateRequestSchema>;

export type KokoroVoicesResult = { ok: true; voices: string[] } | { ok: false; message: string };

/** SenseVoice's languages; anything else is heard with `auto`. */
export function senseVoiceLanguage(tag: string | undefined): "auto" | "en" | "zh" | "ja" | "ko" | "yue" {
  const lower = (tag ?? "").toLowerCase();
  if (lower.startsWith("yue") || lower === "zh-hk") return "yue";
  const primary = lower.split(/[-_]/u)[0] ?? "";
  return primary === "en" || primary === "zh" || primary === "ja" || primary === "ko" ? primary : "auto";
}

const PHONON2_LANGUAGES = new Set(["en", "fr", "de", "es", "it", "pt"]);

/** Maps a BCP-47 UI/system language hint onto each local transcription route's accepted `--language` code. Pure. */
export function localSpeechTranscribeLanguage(route: LocalSpeechTranscribeRoute, tag: string | undefined): string {
  if (route === "sensevoice" || route === "ming3-asr") {
    return senseVoiceLanguage(tag);
  }
  const trimmed = (tag ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "system" || trimmed === "auto") return "auto";
  const primary = trimmed.split(/[-_]/u)[0] ?? "";
  if (route === "phonon2") {
    return PHONON2_LANGUAGES.has(primary) ? primary : "auto";
  }
  return /^[a-z]{2,3}$/u.test(primary) ? primary : "auto";
}

// Designed voices (row 1636, specs/local-speech-routes.md "Designed voices" and "Desktop"): a voice
// made from a description by a local Qwen3-TTS VoiceDesign model, kept as a named clip and spoken
// with the Base model. Synthetic, so there is no consent statement; nothing leaves this Mac.
export const voicePreviewIdSchema = z
  .string()
  .regex(/^pv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
export const MAX_VOICE_DESCRIPTION_CHARS = 500;
export const MAX_VOICE_PREVIEW_SAMPLES = 4;
const voiceNameSchema = z.string().trim().min(1).max(80).refine((name) => !/\p{Cc}/u.test(name), "one line");

export const voiceDesignRequestSchema = z
  .object({
    description: z.string().trim().min(1).max(MAX_VOICE_DESCRIPTION_CHARS).refine((text) => !/\p{Cc}/u.test(text.replace(/\s+/gu, " ")), "plain text"),
    samples: z.number().int().min(1).max(MAX_VOICE_PREVIEW_SAMPLES),
  })
  .strict();
export type VoiceDesignRequest = z.infer<typeof voiceDesignRequestSchema>;
export const designedVoiceSaveRequestSchema = z
  .object({ previewId: voicePreviewIdSchema, sample: z.number().int().min(1).max(MAX_VOICE_PREVIEW_SAMPLES), name: voiceNameSchema })
  .strict();
export type DesignedVoiceSaveRequest = z.infer<typeof designedVoiceSaveRequestSchema>;
export const designedVoiceRenameRequestSchema = z.object({ voiceId: designedVoiceIdSchema, name: voiceNameSchema }).strict();
export type DesignedVoiceRenameRequest = z.infer<typeof designedVoiceRenameRequestSchema>;
export const voicePreviewSampleRequestSchema = z
  .object({ previewId: voicePreviewIdSchema, sample: z.number().int().min(1).max(MAX_VOICE_PREVIEW_SAMPLES) })
  .strict();
export type VoicePreviewSampleRequest = z.infer<typeof voicePreviewSampleRequestSchema>;

export interface VoicePreviewSummary {
  id: string;
  description: string;
  /** The sentence every sample speaks. */
  text: string;
  samples: { index: number; seconds: number }[];
}

export interface DesignedVoiceSummary {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  seconds: number;
}

export type VoiceDesignResult = { ok: true; preview: VoicePreviewSummary } | { ok: false; message: string; code?: string; cancelled?: boolean };
export type VoicePreviewsResult = { ok: true; previews: VoicePreviewSummary[] } | { ok: false; message: string };
export type VoicePreviewAudioResult = { ok: true; audio: Uint8Array } | { ok: false; message: string };
export type DesignedVoiceResult = { ok: true; voice: DesignedVoiceSummary } | { ok: false; message: string; code?: string };
export type DesignedVoicesResult = { ok: true; voices: DesignedVoiceSummary[] } | { ok: false; message: string };
