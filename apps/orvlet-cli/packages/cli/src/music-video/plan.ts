// Shot planning (specs/music-video-assembly.md "Timing rules"). Pure: analysis + lyrics in, shots out.
import type { LyricLine } from "./lyrics.js";

export type ShotBoundary = "start" | "lyric" | "beat" | "time";
export type ShotAlignment = "beat" | "lyric" | "unaligned";

export interface PlannedShot {
  readonly id: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly boundary: ShotBoundary;
  readonly alignment: ShotAlignment;
  readonly lyricLineIds: readonly string[];
}

export interface PlanInput {
  readonly durationSec: number;
  readonly beats: readonly number[];
  readonly tempoBpm: number;
  readonly reliable: boolean;
  readonly lyrics: { readonly timing: "timed" | "aligned" | "estimated" | "none"; readonly lines: readonly LyricLine[] };
  readonly shotBeats?: number;
  readonly minShotSec?: number;
  readonly maxShotSec?: number;
}

export const DEFAULT_MIN_SHOT_SEC = 1.5;
export const DEFAULT_MAX_SHOT_SEC = 12;
const FALLBACK_TARGET_SEC = 4;

const round = (value: number): number => Number(value.toFixed(3));

export function shotId(index: number): string {
  return `s${String(index + 1).padStart(2, "0")}`;
}

export function planShots(input: PlanInput): PlannedShot[] {
  const min = input.minShotSec ?? DEFAULT_MIN_SHOT_SEC;
  const max = input.maxShotSec ?? DEFAULT_MAX_SHOT_SEC;
  if (!(min > 0) || !(max >= min * 2)) throw new Error("--max-shot must be at least twice --min-shot.");
  if (input.durationSec < min) throw new Error(`Audio is shorter than the minimum shot length (${min} s).`);
  const beatsUsable = input.reliable && input.beats.length >= 4 && input.tempoBpm > 0;
  const target = beatsUsable
    ? Math.min(max, Math.max(min, ((input.shotBeats ?? 8) * 60) / input.tempoBpm))
    : Math.min(max, Math.max(min, FALLBACK_TARGET_SEC));
  const lyricStarts = input.lyrics.timing === "timed" || input.lyrics.timing === "aligned" ? input.lyrics.lines.map((line) => line.startSec) : [];
  const starts: { at: number; boundary: ShotBoundary }[] = [{ at: 0, boundary: "start" }];
  let cursor = 0;
  while (input.durationSec - cursor > max) {
    const lo = cursor + min;
    const hi = Math.min(cursor + max, input.durationSec - min);
    const desired = cursor + target;
    const pick = (values: readonly number[]): number | undefined =>
      values.filter((v) => v >= lo && v <= hi).sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0];
    const lyric = pick(lyricStarts);
    const beat = beatsUsable ? pick(input.beats) : undefined;
    let at: number;
    let boundary: ShotBoundary;
    if (lyric !== undefined && (beat === undefined || Math.abs(lyric - desired) <= max / 2)) {
      at = lyric;
      boundary = "lyric";
    } else if (beat !== undefined) {
      at = beat;
      boundary = "beat";
    } else {
      at = Math.min(hi, Math.max(lo, desired));
      boundary = "time";
    }
    at = round(at);
    starts.push({ at, boundary });
    cursor = at;
  }
  return starts.map((entry, index) => {
    const endSec = index + 1 < starts.length ? (starts[index + 1] as { at: number }).at : round(input.durationSec);
    const alignment: ShotAlignment =
      entry.boundary === "lyric" ? "lyric" : entry.boundary === "beat" ? "beat" : entry.boundary === "start" && beatsUsable ? "beat" : "unaligned";
    const lyricLineIds = input.lyrics.lines
      .filter((line) => line.startSec < endSec && line.endSec > entry.at)
      .map((line) => line.id);
    return { id: shotId(index), startSec: entry.at, endSec, boundary: entry.boundary, alignment, lyricLineIds };
  });
}
