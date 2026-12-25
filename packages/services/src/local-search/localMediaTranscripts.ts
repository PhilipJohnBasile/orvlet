// Audio and video moments (specs/local-file-search.md, "Audio and video moments", ledger row 1979):
// the timed-speech port the Local Host injects, and the bounds that keep one file's transcript
// bounded in the index. The port may use any local speech model; nothing is uploaded.
import { LOCAL_SEARCH_MAX_SEGMENTS, LOCAL_SEARCH_MAX_TRANSCRIBE_SECONDS, LOCAL_SEARCH_SEGMENT_TEXT_CHARS } from "@orvlet/shared/local-file-search";
import type { MediaSegment } from "@orvlet/shared/local-media-moments";

/** Timed speech of one video or podcast: spans in seconds, empty when the file has no speech. */
export type LocalSearchTranscribePort = (path: string, signal?: AbortSignal) => Promise<{ segments: MediaSegment[] }>;

/** Segment texts per meaning-model call, so a long transcript becomes a few bounded requests. */
const EMBED_BATCH = 64;

/**
 * The transcript kept in the index, per file: sorted by start, with sane bounds, empty spans
 * dropped, text cut to the segment character bound, at most `LOCAL_SEARCH_MAX_SEGMENTS` spans and
 * nothing starting after the transcription limit. Pure.
 */
export function boundSegments(segments: readonly MediaSegment[]): MediaSegment[] {
  return segments
    .map((segment) => ({
      s: Math.max(0, Number.isFinite(segment.s) ? segment.s : 0),
      e: Math.max(0, Number.isFinite(segment.e) ? segment.e : 0),
      text: segment.text.trim().slice(0, LOCAL_SEARCH_SEGMENT_TEXT_CHARS),
    }))
    .filter((segment) => segment.text.length > 0 && segment.s < LOCAL_SEARCH_MAX_TRANSCRIBE_SECONDS)
    .map((segment) => ({ ...segment, e: Math.max(segment.e, segment.s) }))
    .sort((left, right) => left.s - right.s || left.e - right.e)
    .slice(0, LOCAL_SEARCH_MAX_SEGMENTS);
}

/**
 * Embeds every segment's text with the meaning model, in bounded batches, and returns the
 * segments with their vectors. Undefined only when the pass was aborted mid-embedding, so the
 * caller stops instead of storing half-embedded segments.
 */
export async function embedSegments(
  segments: readonly MediaSegment[],
  embed: (texts: string[]) => Promise<number[][]>,
  signal?: AbortSignal,
): Promise<MediaSegment[] | undefined> {
  const embedded: MediaSegment[] = segments.map((segment) => ({ ...segment }));
  for (let start = 0; start < embedded.length; start += EMBED_BATCH) {
    if (signal?.aborted) return undefined;
    const batch = embedded.slice(start, start + EMBED_BATCH);
    const vectors = await embed(batch.map((segment) => segment.text));
    if (vectors.length !== batch.length) throw new Error(`The meaning model answered ${vectors.length} vectors for ${batch.length} spoken segments.`);
    batch.forEach((segment, index) => {
      segment.v = vectors[index]!;
    });
  }
  return signal?.aborted ? undefined : embedded;
}

/**
 * Thrown by a transcribe port when no local speech route exists right now (no engine, no Whisper
 * folder chosen). It is not a failure of the file: the pass skips speech for it, stores no error
 * and no empty transcript, so the file is transcribed once a route exists.
 */
export class LocalSearchTranscribeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalSearchTranscribeUnavailableError";
  }
}
