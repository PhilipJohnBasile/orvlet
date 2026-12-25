// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Timed-captions responses of the audio studio (specs/timed-translated-captions.md, "In the app", row 1492). */
import type {
  TimedCaptionIssue,
  TimedCaptionLanguageRange,
  TimedCaptionSourceSegment,
  TranslatedCaptionSegment,
  TranslatedCaptionTrackState,
} from "./timed-captions.js";

/** A timed-captions folder in the list (row 1492). */
export interface CaptionsSummary {
  id: string;
  title: string;
  createdAt: string;
  state: TranslatedCaptionTrackState;
  sourceLanguage: string;
  targetLanguage: string;
  captions: number;
}

/** One timed-captions folder as read back from disk (row 1492). */
export interface CaptionsDetail {
  kind: "captions-detail";
  captions: {
    id: string;
    title: string;
    createdAt: string;
    dir: string;
    source: { fileName: string; bytes: number; sha256: string; intake: "wav" | "ffmpeg" | "afconvert"; durationMs: number };
    sourceLanguage: string;
    targetLanguage: string;
    change?: { fromCaption: number; targetLanguage: string };
    glossary: string[];
    /** `<provider>/<model>` that translated. */
    model: string;
    /** The languages the translation route declares. */
    supportedTargetLanguages: string[];
  };
  state: TranslatedCaptionTrackState;
  sourceTrack: TimedCaptionSourceSegment[];
  translatedTrack: TranslatedCaptionSegment[];
  issues: TimedCaptionIssue[];
  languageRanges: TimedCaptionLanguageRange[];
  /** Export/reload drift measured by reading the WebVTT files back (0 ms expected). */
  drift: { sourceWorstMs: number | null; translatedWorstMs: number | null; allWithinZero: boolean; parseErrors: number };
  files: { manifest: string; sourceSrt: string; sourceVtt: string; translatedSrt: string; translatedVtt: string };
}
