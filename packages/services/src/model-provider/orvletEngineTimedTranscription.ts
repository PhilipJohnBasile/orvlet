/**
 * Word timings, subtitle files and speaker labels from the local Engine's
 * `POST /v1/audio/transcriptions` (specs/transcription-timings-subtitles-row2647.md). Every answer is
 * validated; a subtitle file is accepted only if its cues are well-formed and in time order.
 */
import { z } from "zod";
import {
  ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES,
  ORVLET_ENGINE_TRANSCRIPTION_MODEL,
} from "@orvlet/shared/orvlet-engine";

/** Up to eight speakers are offered in the app; the engine's diarizer accepts more. */
export const ORVLET_ENGINE_TIMED_TRANSCRIPTION_MAX_SPEAKERS = 8;

export interface OrvletEngineTimedTranscriptionRequest {
  readonly audio: Uint8Array;
  readonly fileName: string;
  /** A BCP-47 tag; absent means the Mac's current locale or Whisper's detection. */
  readonly language?: string;
  /** Absolute Whisper checkpoint folder; absent uses on-device recognition. */
  readonly whisperModelPath?: string;
  /** `words`: verbose JSON with word timings and subtitle-sized segments; `srt`/`vtt`: the subtitle file. */
  readonly format: "words" | "srt" | "vtt";
  /** Label speakers (owner-only, needs the diarization model): 1–8 speakers, or true to detect. */
  readonly speakers?: boolean | number;
  readonly signal?: AbortSignal;
}

export interface OrvletEngineTimedWord {
  readonly word: string;
  readonly start: number | null;
  readonly end: number | null;
  /** `speaker_0`… when speakers were requested and the word could be placed in a turn. */
  readonly speaker?: string;
}

export interface OrvletEngineTimedTranscript {
  readonly text: string;
  readonly durationSeconds: number;
  readonly language: string;
  readonly words: readonly OrvletEngineTimedWord[];
  /** Present when speakers were requested: the diarized, speaker-attributed segments. */
  readonly speakerSegments?: readonly { start: number | null; end: number | null; speaker: string | null; text: string }[];
}

export type OrvletEngineTimedTranscriptionResponse =
  | { readonly format: "words"; readonly transcript: OrvletEngineTimedTranscript }
  | { readonly format: "srt" | "vtt"; readonly text: string };

type Call = (
  path: string,
  init: { method?: string; body?: string | FormData; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

const TIMEOUT_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const timedSchema = z
  .object({
    text: z.string().max(1_000_000),
    duration: z.number().finite().nonnegative(),
    language: z.string().max(64),
    words: z
      .array(
        z
          .object({
            word: z.string().max(512),
            start: z.number().finite().nonnegative().nullable(),
            end: z.number().finite().nonnegative().nullable(),
            speaker: z.string().regex(/^speaker_\d{1,3}$/u).optional(),
          })
          .refine((word) => (word.start === null) === (word.end === null) && (word.start === null || word.end! >= word.start)),
      )
      .max(200_000),
    segments: z
      .array(
        z
          .object({
            start: z.number().finite().nonnegative().nullable(),
            end: z.number().finite().nonnegative().nullable(),
            speaker: z.string().max(32).nullable().optional(),
            text: z.string().max(100_000),
          })
          .passthrough(),
      )
      .max(100_000)
      .optional(),
    speaker_assignment: z.string().max(32).optional(),
  })
  .passthrough();

const TIMECODE = String.raw`\d{2,}:\d{2}:\d{2}[,.]\d{3}`;

/** True when `text` is a non-empty subtitle file whose cues have increasing, well-formed time ranges. */
export function validSubtitleFile(text: string, format: "srt" | "vtt"): boolean {
  if (!text.endsWith("\n")) return false;
  const body = format === "vtt" ? (text.startsWith("WEBVTT\n\n") ? text.slice(8) : null) : text;
  if (body === null) return false;
  const pattern = new RegExp(`^(${TIMECODE}) --> (${TIMECODE})$`, "u");
  const seconds = (code: string) => {
    const [h, m, rest] = code.split(":") as [string, string, string];
    return Number(h) * 3600 + Number(m) * 60 + Number(rest.replace(",", "."));
  };
  let cues = 0;
  let previousStart = -Infinity;
  for (const block of body.trim().split(/\n\n+/u)) {
    const lines = block.split("\n");
    const timing = lines.find((line) => line.includes(" --> "));
    const match = timing ? pattern.exec(timing) : null;
    if (!match) return false;
    const start = seconds(match[1]!);
    const end = seconds(match[2]!);
    if (!(end > start) || start < previousStart) return false;
    if (lines.length < 2) return false;
    previousStart = start;
    cues += 1;
  }
  return cues > 0;
}

export async function timedTranscriptionRequest(
  request: OrvletEngineTimedTranscriptionRequest,
  call: Call,
  fail: (message: string) => Error,
): Promise<OrvletEngineTimedTranscriptionResponse> {
  if (request.audio.byteLength === 0 || request.audio.byteLength > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) {
    throw fail("Transcription accepts audio files up to 25 MiB.");
  }
  const speakers = request.speakers;
  if (typeof speakers === "number" && (!Number.isInteger(speakers) || speakers < 1 || speakers > ORVLET_ENGINE_TIMED_TRANSCRIPTION_MAX_SPEAKERS)) {
    throw fail(`Speaker labels take 1–${ORVLET_ENGINE_TIMED_TRANSCRIPTION_MAX_SPEAKERS} speakers.`);
  }
  const form = new FormData();
  form.append("model", request.whisperModelPath ?? ORVLET_ENGINE_TRANSCRIPTION_MODEL);
  form.append("response_format", request.format === "words" ? "verbose_json" : request.format);
  if (request.format === "words") {
    form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
  }
  if (request.language) form.append("language", request.language);
  if (speakers) {
    form.append("diarize", "true");
    if (typeof speakers === "number") form.append("speakers", String(speakers));
  }
  form.append("file", new Blob([request.audio.slice()]), request.fileName);
  const response = await call("/audio/transcriptions", {
    method: "POST",
    body: form,
    timeoutMs: TIMEOUT_MS,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_RESPONSE_BYTES) throw fail("The Orvlet Engine returned a transcript that is too large.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (request.format !== "words") {
    if (!validSubtitleFile(text, request.format)) throw fail("The Orvlet Engine returned a subtitle file Orvlet cannot read.");
    return { format: request.format, text };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw fail("The Orvlet Engine returned a transcript Orvlet cannot read.");
  }
  const parsed = timedSchema.safeParse(value);
  if (!parsed.success) throw fail("The Orvlet Engine returned a transcript Orvlet cannot read.");
  const data = parsed.data;
  return {
    format: "words",
    transcript: {
      text: data.text,
      durationSeconds: data.duration,
      language: data.language,
      words: data.words.map((word) => ({ word: word.word, start: word.start, end: word.end, ...(word.speaker ? { speaker: word.speaker } : {}) })),
      ...(speakers && data.segments
        ? { speakerSegments: data.segments.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker ?? null, text: s.text })) }
        : {}),
    },
  };
}
