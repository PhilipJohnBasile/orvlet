/**
 * Timed source and translated caption tracks (specs/timed-translated-captions.md, row 1492).
 * Pure: callers own transcription, translation and latency measurement; this module builds the
 * track pair from their results, or reports exactly why a segment cannot be shown as translated.
 * Nothing is translated, re-timed or measured here.
 */

export interface TimedCaptionSourceSegment {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface TimedCaptionTranslation {
  readonly segmentId: string;
  readonly text: string;
  /** Caller-measured end-to-end latency of this segment's translation, when measured. */
  readonly latencyMs?: number;
}

export interface TimedCaptionLanguageChange {
  /** The first segment the new target language applies to. */
  readonly atSegmentId: string;
  readonly targetLanguage: string;
}

export interface TranslatedCaptionSegment extends TimedCaptionSourceSegment {
  readonly sourceSegmentId: string;
  readonly targetLanguage: string;
  readonly latencyMs?: number;
}

export type TimedCaptionIssueCode =
  | "bad_span"
  | "missing_translation"
  | "duplicate_translation"
  | "unsupported_language"
  | "glossary_term_missing"
  | "number_changed";

export interface TimedCaptionIssue {
  readonly segmentId: string;
  readonly code: TimedCaptionIssueCode;
  readonly message: string;
}

export interface TimedCaptionLanguageRange {
  readonly targetLanguage: string;
  /** The first segment of this range, or null for the opening range. */
  readonly fromSegmentId: string | null;
}

export type TranslatedCaptionTrackState = "ready" | "partial" | "unsupported-language";

export interface TranslatedCaptionTracks {
  readonly state: TranslatedCaptionTrackState;
  readonly sourceLanguage: string;
  readonly sourceTrack: readonly TimedCaptionSourceSegment[];
  readonly translatedTrack: readonly TranslatedCaptionSegment[];
  readonly issues: readonly TimedCaptionIssue[];
  readonly languageRanges: readonly TimedCaptionLanguageRange[];
}

export interface BuildTranslatedCaptionTrackInput {
  readonly sourceSegments: readonly TimedCaptionSourceSegment[];
  readonly translations: readonly TimedCaptionTranslation[];
  readonly sourceLanguage: string;
  readonly targetLanguage: string;
  /** Target tags the caller's chosen route can actually translate into. */
  readonly supportedTargetLanguages: readonly string[];
  readonly targetLanguageChanges?: readonly TimedCaptionLanguageChange[];
  /** Names and terms that must survive translation verbatim (case-sensitive). */
  readonly glossary?: readonly string[];
}

/** The primary language subtag, lower-cased: `fr-CA` -> `fr`. */
function primarySubtag(tag: string): string {
  return tag.trim().toLowerCase().split("-")[0] ?? "";
}

/** Whether `tag` is among the caller's supported targets, by primary subtag (`fr-CA` matches `fr`). */
export function captionLanguageSupported(tag: string, supportedTargetLanguages: readonly string[]): boolean {
  const wanted = primarySubtag(tag);
  return wanted.length > 0 && supportedTargetLanguages.some((supported) => primarySubtag(supported) === wanted);
}

function digitRuns(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)*/gu) ?? [];
}

/** Builds the source/translated track pair; see the spec for the failure semantics. */
export function buildTranslatedCaptionTrack(
  input: BuildTranslatedCaptionTrackInput,
): TranslatedCaptionTracks {
  const issues: TimedCaptionIssue[] = [];
  const supported = new Set(input.supportedTargetLanguages.map(primarySubtag).filter(Boolean));
  const glossary = [...new Set((input.glossary ?? []).map((term) => term.trim()).filter(Boolean))];

  const translationBySegment = new Map<string, TimedCaptionTranslation>();
  for (const translation of input.translations) {
    if (translationBySegment.has(translation.segmentId)) {
      issues.push({
        segmentId: translation.segmentId,
        code: "duplicate_translation",
        message: `Segment ${translation.segmentId} was translated twice; the first translation stands.`,
      });
      continue;
    }
    translationBySegment.set(translation.segmentId, translation);
  }

  // Resolve the target language of every segment, honouring mid-stream changes in order.
  const changes = new Map<string, string>();
  for (const change of input.targetLanguageChanges ?? [])
    changes.set(change.atSegmentId, change.targetLanguage);
  const languageRanges: TimedCaptionLanguageRange[] = [
    { targetLanguage: input.targetLanguage, fromSegmentId: null },
  ];
  let currentTarget = input.targetLanguage;
  const targetBySegment = new Map<string, string>();
  for (const segment of input.sourceSegments) {
    const changed = changes.get(segment.id);
    if (changed !== undefined && changed !== currentTarget) {
      currentTarget = changed;
      languageRanges.push({ targetLanguage: changed, fromSegmentId: segment.id });
    }
    targetBySegment.set(segment.id, currentTarget);
  }

  const sourceTrack: TimedCaptionSourceSegment[] = [];
  const translatedTrack: TranslatedCaptionSegment[] = [];
  let unsupportedSegments = 0;
  for (const segment of input.sourceSegments) {
    if (
      !Number.isFinite(segment.startMs) ||
      !Number.isFinite(segment.endMs) ||
      segment.endMs <= segment.startMs
    ) {
      issues.push({
        segmentId: segment.id,
        code: "bad_span",
        message: `Segment ${segment.id} must end after it starts (${segment.startMs}–${segment.endMs} ms).`,
      });
      continue;
    }
    sourceTrack.push(segment);
    const targetLanguage = targetBySegment.get(segment.id) ?? input.targetLanguage;
    if (!supported.has(primarySubtag(targetLanguage))) {
      unsupportedSegments += 1;
      issues.push({
        segmentId: segment.id,
        code: "unsupported_language",
        message: `The chosen route cannot translate into ${targetLanguage}; segment ${segment.id} stays source-language only.`,
      });
      continue;
    }
    const translation = translationBySegment.get(segment.id);
    if (!translation || translation.text.trim().length === 0) {
      issues.push({
        segmentId: segment.id,
        code: "missing_translation",
        message: `Segment ${segment.id} has no ${targetLanguage} translation.`,
      });
      continue;
    }
    const missingTerm = glossary.find(
      (term) => segment.text.includes(term) && !translation.text.includes(term),
    );
    if (missingTerm !== undefined) {
      issues.push({
        segmentId: segment.id,
        code: "glossary_term_missing",
        message: `The ${targetLanguage} translation of segment ${segment.id} dropped the glossary term "${missingTerm}".`,
      });
      continue;
    }
    const changedNumber = digitRuns(segment.text).find(
      (digits) => !translation.text.includes(digits),
    );
    if (changedNumber !== undefined) {
      issues.push({
        segmentId: segment.id,
        code: "number_changed",
        message: `The ${targetLanguage} translation of segment ${segment.id} does not keep the number ${changedNumber}.`,
      });
      continue;
    }
    translatedTrack.push({
      id: segment.id,
      sourceSegmentId: segment.id,
      startMs: segment.startMs,
      endMs: segment.endMs,
      text: translation.text,
      targetLanguage,
      ...(translation.latencyMs !== undefined ? { latencyMs: translation.latencyMs } : {}),
    });
  }

  const state: TranslatedCaptionTrackState =
    translatedTrack.length === 0 &&
    unsupportedSegments > 0 &&
    unsupportedSegments === sourceTrack.length
      ? "unsupported-language"
      : translatedTrack.length === sourceTrack.length && issues.length === 0
        ? "ready"
        : "partial";
  return {
    state,
    sourceLanguage: input.sourceLanguage,
    sourceTrack,
    translatedTrack,
    issues,
    languageRanges,
  };
}

export interface CaptionTimingSegmentReport {
  readonly segmentId: string;
  readonly withinTolerance: boolean;
  /** Worst absolute bound offset in ms, or null when the segment is missing on either side. */
  readonly worstOffsetMs: number | null;
}

export interface CaptionTimingReport {
  readonly toleranceMs: number;
  readonly segments: readonly CaptionTimingSegmentReport[];
  readonly allWithinTolerance: boolean;
}

/**
 * Compares an actual caption track against a reference, segment by segment (matched by id): a
 * segment is within tolerance when both bounds are within `toleranceMs` of the reference.
 */
export function captionTimingReport(
  reference: readonly TimedCaptionSourceSegment[],
  actual: readonly TimedCaptionSourceSegment[],
  toleranceMs: number,
): CaptionTimingReport {
  const actualById = new Map(actual.map((segment) => [segment.id, segment]));
  const segments = reference.map((expected) => {
    const found = actualById.get(expected.id);
    if (!found) return { segmentId: expected.id, withinTolerance: false, worstOffsetMs: null };
    const worstOffsetMs = Math.max(
      Math.abs(found.startMs - expected.startMs),
      Math.abs(found.endMs - expected.endMs),
    );
    return { segmentId: expected.id, withinTolerance: worstOffsetMs <= toleranceMs, worstOffsetMs };
  });
  return {
    toleranceMs,
    segments,
    allWithinTolerance: segments.length > 0 && segments.every((segment) => segment.withinTolerance),
  };
}

// ----------------------------------------------------------------------------------------------------
// SRT / WebVTT export and reload (spec: "Export format"). Millisecond precision; integer-ms
// tracks round-trip exactly. WebVTT cue identifiers carry segment ids; SRT assigns cue-N ids.

function cueTime(offsetMs: number, separator: "," | "."): string {
  const total = Math.max(0, Math.round(offsetMs));
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(Math.floor(total / 3_600_000))}:${two(Math.floor(total / 60_000) % 60)}:${two(Math.floor(total / 1_000) % 60)}${separator}${String(total % 1_000).padStart(3, "0")}`;
}

function cueText(text: string): string {
  return text.replace(/\s*\r?\n\s*/gu, " ").trim();
}

function escapeVttText(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function unescapeVttText(text: string): string {
  return text.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&");
}

/** One track as an SRT file: numbered cues, `HH:MM:SS,mmm` timings, single-line text. */
export function formatCaptionSrt(segments: readonly TimedCaptionSourceSegment[]): string {
  if (segments.length === 0) return "";
  return `${segments
    .map(
      (segment, index) =>
        `${index + 1}\n${cueTime(segment.startMs, ",")} --> ${cueTime(segment.endMs, ",")}\n${cueText(segment.text)}`,
    )
    .join("\n\n")}\n`;
}

/** One track as a WebVTT file. The cue identifier is the segment id when it is a single token. */
export function formatCaptionVtt(segments: readonly TimedCaptionSourceSegment[]): string {
  const cues = segments.map((segment) => {
    const id = /^[^\s]+$/u.test(segment.id) && !segment.id.includes("-->") ? `${segment.id}\n` : "";
    return `${id}${cueTime(segment.startMs, ".")} --> ${cueTime(segment.endMs, ".")}\n${escapeVttText(cueText(segment.text))}`;
  });
  return cues.length === 0 ? "WEBVTT\n" : `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export interface ParsedCaptionTrack {
  readonly segments: readonly TimedCaptionSourceSegment[];
  /** One entry per malformed block; parsing never throws on user data. */
  readonly errors: readonly string[];
}

const TIMING_LINE =
  /^(\d{2,}):(\d{2}):(\d{2})[.,](\d{3})\s+-->\s+(\d{2,}):(\d{2}):(\d{2})[.,](\d{3})(?:\s+.*)?$/u;

function timingMs(hours: string, minutes: string, seconds: string, millis: string): number {
  return Number(hours) * 3_600_000 + Number(minutes) * 60_000 + Number(seconds) * 1_000 + Number(millis);
}

function parseCueBlocks(blocks: readonly string[], format: "srt" | "vtt"): ParsedCaptionTrack {
  const segments: TimedCaptionSourceSegment[] = [];
  const errors: string[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((line) => line.trim());
    const timingIndex = lines.findIndex((line) => TIMING_LINE.test(line));
    if (timingIndex === -1) {
      errors.push(`Caption block without a timing line: ${lines[0] ?? ""}`.slice(0, 120));
      continue;
    }
    const match = TIMING_LINE.exec(lines[timingIndex]!)!;
    const startMs = timingMs(match[1]!, match[2]!, match[3]!, match[4]!);
    const endMs = timingMs(match[5]!, match[6]!, match[7]!, match[8]!);
    const rawText = lines.slice(timingIndex + 1).join(" ").trim();
    const text = format === "vtt" ? unescapeVttText(rawText) : rawText;
    if (endMs <= startMs || text.length === 0) {
      errors.push(`Caption cue ${segments.length + 1} has an empty span or no text (${startMs}–${endMs} ms).`);
      continue;
    }
    // SRT: the line before the timing is the numeric index. WebVTT: it is the cue identifier.
    const before = timingIndex > 0 ? lines[timingIndex - 1]! : "";
    const id =
      format === "vtt" && before.length > 0 && !/^\d+$/u.test(before) ? before : `cue-${segments.length + 1}`;
    segments.push({ id, startMs, endMs, text });
  }
  return { segments, errors };
}

/** Reads an SRT file back. Ids are `cue-1`, `cue-2`, … in cue order; timings and text survive. */
export function parseCaptionSrt(content: string): ParsedCaptionTrack {
  const blocks = content
    .replace(/\r\n?/gu, "\n")
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter(Boolean);
  return parseCueBlocks(blocks, "srt");
}

/** Reads a WebVTT file back. Cue identifiers restore segment ids; the header is required. */
export function parseCaptionVtt(content: string): ParsedCaptionTrack {
  const normalized = content.replace(/\r\n?/gu, "\n").trim();
  if (!/^WEBVTT(?:[ \t].*)?$/mu.test(normalized.split("\n")[0] ?? "")) {
    return { segments: [], errors: ["WebVTT content must start with the WEBVTT header."] };
  }
  const blocks = normalized
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter((block) => block.length > 0 && !block.startsWith("WEBVTT") && !block.startsWith("NOTE"));
  return parseCueBlocks(blocks, "vtt");
}
