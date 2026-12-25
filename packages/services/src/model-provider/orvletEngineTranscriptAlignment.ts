/** Bounded protocol for the local Engine's supplied-transcript audio alignment route. */
import { z } from "zod";
import {
  ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES,
  ORVLET_ENGINE_TRANSCRIPTION_MODEL,
} from "@orvlet/shared/orvlet-engine";

export interface OrvletEngineTranscriptAlignmentRequest {
  /** The audio file's bytes, at most 25 MiB. */
  readonly audio: Uint8Array;
  /** A file name whose extension names the format, for example `interview.wav`. */
  readonly fileName: string;
  /** Exact supplied transcript to align to the local audio. */
  readonly transcript: string;
  /** A BCP-47 tag; absent means the Mac's current locale. */
  readonly language?: string;
  /** JSON retains unmatched words; timestamp exports require a complete word match. */
  readonly responseFormat?: "json" | "srt" | "vtt" | "tsv";
  /** Absolute Whisper checkpoint folder for forced alignment; absent uses Apple speech recognition. */
  readonly whisperModelPath?: string;
  readonly signal?: AbortSignal;
}

export interface OrvletEngineAlignedWord {
  readonly text: string;
  readonly start: number | null;
  readonly end: number | null;
}

export interface OrvletEngineTranscriptAlignment {
  readonly model: string;
  readonly text: string;
  readonly durationSeconds: number;
  readonly language: string;
  readonly words: readonly OrvletEngineAlignedWord[];
  readonly mismatches: {
    readonly unmatchedTranscriptWords: readonly string[];
    readonly extraRecognizedWords: readonly string[];
  };
}

export type OrvletEngineTranscriptAlignmentResponse =
  | { readonly format: "json"; readonly alignment: OrvletEngineTranscriptAlignment }
  | { readonly format: "srt" | "vtt" | "tsv"; readonly text: string };

type AlignmentCall = (
  path: string,
  init: { method?: string; body?: string | FormData; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

type AlignmentErrorFactory = (message: string) => Error;

const ALIGNMENT_TIMEOUT_MS = 15 * 60_000;
const MAX_ALIGNMENT_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Matches the native contract: standalone punctuation attaches to the preceding word. */
function suppliedWords(text: string): string[] {
  const words: string[] = [];
  let prefix = "";
  for (const part of text.split(/\p{White_Space}+/u).filter(Boolean)) {
    if (!/[\p{L}\p{N}]/u.test(part.normalize("NFD"))) {
      if (words.length) words[words.length - 1] += part;
      else prefix += part;
    } else {
      words.push(prefix + part);
      prefix = "";
    }
  }
  return words;
}

function validExport(text: string, format: "srt" | "vtt" | "tsv", transcript: string): boolean {
  const words = suppliedWords(transcript);
  if (!words.length || words.length > 2048 || !text.endsWith("\n")) return false;
  let previousStart = -Infinity;
  let previousEnd = -Infinity;
  const admit = (start: number, end: number) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 600 ||
      start < previousStart || end < previousEnd) return false;
    previousStart = start;
    previousEnd = end;
    return true;
  };
  if (format === "tsv") {
    const rows = text.slice(0, -1).split("\n");
    if (rows.shift() !== "index\tword\tstart_seconds\tend_seconds" || rows.length !== words.length) return false;
    return rows.every((row, index) => {
      const cells = row.split("\t");
      const word = words[index]!;
      const encoded = /[\t\n\r"]/u.test(word) ? `"${word.replaceAll('"', '""')}"` : word;
      const numeric = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
      return cells.length === 4 && cells[0] === String(index + 1) && cells[1] === encoded &&
        numeric.test(cells[2]!) && numeric.test(cells[3]!) && admit(Number(cells[2]), Number(cells[3]));
    });
  }
  if (format === "vtt" && !text.startsWith("WEBVTT\n\n")) return false;
  const body = format === "vtt" ? text.slice(8, -1) : text.slice(0, -1);
  const cues = body.split("\n\n");
  if (cues.length !== words.length) return false;
  const stamp = format === "srt" ? /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/u : /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/u;
  const seconds = (value: string) => {
    const match = stamp.exec(value);
    if (!match || Number(match[2]) > 59 || Number(match[3]) > 59) return NaN;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
  };
  return cues.every((cue, index) => {
    const lines = cue.split("\n");
    if (format === "srt" && lines.shift() !== String(index + 1)) return false;
    if (lines.length !== 2 || lines[1] !== words[index]) return false;
    const range = lines[0]!.split(" --> ");
    return range.length === 2 && admit(seconds(range[0]!), seconds(range[1]!));
  });
}

const alignedWordSchema = z.object({
  text: z.string().min(1).max(65_536),
  start: z.number().finite().nonnegative().nullable(),
  end: z.number().finite().positive().nullable(),
}).strict().superRefine((word, context) => {
  if ((word.start === null) !== (word.end === null) || (word.start !== null && word.end !== null && word.end <= word.start)) {
    context.addIssue({ code: "custom", message: "word timing must be an ordered pair or two nulls" });
  }
});

const alignmentSchema = z.object({
  model: z.string().min(1).max(2048),
  text: z.string().max(65_536).refine((value) => Buffer.byteLength(value, "utf8") <= 65_536),
  duration: z.number().finite().positive().max(600),
  language: z.string().min(1).max(35),
  words: z.array(alignedWordSchema).min(1).max(2048),
  mismatches: z.object({
    unmatched_transcript_words: z.array(z.string().min(1).max(65_536)).max(2048),
    extra_recognized_words: z.array(z.string().min(1).max(65_536)).max(4096),
  }).strict(),
}).strict().superRefine((alignment, context) => {
  const expectedWords = suppliedWords(alignment.text);
  if (alignment.words.length !== expectedWords.length || alignment.words.some((word, index) => word.text !== expectedWords[index])) {
    context.addIssue({ code: "custom", message: "aligned words must preserve every supplied word in order" });
  }
  const unmatched = alignment.words.filter((word) => word.start === null).map((word) => word.text);
  let previousStart = -Infinity;
  let previousEnd = -Infinity;
  for (const word of alignment.words) {
    if ((word.end ?? 0) > alignment.duration) {
      context.addIssue({ code: "custom", message: "word timing exceeds audio duration" });
    }
    if (word.start !== null && word.end !== null) {
      if (word.start < previousStart || word.end < previousEnd) {
        context.addIssue({ code: "custom", message: "word timings are not monotonic" });
      }
      previousStart = word.start;
      previousEnd = word.end;
    }
  }
  if (unmatched.length !== alignment.mismatches.unmatched_transcript_words.length ||
    unmatched.some((word, index) => word !== alignment.mismatches.unmatched_transcript_words[index])) {
    context.addIssue({ code: "custom", message: "unmatched words must match null-timed transcript words" });
  }
});

async function boundedText(response: Response, maximumBytes: number, fail: AlignmentErrorFactory, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw fail("The Orvlet Engine closed the transcript alignment response.");
  const abort = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw fail("The Orvlet Engine returned an oversized transcript alignment.");
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw fail("The Orvlet Engine returned transcript alignment that is not UTF-8.");
  }
}

/**
 * The transcript as the engine receives it: multipart/form-data encoding sends every line break of a
 * string field as CRLF (WHATWG FormData), and the engine echoes exactly what it received.
 */
export function multipartText(text: string): string {
  return text.replace(/\r\n|\r|\n/gu, "\r\n");
}

export async function alignTranscriptRequest(
  request: OrvletEngineTranscriptAlignmentRequest,
  call: AlignmentCall,
  fail: AlignmentErrorFactory,
): Promise<OrvletEngineTranscriptAlignmentResponse> {
  if (request.audio.byteLength === 0 || request.audio.byteLength > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) {
    throw fail("Transcript alignment accepts audio files up to 25 MiB.");
  }
  const transcriptBytes = Buffer.byteLength(request.transcript, "utf8");
  const transcriptWords = request.transcript.trim().split(/\s+/u).filter(Boolean).length;
  if (!request.transcript.trim() || transcriptBytes > 65_536 || transcriptWords > 2_048) {
    throw fail("Transcript alignment needs 1–2,048 supplied words within 65,536 UTF-8 bytes.");
  }
  const responseFormat = request.responseFormat ?? "json";
  const form = new FormData();
  const model = request.whisperModelPath ?? ORVLET_ENGINE_TRANSCRIPTION_MODEL;
  form.append("model", model);
  form.append("transcript", request.transcript);
  form.append("response_format", responseFormat);
  if (request.language) form.append("language", request.language);
  form.append("file", new Blob([request.audio.slice()]), request.fileName);
  const response = await call("/audio/alignments", {
    method: "POST",
    body: form,
    timeoutMs: ALIGNMENT_TIMEOUT_MS,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  if (responseFormat === "json") {
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw fail("The Orvlet Engine returned a transcript alignment in an unexpected format.");
    }
    const value = await boundedText(response, MAX_ALIGNMENT_RESPONSE_BYTES, fail, request.signal);
    let raw: unknown;
    try {
      raw = JSON.parse(value);
    } catch {
      throw fail("The Orvlet Engine returned a transcript alignment Orvlet cannot read.");
    }
    const parsed = alignmentSchema.safeParse(raw);
    if (!parsed.success || parsed.data.model !== model || parsed.data.text !== multipartText(request.transcript)) {
      throw fail("The Orvlet Engine returned a transcript alignment Orvlet cannot read.");
    }
    return {
      format: "json",
      alignment: {
        model: parsed.data.model,
        text: parsed.data.text,
        durationSeconds: parsed.data.duration,
        language: parsed.data.language,
        words: parsed.data.words,
        mismatches: {
          unmatchedTranscriptWords: parsed.data.mismatches.unmatched_transcript_words,
          extraRecognizedWords: parsed.data.mismatches.extra_recognized_words,
        },
      },
    };
  }
  const expectedContentType = {
    srt: "application/x-subrip",
    vtt: "text/vtt",
    tsv: "text/tab-separated-values",
  }[responseFormat];
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes(expectedContentType)) {
    throw fail("The Orvlet Engine returned a timestamp export in an unexpected format.");
  }
  const text = await boundedText(response, MAX_ALIGNMENT_RESPONSE_BYTES, fail, request.signal);
  if (!validExport(text, responseFormat, request.transcript)) throw fail("The Orvlet Engine returned a timestamp export Orvlet cannot read.");
  return { format: responseFormat, text };
}
