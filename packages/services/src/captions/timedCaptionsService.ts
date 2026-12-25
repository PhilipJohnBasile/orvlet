/**
 * Produces timed source + translated captions for one media file
 * (specs/timed-translated-captions.md, row 1492): PCM WAV intake, transcription and translation
 * through injected ports, track building in shared, SRT/WebVTT export strings and a measured
 * round-trip check. No model is downloaded or invoked here; the ports are the caller's routes.
 */
import { parsePcm16Wav, pcmDurationMs } from "@orvlet/shared/dubbing-project";
import {
  buildTranslatedCaptionTrack,
  captionLanguageSupported,
  captionTimingReport,
  formatCaptionSrt,
  formatCaptionVtt,
  parseCaptionVtt,
  type CaptionTimingReport,
  type TimedCaptionLanguageChange,
  type TimedCaptionSourceSegment,
  type TimedCaptionTranslation,
  type TranslatedCaptionTracks,
} from "@orvlet/shared/timed-captions";

/** Transcribes the media into timed source segments; the caller's speech route in production. */
export type TimedCaptionTranscribe = (request: {
  readonly wav: Uint8Array;
  readonly sourceLanguage: string;
  readonly signal?: AbortSignal;
}) => Promise<readonly TimedCaptionSourceSegment[]>;

/** Translates one segment's text; the caller's selected model route in production. */
export type TimedCaptionTranslate = (request: {
  readonly segmentId: string;
  readonly text: string;
  readonly sourceLanguage: string;
  readonly targetLanguage: string;
  readonly signal?: AbortSignal;
}) => Promise<string>;

export type TimedCaptionsErrorCode = "invalid_media" | "outside_clip";

export class TimedCaptionsError extends Error {
  readonly code: TimedCaptionsErrorCode;
  constructor(code: TimedCaptionsErrorCode, message: string) {
    super(message);
    this.name = "TimedCaptionsError";
    this.code = code;
  }
}

export interface TimedCaptionExports {
  readonly sourceSrt: string;
  readonly sourceVtt: string;
  readonly translatedSrt: string;
  readonly translatedVtt: string;
}

export interface TimedCaptionRoundTrip {
  /** Each WebVTT export parsed back and compared against its track at 0 ms tolerance. */
  readonly source: CaptionTimingReport;
  readonly translated: CaptionTimingReport;
  readonly parseErrors: readonly string[];
}

export interface TimedCaptionsResult {
  readonly tracks: TranslatedCaptionTracks;
  readonly media: { readonly fileName: string; readonly durationMs: number; readonly sampleRate: number };
  readonly exports: TimedCaptionExports;
  readonly roundTrip: TimedCaptionRoundTrip;
  /** Segment ids whose translation call failed; they surface as `missing_translation` issues. */
  readonly failedTranslationSegmentIds: readonly string[];
}

function roundTripFor(track: readonly TimedCaptionSourceSegment[], vtt: string): {
  report: CaptionTimingReport;
  errors: readonly string[];
} {
  const parsed = parseCaptionVtt(vtt);
  return { report: captionTimingReport(track, parsed.segments, 0), errors: parsed.errors };
}

export async function produceTimedCaptions(options: {
  media: { fileName: string; wav: Uint8Array };
  sourceLanguage: string;
  targetLanguage: string;
  supportedTargetLanguages: readonly string[];
  transcribe: TimedCaptionTranscribe;
  translate: TimedCaptionTranslate;
  targetLanguageChanges?: readonly TimedCaptionLanguageChange[];
  /**
   * Mid-stream changes named by caption position rather than id (the app's "from caption n"),
   * resolved once the captions exist; used instead of `targetLanguageChanges` when given.
   */
  resolveTargetLanguageChanges?: (segments: readonly TimedCaptionSourceSegment[]) => readonly TimedCaptionLanguageChange[];
  glossary?: readonly string[];
  signal?: AbortSignal;
}): Promise<TimedCaptionsResult> {
  let durationMs: number;
  let sampleRate: number;
  try {
    const pcm = parsePcm16Wav(options.media.wav);
    durationMs = Math.round(pcmDurationMs(pcm));
    sampleRate = pcm.sampleRate;
  } catch {
    throw new TimedCaptionsError(
      "invalid_media",
      `Media file ${options.media.fileName} is not a PCM WAV file; only PCM WAV intake is supported.`,
    );
  }

  const transcribed = await options.transcribe({
    wav: options.media.wav,
    sourceLanguage: options.sourceLanguage,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const sourceSegments: TimedCaptionSourceSegment[] = transcribed.map((segment) => ({
    id: segment.id,
    startMs: Math.round(segment.startMs),
    endMs: Math.round(segment.endMs),
    text: segment.text,
  }));
  const outside = sourceSegments.filter(
    (segment) => segment.startMs < 0 || segment.endMs > durationMs,
  );
  if (outside.length > 0) {
    throw new TimedCaptionsError(
      "outside_clip",
      `Transcription segments ${outside.map((segment) => segment.id).join(", ")} lie outside the ${durationMs} ms media file.`,
    );
  }

  const targetLanguageChanges = options.resolveTargetLanguageChanges
    ? options.resolveTargetLanguageChanges(sourceSegments)
    : options.targetLanguageChanges;
  // Resolve each segment's target language (same walk as the shared track builder) so an
  // unsupported target spends no translation call.
  const changes = new Map<string, string>();
  for (const change of targetLanguageChanges ?? []) changes.set(change.atSegmentId, change.targetLanguage);
  let currentTarget = options.targetLanguage;
  const targetBySegment = new Map<string, string>();
  for (const segment of sourceSegments) {
    const changed = changes.get(segment.id);
    if (changed !== undefined) currentTarget = changed;
    targetBySegment.set(segment.id, currentTarget);
  }

  const translations: TimedCaptionTranslation[] = [];
  const failedTranslationSegmentIds: string[] = [];
  for (const segment of sourceSegments) {
    if (options.signal?.aborted) throw new DOMException("Caption production cancelled.", "AbortError");
    const targetLanguage = targetBySegment.get(segment.id) ?? options.targetLanguage;
    if (!captionLanguageSupported(targetLanguage, options.supportedTargetLanguages)) continue;
    const started = performance.now();
    try {
      const text = await options.translate({
        segmentId: segment.id,
        text: segment.text,
        sourceLanguage: options.sourceLanguage,
        targetLanguage,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      translations.push({
        segmentId: segment.id,
        text,
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
      });
    } catch {
      failedTranslationSegmentIds.push(segment.id);
    }
  }

  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations,
    sourceLanguage: options.sourceLanguage,
    targetLanguage: options.targetLanguage,
    supportedTargetLanguages: options.supportedTargetLanguages,
    ...(targetLanguageChanges ? { targetLanguageChanges } : {}),
    ...(options.glossary ? { glossary: options.glossary } : {}),
  });
  const exports: TimedCaptionExports = {
    sourceSrt: formatCaptionSrt(tracks.sourceTrack),
    sourceVtt: formatCaptionVtt(tracks.sourceTrack),
    translatedSrt: formatCaptionSrt(tracks.translatedTrack),
    translatedVtt: formatCaptionVtt(tracks.translatedTrack),
  };
  const sourceRoundTrip = roundTripFor(tracks.sourceTrack, exports.sourceVtt);
  const translatedRoundTrip = roundTripFor(tracks.translatedTrack, exports.translatedVtt);
  return {
    tracks,
    media: { fileName: options.media.fileName, durationMs, sampleRate },
    exports,
    roundTrip: {
      source: sourceRoundTrip.report,
      translated: translatedRoundTrip.report,
      parseErrors: [...sourceRoundTrip.errors, ...translatedRoundTrip.errors],
    },
    failedTranslationSegmentIds,
  };
}
