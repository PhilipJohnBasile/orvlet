/**
 * Real routes for timed captions (specs/timed-translated-captions.md, "Real routes", row 1492):
 * the transcription port runs local Whisper through the Orvlet Engine (file transcription, then
 * Whisper forced alignment of that transcript to the same audio, so every segment bound is a
 * model-measured word time), and the translation port asks the user's selected chat model
 * (local or provider, any OpenAI-compatible route) to translate one caption line at a time.
 * Nothing here downloads a model; an absent model fails at the engine or the provider, visibly.
 */
import type { TimedCaptionSourceSegment } from "@orvlet/shared/timed-captions";
import type { OrvletEngineAlignedWord, OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import type { TimedCaptionTranscribe, TimedCaptionTranslate } from "./timedCaptionsService.js";

/** A word gap at least this long starts a new caption even without sentence punctuation. */
export const CAPTION_SEGMENT_GAP_MS = 700;

export class CaptionRouteError extends Error {
  constructor(message: string, readonly code: "untimed_segment" | "empty_translation") {
    super(message);
    this.name = "CaptionRouteError";
  }
}

/**
 * Groups aligned words into caption segments: a segment ends after a word ending in `.`, `?`,
 * `!` (or their CJK forms), or before a pause of `gapMs`. Bounds come from the first and last
 * timed word; a segment with no timed word is refused, never given invented times.
 */
export function segmentAlignedWords(
  words: readonly OrvletEngineAlignedWord[],
  gapMs = CAPTION_SEGMENT_GAP_MS,
): TimedCaptionSourceSegment[] {
  const segments: TimedCaptionSourceSegment[] = [];
  let current: OrvletEngineAlignedWord[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const timed = current.filter((word) => word.start !== null && word.end !== null);
    const text = current.map((word) => word.text).join(" ").replace(/\s+/gu, " ").trim();
    const first = timed[0];
    const last = timed.at(-1);
    if (!first || !last || first.start === null || last.end === null) {
      throw new CaptionRouteError(`The aligner returned no timing for the caption "${text.slice(0, 80)}".`, "untimed_segment");
    }
    segments.push({
      id: `seg-${segments.length + 1}`,
      startMs: Math.round(first.start * 1_000),
      endMs: Math.round(last.end * 1_000),
      text,
    });
    current = [];
  };
  for (const [index, word] of words.entries()) {
    const previous = current.at(-1);
    if (previous && previous.end !== null && word.start !== null && (word.start - previous.end) * 1_000 >= gapMs) flush();
    current.push(word);
    const next = words[index + 1];
    if (/[.?!。？！]["')\]]*$/u.test(word.text.trim()) || next === undefined) flush();
  }
  return segments;
}

/** Local Whisper transcription plus Whisper forced alignment through the Orvlet Engine. */
export function createEngineCaptionTranscriber(options: {
  media: Pick<OrvletEngineMediaService, "transcribe" | "alignTranscript">;
  /** Absolute Whisper checkpoint folder the user chose (CTranslate2 or Hugging Face format). */
  whisperModelPath: string;
  fileName?: string;
  gapMs?: number;
}): TimedCaptionTranscribe {
  const fileName = options.fileName ?? "media.wav";
  return async ({ wav, sourceLanguage, signal }) => {
    const language = sourceLanguage.split("-")[0]?.toLowerCase() || undefined;
    const transcript = await options.media.transcribe({
      audio: wav,
      fileName,
      whisperModelPath: options.whisperModelPath,
      ...(language ? { language } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = transcript.text.trim();
    if (!text) return [];
    const alignment = await options.media.alignTranscript({
      audio: wav,
      fileName,
      transcript: text,
      whisperModelPath: options.whisperModelPath,
      responseFormat: "json",
      ...(language ? { language } : {}),
      ...(signal ? { signal } : {}),
    });
    if (alignment.format !== "json") {
      throw new CaptionRouteError("The aligner did not return word timings.", "untimed_segment");
    }
    return segmentAlignedWords(alignment.alignment.words, options.gapMs);
  };
}

export type CaptionChatCompletion = (request: {
  system: string;
  user: string;
  signal?: AbortSignal;
}) => Promise<string>;

/** The instruction for one caption line. Numbers and glossary names must be copied verbatim. */
export function captionTranslationPrompt(options: {
  sourceLanguage: string;
  targetLanguage: string;
  glossary: readonly string[];
}): string {
  const names = options.glossary.length > 0 ? ` Keep these names exactly as written: ${options.glossary.join(", ")}.` : "";
  return [
    `Translate one subtitle line from ${options.sourceLanguage} to ${options.targetLanguage}.`,
    "Reply with only the translated line, nothing else: no quotes, no notes, no transliteration.",
    `Copy every number exactly as written, using the same digits.${names}`,
  ].join(" ");
}

/** Removes reasoning blocks and wrapping quotes some chat models add. */
export function cleanTranslatedLine(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/giu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^["“«]([\s\S]*)["”»]$/u, "$1")
    .trim();
}

/** One caption line per call through the selected chat model. */
export function createModelCaptionTranslator(options: {
  complete: CaptionChatCompletion;
  glossary?: readonly string[];
}): TimedCaptionTranslate {
  return async ({ text, sourceLanguage, targetLanguage, signal }) => {
    const translated = cleanTranslatedLine(
      await options.complete({
        system: captionTranslationPrompt({ sourceLanguage, targetLanguage, glossary: options.glossary ?? [] }),
        user: text,
        ...(signal ? { signal } : {}),
      }),
    );
    if (!translated) throw new CaptionRouteError("The model returned an empty translation.", "empty_translation");
    return translated;
  };
}

/**
 * A chat completion over any OpenAI-compatible endpoint (the Orvlet Engine's loopback `/v1` or a
 * provider the user configured). Deterministic decoding; the token stays in the header.
 */
export function createOpenAiCompatibleCompletion(options: {
  baseUrl: string;
  model: string;
  token?: string;
  fetch?: typeof fetch;
  maxTokens?: number;
  timeoutMs?: number;
}): CaptionChatCompletion {
  const fetchImpl = options.fetch ?? fetch;
  return async ({ system, user, signal }) => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
    const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: JSON.stringify({
        model: options.model,
        temperature: 0,
        max_tokens: options.maxTokens ?? 256,
        stream: false,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`The translation model answered ${response.status}.`);
    const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("The translation model returned no text.");
    return content;
  };
}
