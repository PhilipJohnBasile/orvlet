/**
 * Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Desktop
 * entry point"): the Orvlet Engine's speaker diarization, its model and the saved voiceprints, as
 * Main, the preload and the renderer exchange them. Pure. Responses never carry voiceprint vectors,
 * file paths or audio.
 */
import { z } from "zod";

export const SPEAKER_DIARIZATION_MODEL = "speakerkit-pyannote";
/** The engine's per-recording speaker IDs. */
export const SPEAKER_ID_PATTERN = /^speaker_\d{1,3}$/u;
export const SPEAKER_DIARIZATION_ID_PATTERN = /^diar_[0-9a-f-]{36}$/u;
export const VOICEPRINT_NAME_MAX_CHARS = 120;

// ── Engine wire formats ──

/** `GET /v1/audio/speaker-diarization`. */
export const speakerDiarizationStatusWireSchema = z
  .object({
    model: z.literal(SPEAKER_DIARIZATION_MODEL),
    name: z.string().max(256),
    repository: z.string().max(256),
    revision: z.string().max(64),
    expected_bytes: z.number().int().nonnegative(),
    state: z.enum(["not_installed", "downloading", "installed", "failed", "unavailable"]),
    received_bytes: z.number().int().nonnegative().optional(),
    total_bytes: z.number().int().nonnegative().optional(),
    error: z.string().max(4096).optional(),
    license: z.string().max(256).optional(),
    installed: z
      .object({ revision: z.string().max(64), bytes: z.number().int().nonnegative(), installed_at: z.number().nonnegative() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const suggestionWireSchema = z
  .object({
    voiceprint_id: z.string().uuid(),
    name: z.string().min(1).max(VOICEPRINT_NAME_MAX_CHARS * 4),
    distance: z.number().finite().nonnegative(),
    maximum_distance: z.number().finite().nonnegative(),
  })
  .passthrough();

const speakerWireSchema = z
  .object({
    id: z.string().regex(SPEAKER_ID_PATTERN),
    speaking_seconds: z.number().finite().nonnegative(),
    /** Row 2633: how many turns this speaker takes; absent from engines that predate it. */
    turn_count: z.number().int().nonnegative().optional(),
    suggestion: suggestionWireSchema.nullable(),
  })
  .passthrough();

const turnWireSchema = z.object({
  start: z.number().finite().nonnegative(),
  end: z.number().finite().nonnegative(),
  speaker: z.string().regex(SPEAKER_ID_PATTERN),
});

/** `POST /v1/audio/diarizations` (json). */
export const speakerDiarizationWireSchema = z
  .object({
    id: z.string().regex(SPEAKER_DIARIZATION_ID_PATTERN),
    duration: z.number().finite().nonnegative(),
    overlap_seconds: z.number().finite().nonnegative(),
    suggestions_available: z.boolean(),
    speakers: z.array(speakerWireSchema).max(64),
    segments: z.array(turnWireSchema).max(20_000),
  })
  .passthrough();

/** `POST /v1/audio/transcriptions` with `diarize=true` (verbose_json). */
export const speakerTranscriptionWireSchema = z
  .object({
    text: z.string().max(1_000_000),
    duration: z.number().finite().nonnegative(),
    language: z.string().max(64),
    speaker_assignment: z.enum(["word_timings", "speaker_runs"]).optional(),
    diarization: z
      .object({
        id: z.string().regex(SPEAKER_DIARIZATION_ID_PATTERN),
        overlap_seconds: z.number().finite().nonnegative(),
        suggestions_available: z.boolean(),
        speakers: z.array(speakerWireSchema).max(64),
        turns: z.array(turnWireSchema).max(20_000),
      })
      .passthrough(),
    segments: z
      .array(
        z.object({
          start: z.number().finite().nonnegative().nullable(),
          end: z.number().finite().nonnegative().nullable(),
          speaker: z.string().regex(SPEAKER_ID_PATTERN).nullable(),
          text: z.string().max(1_000_000),
        }),
      )
      .max(20_000),
  })
  .passthrough();

const voiceprintWireSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(VOICEPRINT_NAME_MAX_CHARS * 4),
    consent: z.object({ person: z.string().max(VOICEPRINT_NAME_MAX_CHARS * 4), confirmed_at: z.number().finite() }).nullable(),
  })
  .passthrough();

/** `GET /v1/audio/voiceprints`. */
export const voiceprintListWireSchema = z
  .object({
    data: z.array(voiceprintWireSchema).max(1_000),
    readable: z.boolean(),
    error: z.string().max(4096).optional(),
  })
  .passthrough();

export const voiceprintWireResponseSchema = voiceprintWireSchema;

// ── What the renderer sees ──

export interface SpeakerDiarizationStatus {
  readonly name: string;
  readonly repository: string;
  readonly revision: string;
  readonly state: z.infer<typeof speakerDiarizationStatusWireSchema>["state"];
  readonly expectedBytes: number;
  readonly receivedBytes?: number;
  readonly totalBytes?: number;
  readonly installedBytes?: number;
  readonly license?: string;
  readonly error?: string;
}

export interface SpeakerSuggestion {
  readonly voiceprintId: string;
  readonly name: string;
  readonly distance: number;
  readonly maximumDistance: number;
}

export interface IdentifiedSpeaker {
  /** `speaker_0`, `speaker_1`, … for this recording only. */
  readonly id: string;
  readonly speakingSeconds: number;
  /** How many turns the speaker takes (row 2633); absent from engines that predate it. */
  readonly turnCount?: number;
  /** A reviewable suggestion, never proof of identity; null is unknown. */
  readonly suggestion: SpeakerSuggestion | null;
}

export interface SpeakerTurn {
  readonly start: number;
  readonly end: number;
  readonly speaker: string;
}

export interface SpeakerTranscriptSegment {
  readonly start: number | null;
  readonly end: number | null;
  /** Null for words without timing or outside every turn. */
  readonly speaker: string | null;
  readonly text: string;
}

export interface SpeakerIdentification {
  /** Lets the user save a detected speaker as a voiceprint for 30 minutes. */
  readonly diarizationId: string;
  readonly fileName: string;
  readonly durationSeconds: number;
  readonly overlapSeconds: number;
  /** False when the voiceprint file is unreadable, so nobody could be suggested. */
  readonly suggestionsAvailable: boolean;
  readonly speakers: readonly IdentifiedSpeaker[];
  readonly turns: readonly SpeakerTurn[];
  readonly transcript?: {
    readonly text: string;
    readonly language: string;
    /** On-device recognition assigns timed words; Whisper transcribes each speaker run. */
    readonly assignment: "word_timings" | "speaker_runs";
    readonly segments: readonly SpeakerTranscriptSegment[];
  };
}

export interface SavedVoiceprint {
  readonly id: string;
  readonly name: string;
  readonly consentPerson: string | null;
  /** Milliseconds since 1970, when the user confirmed the person's consent. */
  readonly consentConfirmedAt: number | null;
}

export interface SavedVoiceprints {
  readonly voiceprints: readonly SavedVoiceprint[];
  /** False when the file is unreadable: suggestions and saving are off until the user deletes all. */
  readonly readable: boolean;
  readonly error?: string;
}

export function toSpeakerDiarizationStatus(wire: z.infer<typeof speakerDiarizationStatusWireSchema>): SpeakerDiarizationStatus {
  return {
    name: wire.name,
    repository: wire.repository,
    revision: wire.revision,
    state: wire.state,
    expectedBytes: wire.expected_bytes,
    ...(wire.received_bytes !== undefined ? { receivedBytes: wire.received_bytes } : {}),
    ...(wire.total_bytes !== undefined ? { totalBytes: wire.total_bytes } : {}),
    ...(wire.installed ? { installedBytes: wire.installed.bytes } : {}),
    ...(wire.license !== undefined ? { license: wire.license } : {}),
    ...(wire.error !== undefined ? { error: wire.error } : {}),
  };
}

export function toSpeakers(speakers: z.infer<typeof speakerWireSchema>[]): IdentifiedSpeaker[] {
  return speakers.map((speaker) => ({
    id: speaker.id,
    speakingSeconds: speaker.speaking_seconds,
    ...(speaker.turn_count !== undefined ? { turnCount: speaker.turn_count } : {}),
    suggestion: speaker.suggestion
      ? {
          voiceprintId: speaker.suggestion.voiceprint_id,
          name: speaker.suggestion.name,
          distance: speaker.suggestion.distance,
          maximumDistance: speaker.suggestion.maximum_distance,
        }
      : null,
  }));
}

/** What a streamed diarization or diarized transcription reports before it finishes (row 2633). */
export type SpeakerIdentificationProgress =
  | {
      readonly type: "speakers";
      /** The speakers known so far, with talk time and turn counts where the engine reports them. */
      readonly speakers: readonly IdentifiedSpeaker[];
    }
  | {
      readonly type: "segment";
      readonly segment: SpeakerTranscriptSegment;
    };

export function toSpeakerIdentification(
  wire: z.infer<typeof speakerDiarizationWireSchema>,
  fileName: string,
): SpeakerIdentification {
  return {
    diarizationId: wire.id,
    fileName,
    durationSeconds: wire.duration,
    overlapSeconds: wire.overlap_seconds,
    suggestionsAvailable: wire.suggestions_available,
    speakers: toSpeakers(wire.speakers),
    turns: wire.segments,
  };
}

export function toSpeakerTranscription(
  wire: z.infer<typeof speakerTranscriptionWireSchema>,
  fileName: string,
): SpeakerIdentification {
  return {
    diarizationId: wire.diarization.id,
    fileName,
    durationSeconds: wire.duration,
    overlapSeconds: wire.diarization.overlap_seconds,
    suggestionsAvailable: wire.diarization.suggestions_available,
    speakers: toSpeakers(wire.diarization.speakers),
    turns: wire.diarization.turns,
    transcript: {
      text: wire.text,
      language: wire.language,
      assignment: wire.speaker_assignment ?? "word_timings",
      segments: wire.segments,
    },
  };
}

export function toSavedVoiceprints(wire: z.infer<typeof voiceprintListWireSchema>): SavedVoiceprints {
  return {
    voiceprints: wire.data.map((entry) => ({
      id: entry.id,
      name: entry.name,
      consentPerson: entry.consent?.person ?? null,
      consentConfirmedAt: entry.consent ? Math.round(entry.consent.confirmed_at * 1000) : null,
    })),
    readable: wire.readable,
    ...(wire.error !== undefined ? { error: wire.error } : {}),
  };
}

/** "Speaker 1" for `speaker_0`. */
export function speakerLabel(id: string): string {
  const index = Number(id.replace(/^speaker_/u, ""));
  return Number.isInteger(index) ? `Speaker ${index + 1}` : id;
}

function clock(value: number | null): string {
  if (value === null) return "--:--";
  const whole = Math.floor(value);
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * The transcript as plain text, one line per segment: `[mm:ss-mm:ss] Speaker 1 (possibly Ada): text`
 * (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Copy transcript"). Empty when the
 * identification carries no transcript.
 */
export function formatSpeakerTranscript(identification: SpeakerIdentification): string {
  const transcript = identification.transcript;
  if (!transcript) return "";
  return transcript.segments
    .map((segment) => {
      const speaker = identification.speakers.find((entry) => entry.id === segment.speaker);
      const who = segment.speaker
        ? `${speakerLabel(segment.speaker)}${speaker?.suggestion ? ` (possibly ${speaker.suggestion.name})` : ""}`
        : "Unassigned";
      const when =
        segment.start === null ? "--:--" : segment.end === null ? clock(segment.start) : `${clock(segment.start)}-${clock(segment.end)}`;
      return `[${when}] ${who}: ${segment.text.trim()}`;
    })
    .join("\n");
}

// ── Renderer ↔ Main ──

export type SpeakerDiarizationStatusResult =
  | { ok: true; status: SpeakerDiarizationStatus }
  | { ok: false; message: string };

export type SpeakerIdentificationResult =
  | { ok: true; identification: SpeakerIdentification }
  | { ok: false; cancelled: true }
  | { ok: false; message: string };

export type VoiceprintsResult = { ok: true; saved: SavedVoiceprints } | { ok: false; message: string };

const voiceprintName = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(VOICEPRINT_NAME_MAX_CHARS));

/** Choose a recording; `transcribe` also transcribes it with the Voice transcription setting. */
export const identifySpeakersRequestSchema = z
  .object({
    transcribe: z.boolean(),
    /** An exact speaker count, when the user knows it. */
    speakers: z.number().int().min(1).max(20).optional(),
  })
  .strict();
export type IdentifySpeakersRequest = z.infer<typeof identifySpeakersRequestSchema>;

/** Save one detected speaker after the user confirmed that this person agreed. */
export const saveVoiceprintRequestSchema = z
  .object({
    diarizationId: z.string().regex(SPEAKER_DIARIZATION_ID_PATTERN),
    speaker: z.string().regex(SPEAKER_ID_PATTERN),
    name: voiceprintName,
    consent: z.literal(true),
    consentPerson: voiceprintName,
  })
  .strict()
  .refine((value) => value.name.toLocaleLowerCase() === value.consentPerson.toLocaleLowerCase(), {
    message: "The person who agreed must be the person the voiceprint is named after.",
  });
export type SaveVoiceprintRequest = z.input<typeof saveVoiceprintRequestSchema>;

export const renameVoiceprintRequestSchema = z.object({ id: z.string().uuid(), name: voiceprintName }).strict();
export type RenameVoiceprintRequest = z.input<typeof renameVoiceprintRequestSchema>;

export const deleteVoiceprintRequestSchema = z.union([
  z.object({ id: z.string().uuid() }).strict(),
  z.object({ all: z.literal(true) }).strict(),
]);
export type DeleteVoiceprintRequest = z.infer<typeof deleteVoiceprintRequestSchema>;
