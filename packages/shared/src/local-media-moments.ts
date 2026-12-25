// Audio and video moments (specs/local-file-search.md, "Audio and video moments", ledger row 1979):
// where inside a video or podcast a text query matches. A query is compared with spoken-segment
// text and with video frames in one shared CLIP embedding space, and with the exact spoken words.
// Pure: no I/O and no model here.
import {
  LOCAL_SEARCH_MAX_MOMENTS,
  LOCAL_SEARCH_MEANING_THRESHOLD,
  LOCAL_SEARCH_SEGMENT_THRESHOLD,
  cosineSimilarity,
  type LocalSearchMoment,
} from "./local-file-search.js";

/** One timed span of speech, with its words and — once the meaning model ran — the text vector. */
export interface MediaSegment {
  /** Start of the span, seconds from the start of the file. */
  s: number;
  /** End of the span. */
  e: number;
  /** The spoken words, already cut to the segment text bound. */
  text: string;
  /** The CLIP text vector of `text`; absent until the segment is embedded. */
  v?: number[];
}

/** One sampled video frame with its CLIP image vector. */
export interface MediaFrame {
  /** Frame time, seconds from the start of the file. */
  t: number;
  v: number[];
}

export interface MediaMomentsRequest {
  query: string;
  /** The query's CLIP text vector; without it only exact strings match. */
  queryVector?: ArrayLike<number>;
  frames?: readonly MediaFrame[];
  segments?: readonly MediaSegment[];
}

/** Reciprocal-rank fusion: a candidate at rank r (1-based) scores 1 / (k + r). */
export const MEDIA_MOMENTS_RRF_K = 60;

/**
 * The moments of one video or podcast that match a text query, best first: exact transcript hits
 * (a case-insensitive substring of the spoken words, earliest first) always rank above fused
 * meaning moments. Meaning ranks frames and segments separately — image-to-text and text-to-text
 * cosines are not on one scale — and fuses the two rankings by reciprocal rank, so the best frame
 * and the best segment are comparable. At most `LOCAL_SEARCH_MAX_MOMENTS` moments.
 */
export function findMediaMoments(request: MediaMomentsRequest): LocalSearchMoment[] {
  const query = request.query.trim().toLowerCase();
  const moments: LocalSearchMoment[] = [];
  if (query) {
    for (const segment of request.segments ?? []) {
      if (!segment.text.toLowerCase().includes(query)) continue;
      moments.push({ timeSeconds: segment.s, endSeconds: segment.e, source: "transcript", matchedBy: ["text"], text: segment.text });
    }
    moments.sort((left, right) => left.timeSeconds - right.timeSeconds);
  }
  if (request.queryVector) {
    const fused: Array<{ moment: LocalSearchMoment; score: number }> = [];
    const rankedFrames = (request.frames ?? [])
      .map((frame) => ({ frame, score: cosineSimilarity(request.queryVector!, frame.v) }))
      .filter(({ score }) => score >= LOCAL_SEARCH_MEANING_THRESHOLD)
      .sort((left, right) => right.score - left.score);
    rankedFrames.forEach(({ frame }, index) => {
      fused.push({ moment: { timeSeconds: frame.t, source: "frame", matchedBy: ["meaning"] }, score: 1 / (MEDIA_MOMENTS_RRF_K + index + 1) });
    });
    const rankedSegments = (request.segments ?? [])
      .map((segment) => ({ segment, score: segment.v ? cosineSimilarity(request.queryVector!, segment.v) : -1 }))
      .filter(({ score }) => score >= LOCAL_SEARCH_SEGMENT_THRESHOLD)
      .sort((left, right) => right.score - left.score);
    rankedSegments.forEach(({ segment }, index) => {
      const exact = moments.find((moment) => moment.source === "transcript" && moment.timeSeconds === segment.s);
      if (exact) {
        // The same spoken span matched its words and its meaning: one moment, both ways.
        if (!exact.matchedBy.includes("meaning")) exact.matchedBy.push("meaning");
        return;
      }
      fused.push({ moment: { timeSeconds: segment.s, endSeconds: segment.e, source: "transcript", matchedBy: ["meaning"], text: segment.text }, score: 1 / (MEDIA_MOMENTS_RRF_K + index + 1) });
    });
    fused.sort((left, right) => right.score - left.score || left.moment.timeSeconds - right.moment.timeSeconds);
    moments.push(...fused.map(({ moment }) => moment));
  }
  return moments.slice(0, LOCAL_SEARCH_MAX_MOMENTS);
}
