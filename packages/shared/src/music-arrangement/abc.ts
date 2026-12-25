// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The song's score as a YuE2 melody ABC (specs/audio-studio.md, "Singing Vocals"; row 2644): the notation the YuE2 checkpoint
// reads in `cot: "melody"` mode, so the model sings the melody the user wrote. Pure, deterministic text.
import { beatsPerBar, sectionStarts } from "./timing.js";
import type { Arrangement, ArrangementNote, ArrangementTrack } from "./types.js";

/** ABC length unit: a 1/32 note. One arrangement beat is a quarter note. */
const UNITS_PER_BEAT = 8;
const BARS_PER_LINE = 4;

const KEY_FIFTHS: Record<string, number> = {
  C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6,
  "D#": 9, "G#": 8, "A#": 10,
};
const SHARP_ORDER = ["F", "C", "G", "D", "A", "E", "B"] as const;
const LETTER_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const LETTERS = ["C", "D", "E", "F", "G", "A", "B"] as const;

function fifthsFor(a: Arrangement): number {
  let fifths = KEY_FIFTHS[a.key.tonic] ?? 0;
  if (a.key.mode === "minor") fifths -= 3;
  while (fifths > 7) fifths -= 12;
  while (fifths < -7) fifths += 12;
  return fifths;
}

/** The accidental (-1, 0, +1) the key signature gives each letter. */
function keyAlterations(fifths: number): Record<string, number> {
  const alter: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (fifths > 0) for (const letter of SHARP_ORDER.slice(0, fifths)) alter[letter] = 1;
  if (fifths < 0) for (const letter of [...SHARP_ORDER].reverse().slice(0, -fifths)) alter[letter] = -1;
  return alter;
}

/** The ABC key field: the tonic with `m` for minor (`Em`, `Bbm`). */
function keyField(a: Arrangement): string {
  return `${a.key.tonic}${a.key.mode === "minor" ? "m" : ""}`;
}

/** Spells a MIDI pitch as a letter, its octave (MIDI octave number) and the accidental it needs. */
function spell(pitch: number, keyAlter: Record<string, number>, preferFlats: boolean): { letter: string; octave: number; alter: number } {
  const pc = ((pitch % 12) + 12) % 12;
  // A key-signature note first (F# in G major is F with the key's sharp).
  for (const letter of LETTERS) {
    if ((LETTER_PC[letter]! + keyAlter[letter]! + 12) % 12 === pc) {
      const octave = Math.floor((pitch - (LETTER_PC[letter]! + keyAlter[letter]!)) / 12) - 1;
      return { letter, octave, alter: keyAlter[letter]! };
    }
  }
  for (const letter of LETTERS) {
    if (LETTER_PC[letter] === pc) return { letter, octave: Math.floor(pitch / 12) - 1, alter: 0 };
  }
  // A black key outside the key signature: a flat of the letter above in flat keys, else a sharp of the letter below.
  const alter = preferFlats ? -1 : 1;
  const letter = LETTERS.find((l) => LETTER_PC[l] === (pc - alter + 12) % 12)!;
  return { letter, octave: Math.floor((pitch - (LETTER_PC[letter]! + alter)) / 12) - 1, alter };
}

/** ABC pitch text: `C` is middle C (MIDI 60), `c` the octave above, `,` and `'` move octaves. */
function pitchText(letter: string, octave: number): string {
  if (octave >= 5) return letter.toLowerCase() + "'".repeat(octave - 5);
  return letter + ",".repeat(Math.max(0, 4 - octave));
}

const ACCIDENTAL: Record<number, string> = { [-1]: "_", 0: "=", 1: "^" };

/** The voice YuE2 sings: the vocal-notation track, else the first melody track, else none. */
export function vocalTrack(a: Arrangement): ArrangementTrack | undefined {
  return a.tracks.find((t) => t.kind === "vocal-notation") ?? a.tracks.find((t) => t.kind === "melody");
}

interface Event {
  start: number;
  length: number;
  pitch: number | null;
}

/** A monophonic line in ABC units (the highest note wins an overlap; gaps become rests). */
function line(notes: readonly ArrangementNote[], totalUnits: number): Event[] {
  const sorted = [...notes]
    .map((n) => ({ start: Math.round(n.startBeat * UNITS_PER_BEAT), end: Math.round((n.startBeat + n.durationBeats) * UNITS_PER_BEAT), pitch: n.pitch }))
    .filter((n) => n.end > n.start && n.start < totalUnits)
    .sort((x, y) => x.start - y.start || y.pitch - x.pitch);
  const events: Event[] = [];
  let cursor = 0;
  for (const note of sorted) {
    if (note.start < cursor) continue;
    if (note.start > cursor) events.push({ start: cursor, length: note.start - cursor, pitch: null });
    const end = Math.min(note.end, totalUnits);
    events.push({ start: note.start, length: end - note.start, pitch: note.pitch });
    cursor = end;
  }
  if (cursor < totalUnits) events.push({ start: cursor, length: totalUnits - cursor, pitch: null });
  return events;
}

interface BarEvent extends Event {
  tied?: boolean;
}

/** One bar of a voice as ABC text, with notes split (and tied) at the bar line by the caller. */
function barText(events: BarEvent[], keyAlter: Record<string, number>, preferFlats: boolean): string {
  if (events.every((e) => e.pitch === null)) return "Z";
  const inBar: Record<string, number> = {};
  let text = "";
  for (const event of events) {
    if (event.pitch === null) {
      text += `z${event.length}`;
      continue;
    }
    const s = spell(event.pitch, keyAlter, preferFlats);
    const key = `${s.letter}${s.octave}`;
    const current = inBar[key] ?? keyAlter[s.letter]!;
    const accidental = current === s.alter ? "" : ACCIDENTAL[s.alter]!;
    inBar[key] = s.alter;
    text += `${accidental}${pitchText(s.letter, s.octave)}${event.length}${event.tied ? "-" : ""}`;
  }
  return text;
}

/** Cuts a line into bars; a note crossing a bar line is split and tied. */
function bars(events: Event[], barUnits: number, barCount: number): BarEvent[][] {
  const out: BarEvent[][] = Array.from({ length: barCount }, () => []);
  for (const event of events) {
    let start = event.start;
    let remaining = event.length;
    while (remaining > 0) {
      const bar = Math.floor(start / barUnits);
      if (bar >= barCount) break;
      const room = (bar + 1) * barUnits - start;
      const length = Math.min(room, remaining);
      out[bar]!.push({ start, length, pitch: event.pitch, ...(event.pitch !== null && length < remaining ? { tied: true } : {}) });
      start += length;
      remaining -= length;
    }
  }
  return out;
}

/**
 * The arrangement as a YuE2 melody ABC: header (`X:1`, `M:`, `L:1/32`, `Q:1/4=bpm`, two voices, `K:`), then per section a
 * `% name` comment and lines of up to four bars alternating `V: Vocal` (the sung melody) and `V: Ins` (silent here: the
 * model arranges the accompaniment from the style tags).
 */
export function arrangementToYueAbc(a: Arrangement): string {
  const barUnits = Math.round(beatsPerBar(a) * UNITS_PER_BEAT);
  const fifths = fifthsFor(a);
  const keyAlter = keyAlterations(fifths);
  const preferFlats = fifths < 0;
  const spans = sectionStarts(a);
  const totalUnits = spans.length ? Math.round(spans[spans.length - 1]!.endBeat * UNITS_PER_BEAT) : 0;
  const barCount = Math.max(0, Math.round(totalUnits / barUnits));
  const vocalBars = bars(line(vocalTrack(a)?.notes ?? [], totalUnits), barUnits, barCount);
  const out = [
    "X:1",
    "T:",
    `M:${a.timeSignature.beats}/${a.timeSignature.unit}`,
    "L:1/32",
    `Q:1/4=${Math.round(a.bpm)}`,
    'V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
    'V: Ins clef=treble name="Ins Melody" snm="Inst."',
    `K:${keyField(a)}`,
  ];
  let bar = 0;
  for (const [index, section] of a.sections.entries()) {
    out.push(`% ${section.name.trim().toLowerCase() || `section ${index + 1}`}`);
    const end = bar + section.bars;
    for (let lineStart = bar; lineStart < end; lineStart += BARS_PER_LINE) {
      const lineEnd = Math.min(end, lineStart + BARS_PER_LINE);
      const texts = [];
      for (let b = lineStart; b < lineEnd; b += 1) texts.push(barText(vocalBars[b] ?? [], keyAlter, preferFlats));
      const vocal = texts.every((t) => t === "Z") ? `Z${lineEnd - lineStart === 1 ? "" : lineEnd - lineStart}|` : `${texts.join("|")}|`;
      out.push("V: Vocal", vocal, "V: Ins", `Z${lineEnd - lineStart === 1 ? "" : lineEnd - lineStart}|`);
    }
    bar = end;
  }
  return `${out.join("\n")}\n`;
}

/** The lyrics as YuE2 reads them: one `[Section]` block per section that has lyric lines, lines in beat order. */
export function arrangementToYueLyrics(a: Arrangement): string {
  const blocks: string[] = [];
  for (const section of a.sections) {
    const lines = a.lyrics
      .filter((l) => l.sectionId === section.id && l.text.trim())
      .sort((x, y) => x.startBeat - y.startBeat)
      .map((l) => l.text.trim());
    if (!lines.length) continue;
    const name = section.name.trim() || "Verse";
    blocks.push(`[${name.charAt(0).toUpperCase()}${name.slice(1)}]\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n");
}
