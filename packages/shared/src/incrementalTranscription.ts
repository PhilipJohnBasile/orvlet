/**
 * Incremental transcription sessions (specs/incremental-transcription-session.md): ordered,
 * bounded aggregation of the chunks an existing streaming recognizer already emitted. Pure:
 * no audio, no recognition, no estimated times. A chunk's text is the whole text of the
 * current segment so far, so a later chunk replaces the earlier partial; a final chunk
 * closes the segment.
 */
import { VOICE_TRANSCRIPT_MAX_CHARS } from "./voiceInput.js";

export const INCREMENTAL_TRANSCRIPTION_DEFAULT_MAX_BUFFERED_CHUNKS = 8;
export const INCREMENTAL_TRANSCRIPTION_DEFAULT_MAX_SEGMENTS = 200;
/** Word ranges one chunk may carry (the helper's transcript events stay well below this). */
export const INCREMENTAL_TRANSCRIPTION_MAX_WORDS = 2_048;

export interface IncrementalTranscriptionWord {
  text: string;
  /** Seconds on the caller's audio timeline, or null when the recognizer gave no range. */
  startSec: number | null;
  endSec: number | null;
}

export interface IncrementalTranscriptionChunk {
  /** Per-session chunk sequence, starting at 0 and increasing by 1. */
  seq: number;
  /** The whole text of the current segment so far. */
  text: string;
  /** Closes the current segment with this text. */
  final?: boolean;
  /** The segment's speech times on the caller's timeline, carried exactly as supplied. */
  startedAtMs?: number;
  endedAtMs?: number;
  words?: readonly IncrementalTranscriptionWord[];
}

export interface IncrementalTranscriptionSegment {
  index: number;
  text: string;
  /** Only from the segment's own supplied times or timed words; null when neither exists. */
  startMs: number | null;
  endMs: number | null;
  words: readonly IncrementalTranscriptionWord[];
}

export interface IncrementalTranscriptionSession {
  nextSeq: number;
  buffered: readonly IncrementalTranscriptionChunk[];
  /** Text of the still-open segment (the live partial). */
  partialText: string;
  partialWords: readonly IncrementalTranscriptionWord[];
  partialStartedAtMs: number | null;
  segments: readonly IncrementalTranscriptionSegment[];
  /** Finalized segments dropped by the retention cap; retention is never silent. */
  droppedSegments: number;
  maxBufferedChunks: number;
  maxSegments: number;
}

export type IncrementalTranscriptionAdmission =
  | { accepted: true; session: IncrementalTranscriptionSession }
  | {
      accepted: false;
      reason: "duplicate" | "backpressure" | "invalid";
      session: IncrementalTranscriptionSession;
    };

export interface FinalizedTranscription {
  text: string;
  segments: readonly IncrementalTranscriptionSegment[];
  /** Last timed segment end minus first timed segment start; null when nothing is timed. */
  durationMs: number | null;
  droppedSegments: number;
}

export function createIncrementalTranscriptionSession(options?: {
  maxBufferedChunks?: number;
  maxSegments?: number;
}): IncrementalTranscriptionSession {
  const maxBufferedChunks = boundOption(
    options?.maxBufferedChunks,
    INCREMENTAL_TRANSCRIPTION_DEFAULT_MAX_BUFFERED_CHUNKS,
  );
  const maxSegments = boundOption(
    options?.maxSegments,
    INCREMENTAL_TRANSCRIPTION_DEFAULT_MAX_SEGMENTS,
  );
  return {
    nextSeq: 0,
    buffered: [],
    partialText: "",
    partialWords: [],
    partialStartedAtMs: null,
    segments: [],
    droppedSegments: 0,
    maxBufferedChunks,
    maxSegments,
  };
}

function boundOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value >= 1 ? value : fallback;
}

function isValidChunk(chunk: IncrementalTranscriptionChunk): boolean {
  if (!Number.isInteger(chunk.seq) || chunk.seq < 0) return false;
  if (typeof chunk.text !== "string" || chunk.text.length > VOICE_TRANSCRIPT_MAX_CHARS)
    return false;
  for (const time of [chunk.startedAtMs, chunk.endedAtMs]) {
    if (time !== undefined && (!Number.isFinite(time) || time < 0)) return false;
  }
  if (
    chunk.startedAtMs !== undefined &&
    chunk.endedAtMs !== undefined &&
    chunk.endedAtMs < chunk.startedAtMs
  ) {
    return false;
  }
  if (chunk.words !== undefined) {
    if (chunk.words.length > INCREMENTAL_TRANSCRIPTION_MAX_WORDS) return false;
    for (const word of chunk.words) {
      if (typeof word.text !== "string" || word.text.length > VOICE_TRANSCRIPT_MAX_CHARS)
        return false;
      for (const time of [word.startSec, word.endSec]) {
        if (time !== null && (!Number.isFinite(time) || time < 0)) return false;
      }
      if (word.startSec !== null && word.endSec !== null && word.endSec < word.startSec)
        return false;
    }
  }
  return true;
}

/** Applies one in-order chunk: replaces the partial segment, and closes it when final. */
function applyChunk(
  session: IncrementalTranscriptionSession,
  chunk: IncrementalTranscriptionChunk,
): IncrementalTranscriptionSession {
  const startedAtMs = chunk.startedAtMs ?? session.partialStartedAtMs;
  const words = chunk.words ?? session.partialWords;
  const advanced: IncrementalTranscriptionSession = {
    ...session,
    nextSeq: session.nextSeq + 1,
    partialText: chunk.text,
    partialWords: words,
    partialStartedAtMs: startedAtMs,
  };
  if (chunk.final !== true) return advanced;
  const segment: IncrementalTranscriptionSegment = {
    index: session.segments.length + session.droppedSegments,
    text: chunk.text,
    startMs: startedAtMs ?? firstTimedWordMs(words, "start"),
    endMs: chunk.endedAtMs ?? lastTimedWordMs(words),
    words,
  };
  const kept = [...session.segments, segment];
  const dropped = Math.max(0, kept.length - session.maxSegments);
  return {
    ...advanced,
    partialText: "",
    partialWords: [],
    partialStartedAtMs: null,
    segments: dropped > 0 ? kept.slice(dropped) : kept,
    droppedSegments: session.droppedSegments + dropped,
  };
}

function firstTimedWordMs(
  words: readonly IncrementalTranscriptionWord[],
  edge: "start",
): number | null {
  for (const word of words) {
    const value = edge === "start" ? word.startSec : word.endSec;
    if (value !== null) return Math.round(value * 1_000);
  }
  return null;
}

function lastTimedWordMs(words: readonly IncrementalTranscriptionWord[]): number | null {
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const value = words[index]!.endSec;
    if (value !== null) return Math.round(value * 1_000);
  }
  return null;
}

/**
 * Admits one chunk in sequence order. A future chunk is buffered within the session's bound
 * and applied once its predecessors arrive; beyond the bound it is rejected (`backpressure`)
 * and the session is returned unchanged, as for a duplicate or invalid chunk.
 */
export function admitTranscriptionChunk(
  session: IncrementalTranscriptionSession,
  chunk: IncrementalTranscriptionChunk,
): IncrementalTranscriptionAdmission {
  if (!isValidChunk(chunk)) return { accepted: false, reason: "invalid", session };
  if (chunk.seq < session.nextSeq || session.buffered.some((held) => held.seq === chunk.seq)) {
    return { accepted: false, reason: "duplicate", session };
  }
  if (chunk.seq > session.nextSeq) {
    if (session.buffered.length >= session.maxBufferedChunks) {
      return { accepted: false, reason: "backpressure", session };
    }
    return { accepted: true, session: { ...session, buffered: [...session.buffered, chunk] } };
  }
  let current = applyChunk(session, chunk);
  for (;;) {
    const next = current.buffered.find((held) => held.seq === current.nextSeq);
    if (!next) break;
    current = applyChunk(
      { ...current, buffered: current.buffered.filter((held) => held.seq !== next.seq) },
      next,
    );
  }
  return { accepted: true, session: current };
}

/** The deterministic final result: finalized segment texts joined with one space. */
export function finalizeTranscriptionSession(
  session: IncrementalTranscriptionSession,
  options?: { includePartial?: boolean },
): FinalizedTranscription {
  const texts = session.segments.map((segment) => segment.text.trim()).filter(Boolean);
  if (options?.includePartial === true && session.partialText.trim())
    texts.push(session.partialText.trim());
  const timed = session.segments.filter(
    (segment): segment is IncrementalTranscriptionSegment & { startMs: number; endMs: number } =>
      segment.startMs !== null && segment.endMs !== null,
  );
  return {
    text: texts.join(" "),
    segments: session.segments,
    durationMs: timed.length > 0 ? timed[timed.length - 1]!.endMs - timed[0]!.startMs : null,
    droppedSegments: session.droppedSegments,
  };
}

function cueTime(offsetMs: number, separator: "," | "."): string {
  const total = Math.max(0, Math.round(offsetMs));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1_000);
  const millis = total % 1_000;
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(hours)}:${two(minutes)}:${two(seconds)}${separator}${String(millis).padStart(3, "0")}`;
}

/** Timed segments as cues offset from the first timed segment; untimed segments are omitted. */
function timedCues(
  result: FinalizedTranscription,
): { startMs: number; endMs: number; text: string }[] {
  const timed = result.segments.filter(
    (segment): segment is IncrementalTranscriptionSegment & { startMs: number; endMs: number } =>
      segment.startMs !== null && segment.endMs !== null && segment.text.trim().length > 0,
  );
  if (timed.length === 0) return [];
  const origin = timed[0]!.startMs;
  return timed.map((segment) => ({
    startMs: segment.startMs - origin,
    endMs: Math.max(segment.startMs - origin, segment.endMs - origin),
    text: segment.text.trim(),
  }));
}

export function formatTranscriptionSrt(result: FinalizedTranscription): string {
  return timedCues(result)
    .map(
      (cue, index) =>
        `${index + 1}\n${cueTime(cue.startMs, ",")} --> ${cueTime(cue.endMs, ",")}\n${cue.text}\n`,
    )
    .join("\n");
}

export function formatTranscriptionVtt(result: FinalizedTranscription): string {
  const cues = timedCues(result).map(
    (cue) => `${cueTime(cue.startMs, ".")} --> ${cueTime(cue.endMs, ".")}\n${cue.text}\n`,
  );
  return ["WEBVTT\n", ...cues].join("\n");
}
