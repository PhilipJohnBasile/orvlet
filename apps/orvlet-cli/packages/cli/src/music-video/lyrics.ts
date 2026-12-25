// Lyric parsing (specs/music-video-assembly.md). LRC and SRT carry timing; plain text does not and
// is spread over the track as an estimate, which the project records as `timing: "estimated"`.

export interface LyricLine {
  readonly id: string;
  readonly text: string;
  readonly startSec: number;
  readonly endSec: number;
}

export interface ParsedLyrics {
  readonly timing: "timed" | "aligned" | "estimated" | "none";
  readonly lines: readonly LyricLine[];
  readonly warnings: readonly string[];
}

const LRC_STAMP = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const SRT_TIME = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;

function fraction(text: string | undefined): number {
  return text === undefined ? 0 : Number(`0.${text}`);
}

function finish(raw: { text: string; start: number; end?: number }[], durationSec: number, timing: "timed" | "estimated"): ParsedLyrics {
  const warnings: string[] = [];
  const sorted = [...raw].sort((a, b) => a.start - b.start);
  const lines: LyricLine[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i] as { text: string; start: number; end?: number };
    if (entry.start >= durationSec) {
      warnings.push(`Lyric line "${entry.text.slice(0, 40)}" starts after the end of the audio and was dropped.`);
      continue;
    }
    const next = sorted[i + 1];
    const end = Math.min(durationSec, entry.end ?? next?.start ?? entry.start + 5);
    if (end <= entry.start) continue;
    lines.push({ id: `l${String(lines.length + 1).padStart(2, "0")}`, text: entry.text, startSec: round(entry.start), endSec: round(end) });
  }
  return { timing, lines, warnings };
}

const round = (value: number): number => Number(value.toFixed(3));

export function parseLyrics(text: string, durationSec: number): ParsedLyrics {
  const body = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (SRT_TIME.test(body)) {
    const raw: { text: string; start: number; end: number }[] = [];
    for (const block of body.split(/\n{2,}/)) {
      const rows = block.split("\n").filter((row) => row.trim() !== "");
      const timeIndex = rows.findIndex((row) => SRT_TIME.test(row));
      if (timeIndex < 0) continue;
      const m = SRT_TIME.exec(rows[timeIndex] as string) as RegExpExecArray;
      const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + fraction(m[4]);
      const end = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + fraction(m[8]);
      const line = rows.slice(timeIndex + 1).join(" ").trim();
      if (line !== "") raw.push({ text: line, start, end });
    }
    return finish(raw, durationSec, "timed");
  }
  const stamped: { text: string; start: number }[] = [];
  for (const row of body.split("\n")) {
    const stamps = [...row.matchAll(LRC_STAMP)];
    if (stamps.length === 0) continue;
    const line = row.replace(LRC_STAMP, "").trim();
    if (line === "") continue;
    for (const s of stamps) stamped.push({ text: line, start: Number(s[1]) * 60 + Number(s[2]) + fraction(s[3]) });
  }
  if (stamped.length > 0) return finish(stamped, durationSec, "timed");
  const plain = body.split("\n").map((row) => row.trim()).filter((row) => row !== "" && !/^\[[a-z]+:.*\]$/i.test(row));
  if (plain.length === 0) return { timing: "none", lines: [], warnings: [] };
  const slot = durationSec / plain.length;
  const parsed = finish(plain.map((line, i) => ({ text: line, start: i * slot, end: (i + 1) * slot })), durationSec, "estimated");
  return {
    ...parsed,
    warnings: ["Lyrics have no timing: lines are spread evenly over the track (estimated); forced alignment is not available locally."],
  };
}
