/** Writes and reloads a timed-captions folder (specs/timed-translated-captions.md, row 1492). */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  captionTimingReport,
  parseCaptionVtt,
  type CaptionTimingReport,
  type TimedCaptionSourceSegment,
  type TranslatedCaptionSegment,
} from "@orvlet/shared/timed-captions";
import type { TimedCaptionsResult } from "./timedCaptionsService.js";

export interface TimedCaptionsManifest {
  readonly version: 1;
  readonly sourceLanguage: string;
  readonly state: TimedCaptionsResult["tracks"]["state"];
  readonly media: TimedCaptionsResult["media"];
  readonly sourceTrack: readonly TimedCaptionSourceSegment[];
  readonly translatedTrack: readonly TranslatedCaptionSegment[];
  readonly issues: TimedCaptionsResult["tracks"]["issues"];
  readonly languageRanges: TimedCaptionsResult["tracks"]["languageRanges"];
  readonly limits: readonly string[];
}

export interface TimedCaptionsExportFiles {
  readonly manifest: string;
  readonly sourceSrt: string;
  readonly sourceVtt: string;
  readonly translatedSrt: string;
  readonly translatedVtt: string;
}

const LIMITS: readonly string[] = [
  "Caption text and timings only; translated speech audio and listening review are not part of this export.",
  "Timings are the transcription's spans, copied unchanged to the translated track; translation never re-times.",
];

async function writeAtomic(path: string, data: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, data, "utf8");
  await rename(temporary, path);
}

/** Every file is written to a temporary name and renamed; the manifest is written last. */
export async function exportTimedCaptions(
  directory: string,
  result: TimedCaptionsResult,
): Promise<TimedCaptionsExportFiles> {
  await mkdir(directory, { recursive: true });
  const files: TimedCaptionsExportFiles = {
    manifest: join(directory, "captions.json"),
    sourceSrt: join(directory, "captions.source.srt"),
    sourceVtt: join(directory, "captions.source.vtt"),
    translatedSrt: join(directory, "captions.translated.srt"),
    translatedVtt: join(directory, "captions.translated.vtt"),
  };
  await writeAtomic(files.sourceSrt, result.exports.sourceSrt);
  await writeAtomic(files.sourceVtt, result.exports.sourceVtt);
  await writeAtomic(files.translatedSrt, result.exports.translatedSrt);
  await writeAtomic(files.translatedVtt, result.exports.translatedVtt);
  const manifest: TimedCaptionsManifest = {
    version: 1,
    sourceLanguage: result.tracks.sourceLanguage,
    state: result.tracks.state,
    media: result.media,
    sourceTrack: result.tracks.sourceTrack,
    translatedTrack: result.tracks.translatedTrack,
    issues: result.tracks.issues,
    languageRanges: result.tracks.languageRanges,
    limits: LIMITS,
  };
  await writeAtomic(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return files;
}

export interface LoadedTimedCaptions {
  readonly manifest: TimedCaptionsManifest;
  readonly sourceTrack: readonly TimedCaptionSourceSegment[];
  readonly translatedTrack: readonly TimedCaptionSourceSegment[];
  /** Manifest tracks vs the reloaded WebVTT tracks, at 0 ms tolerance. */
  readonly sourceTiming: CaptionTimingReport;
  readonly translatedTiming: CaptionTimingReport;
  readonly parseErrors: readonly string[];
}

/** Reads an exported folder back and measures whether the timings survived. */
export async function loadTimedCaptions(directory: string): Promise<LoadedTimedCaptions> {
  const manifest = JSON.parse(
    await readFile(join(directory, "captions.json"), "utf8"),
  ) as TimedCaptionsManifest;
  const source = parseCaptionVtt(await readFile(join(directory, "captions.source.vtt"), "utf8"));
  const translated = parseCaptionVtt(
    await readFile(join(directory, "captions.translated.vtt"), "utf8"),
  );
  return {
    manifest,
    sourceTrack: source.segments,
    translatedTrack: translated.segments,
    sourceTiming: captionTimingReport(manifest.sourceTrack, source.segments, 0),
    translatedTiming: captionTimingReport(manifest.translatedTrack, translated.segments, 0),
    parseErrors: [...source.errors, ...translated.errors],
  };
}
