// MusicXML 4.0 (partwise) notation export of an arrangement (specs/music-arrangement-workspace.md,
// "MusicXML"). Pure: no I/O. MIDI stays the exact timing record; notation is quantized to a 32nd note
// and every simplification is counted in the report, never hidden.
import { beatsPerBar, sectionStarts, totalBeats } from "./timing.js";
import type { Arrangement, ArrangementNote, ArrangementTrack } from "./types.js";

/** Divisions per quarter note: a 32nd note is one division. */
export const MUSICXML_DIVISIONS = 8;

export interface MusicXmlReport {
  parts: number;
  measures: number;
  notes: number;
  /** Notes whose start or length moved to the 32nd-note grid. */
  quantizedNotes: number;
  /** Notes written as tied pieces because they cross a barline or need several note values. */
  tiedNotes: number;
  /** Notes shortened because another note in the same voice started first (overlaps that are not chords). */
  shortenedNotes: number;
  voices: Record<string, number>;
  lyricLines: number;
}

export interface MusicXmlResult {
  xml: string;
  report: MusicXmlReport;
}

const KEY_FIFTHS: Record<string, number> = {
  C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6,
  "D#": 9, "G#": 8, "A#": 10,
};

function fifthsFor(a: Arrangement): number {
  let fifths = KEY_FIFTHS[a.key.tonic] ?? 0;
  if (a.key.mode === "minor") fifths -= 3;
  // Theoretical keys (more than seven accidentals) are written with the enharmonic signature.
  while (fifths > 7) fifths -= 12;
  while (fifths < -7) fifths += 12;
  return fifths;
}

const SHARP_NAMES = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"] as const;
const SHARP_ALTER = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0] as const;
const FLAT_NAMES = ["C", "D", "D", "E", "E", "F", "G", "G", "A", "A", "B", "B"] as const;
const FLAT_ALTER = [0, -1, 0, -1, 0, 0, -1, 0, -1, 0, -1, 0] as const;

function pitchXml(midi: number, useFlats: boolean): string {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const step = (useFlats ? FLAT_NAMES : SHARP_NAMES)[pc] as string;
  const alter = (useFlats ? FLAT_ALTER : SHARP_ALTER)[pc] as number;
  return `<pitch><step>${step}</step>${alter !== 0 ? `<alter>${alter}</alter>` : ""}<octave>${octave}</octave></pitch>`;
}

/** General MIDI percussion numbers to a five-line percussion staff position. */
function drumXml(midi: number): string {
  const display: Record<number, [string, number]> = {
    35: ["F", 4], 36: ["F", 4], 37: ["C", 5], 38: ["C", 5], 40: ["C", 5], 41: ["A", 4], 43: ["A", 4], 45: ["B", 4],
    47: ["D", 5], 48: ["E", 5], 50: ["E", 5], 42: ["G", 5], 44: ["D", 4], 46: ["G", 5], 49: ["A", 5], 51: ["F", 5], 57: ["A", 5],
  };
  const [step, octave] = display[midi] ?? ["E", 5];
  return `<unpitched><display-step>${step}</display-step><display-octave>${octave}</display-octave></unpitched>`;
}

const NOTE_VALUES: ReadonlyArray<{ divisions: number; type: string; dots: number }> = [
  { divisions: 48, type: "whole", dots: 1 },
  { divisions: 32, type: "whole", dots: 0 },
  { divisions: 24, type: "half", dots: 1 },
  { divisions: 16, type: "half", dots: 0 },
  { divisions: 12, type: "quarter", dots: 1 },
  { divisions: 8, type: "quarter", dots: 0 },
  { divisions: 6, type: "eighth", dots: 1 },
  { divisions: 4, type: "eighth", dots: 0 },
  { divisions: 3, type: "16th", dots: 1 },
  { divisions: 2, type: "16th", dots: 0 },
  { divisions: 1, type: "32nd", dots: 0 },
];

/** Splits a length in divisions into note values that sum to it exactly (largest first). */
export function splitDuration(length: number): Array<{ divisions: number; type: string; dots: number }> {
  const out: Array<{ divisions: number; type: string; dots: number }> = [];
  let left = length;
  while (left > 0) {
    const value = NOTE_VALUES.find((candidate) => candidate.divisions <= left) as (typeof NOTE_VALUES)[number];
    out.push(value);
    left -= value.divisions;
  }
  return out;
}

const escapeXml = (text: string): string =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");

interface Event {
  start: number; // divisions from the song start
  end: number;
  pitches: number[];
}

/** Groups a track's notes into monophonic voices of chords (same start and end) on the grid. */
function voicesFor(track: ArrangementTrack, songEnd: number, report: MusicXmlReport): Event[][] {
  const grid = (beats: number) => Math.round(beats * MUSICXML_DIVISIONS);
  const quantized = track.notes.map((note: ArrangementNote) => {
    const start = Math.min(grid(note.startBeat), songEnd - 1);
    const end = Math.min(songEnd, Math.max(start + 1, grid(note.startBeat + note.durationBeats)));
    if (start !== note.startBeat * MUSICXML_DIVISIONS || end !== (note.startBeat + note.durationBeats) * MUSICXML_DIVISIONS) report.quantizedNotes += 1;
    return { start, end, pitch: note.pitch };
  });
  quantized.sort((x, y) => x.start - y.start || x.end - y.end || x.pitch - y.pitch);
  const chords: Event[] = [];
  for (const note of quantized) {
    const last = chords.at(-1);
    if (last && last.start === note.start && last.end === note.end) {
      if (!last.pitches.includes(note.pitch)) last.pitches.push(note.pitch);
    } else chords.push({ start: note.start, end: note.end, pitches: [note.pitch] });
  }
  const voices: Event[][] = [];
  for (const chord of chords) {
    const voice = voices.find((candidate) => (candidate.at(-1)?.end ?? 0) <= chord.start);
    if (voice) voice.push(chord);
    else if (voices.length < 4) voices.push([chord]);
    else {
      // More than four overlapping lines: the earliest-ending voice is cut where this chord starts.
      const target = voices.reduce((best, candidate) => ((candidate.at(-1)?.end ?? 0) < (best.at(-1)?.end ?? 0) ? candidate : best));
      const previous = target.at(-1) as Event;
      if (previous.start >= chord.start) continue;
      previous.end = chord.start;
      report.shortenedNotes += previous.pitches.length;
      target.push(chord);
    }
  }
  return voices.length > 0 ? voices : [[]];
}

function noteXml(input: {
  pitches: number[] | null;
  length: number;
  value: { type: string; dots: number };
  voice: number;
  tieStart: boolean;
  tieStop: boolean;
  drums: boolean;
  useFlats: boolean;
}): string {
  const parts: string[] = [];
  const pitches = input.pitches ?? [null];
  pitches.forEach((pitch, index) => {
    const ties = `${input.tieStop ? '<tie type="stop"/>' : ""}${input.tieStart ? '<tie type="start"/>' : ""}`;
    const tied =
      input.tieStart || input.tieStop
        ? `<notations>${input.tieStop ? '<tied type="stop"/>' : ""}${input.tieStart ? '<tied type="start"/>' : ""}</notations>`
        : "";
    const head = pitch === null ? "<rest/>" : input.drums ? drumXml(pitch) : pitchXml(pitch, input.useFlats);
    parts.push(
      `<note>${index > 0 ? "<chord/>" : ""}${head}<duration>${input.length}</duration>${pitch === null ? "" : ties}<voice>${input.voice}</voice><type>${input.value.type}</type>${"<dot/>".repeat(input.value.dots)}${pitch === null ? "" : tied}</note>`,
    );
  });
  return parts.join("");
}

/** Writes one voice's notes and rests inside [measureStart, measureEnd). */
function voiceMeasureXml(events: Event[], voice: number, measureStart: number, measureEnd: number, drums: boolean, useFlats: boolean, report: MusicXmlReport, counted: Set<Event>): string {
  const out: string[] = [];
  let cursor = measureStart;
  const pushRun = (pitches: number[] | null, from: number, to: number, startsBefore: boolean, endsAfter: boolean) => {
    const pieces = splitDuration(to - from);
    pieces.forEach((value, index) => {
      out.push(
        noteXml({
          pitches,
          length: value.divisions,
          value,
          voice,
          tieStop: pitches !== null && (startsBefore || index > 0),
          tieStart: pitches !== null && (endsAfter || index < pieces.length - 1),
          drums,
          useFlats,
        }),
      );
    });
    return pieces.length;
  };
  for (const event of events) {
    if (event.end <= measureStart || event.start >= measureEnd) continue;
    const from = Math.max(event.start, measureStart);
    const to = Math.min(event.end, measureEnd);
    if (from > cursor) pushRun(null, cursor, from, false, false);
    const pieces = pushRun(event.pitches, from, to, event.start < measureStart, event.end > measureEnd);
    if (!counted.has(event)) {
      counted.add(event);
      report.notes += event.pitches.length;
    }
    if ((pieces > 1 || event.start < measureStart || event.end > measureEnd) && event.start >= measureStart) report.tiedNotes += event.pitches.length;
    cursor = to;
  }
  if (cursor < measureEnd) pushRun(null, cursor, measureEnd, false, false);
  return out.join("");
}

/** Exports the arrangement as a MusicXML 4.0 score-partwise document. */
export function exportMusicXml(input: Arrangement): MusicXmlResult {
  // A score needs at least one part: an arrangement without tracks gets one empty staff for its lyrics and sections.
  const a: Arrangement = input.tracks.length > 0 ? input : { ...input, tracks: [{ id: "arrangement", name: "Arrangement", kind: "melody", program: 0, notes: [] }] };
  const report: MusicXmlReport = { parts: a.tracks.length, measures: 0, notes: 0, quantizedNotes: 0, tiedNotes: 0, shortenedNotes: 0, voices: {}, lyricLines: 0 };
  const measureLength = beatsPerBar(a) * MUSICXML_DIVISIONS;
  const songEnd = totalBeats(a) * MUSICXML_DIVISIONS;
  const measures = Math.max(1, Math.round(songEnd / measureLength));
  report.measures = measures;
  const fifths = fifthsFor(a);
  const useFlats = fifths < 0;
  const sections = sectionStarts(a);
  const sectionAt = new Map(sections.map((span) => [Math.round((span.startBeat * MUSICXML_DIVISIONS) / measureLength), a.sections.find((s) => s.id === span.id)?.name ?? span.id]));
  const lyricsByMeasure = new Map<number, Array<{ offset: number; text: string }>>();
  for (const lyric of a.lyrics) {
    const span = sections.find((s) => s.id === lyric.sectionId);
    if (!span) continue;
    const at = Math.round((span.startBeat + lyric.startBeat) * MUSICXML_DIVISIONS);
    const measure = Math.min(measures - 1, Math.floor(at / measureLength));
    lyricsByMeasure.set(measure, [...(lyricsByMeasure.get(measure) ?? []), { offset: at - measure * measureLength, text: lyric.text }]);
    report.lyricLines += 1;
  }
  const lyricPart = a.tracks.findIndex((t) => t.kind === "vocal-notation") >= 0 ? a.tracks.findIndex((t) => t.kind === "vocal-notation") : a.tracks.findIndex((t) => t.kind === "melody") >= 0 ? a.tracks.findIndex((t) => t.kind === "melody") : 0;
  const partList = a.tracks
    .map((track, index) => {
      const melodic = index % 15;
      const channel = track.kind === "drums" ? 10 : melodic < 9 ? melodic + 1 : melodic + 2;
      return `<score-part id="P${index + 1}"><part-name>${escapeXml(track.name)}</part-name><score-instrument id="P${index + 1}-I1"><instrument-name>${escapeXml(track.name)}</instrument-name></score-instrument><midi-instrument id="P${index + 1}-I1"><midi-channel>${channel}</midi-channel><midi-program>${track.program + 1}</midi-program></midi-instrument></score-part>`;
    })
    .join("");
  const parts = a.tracks.map((track, index) => {
    const drums = track.kind === "drums";
    const voices = voicesFor(track, songEnd, report);
    report.voices[track.id] = voices.length;
    const counted = new Set<Event>();
    const clef = drums ? "<clef><sign>percussion</sign></clef>" : track.kind === "bass" ? "<clef><sign>F</sign><line>4</line></clef>" : "<clef><sign>G</sign><line>2</line></clef>";
    const body: string[] = [];
    for (let m = 0; m < measures; m += 1) {
      const start = m * measureLength;
      const end = start + measureLength;
      const head: string[] = [];
      if (m === 0) {
        head.push(
          `<attributes><divisions>${MUSICXML_DIVISIONS}</divisions><key><fifths>${drums ? 0 : fifths}</fifths><mode>${a.key.mode}</mode></key><time><beats>${a.timeSignature.beats}</beats><beat-type>${a.timeSignature.unit}</beat-type></time>${clef}</attributes>`,
        );
        if (index === 0) head.push(`<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${a.bpm}</per-minute></metronome></direction-type><sound tempo="${a.bpm}"/></direction>`);
      }
      const section = sectionAt.get(m);
      if (index === 0 && section !== undefined) head.push(`<direction placement="above"><direction-type><rehearsal>${escapeXml(section)}</rehearsal></direction-type></direction>`);
      if (index === lyricPart) {
        for (const lyric of lyricsByMeasure.get(m) ?? []) {
          head.push(`<direction placement="below"><direction-type><words>${escapeXml(lyric.text)}</words></direction-type>${lyric.offset > 0 ? `<offset>${lyric.offset}</offset>` : ""}</direction>`);
        }
      }
      const voiceXml = voices.map((events, v) => voiceMeasureXml(events, v + 1, start, end, drums, useFlats, report, counted));
      body.push(`<measure number="${m + 1}">${head.join("")}${voiceXml.join(`<backup><duration>${measureLength}</duration></backup>`)}</measure>`);
    }
    return `<part id="P${index + 1}">${body.join("")}</part>`;
  });
  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n` +
    `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n` +
    `<score-partwise version="4.0"><work><work-title>${escapeXml(a.title)}</work-title></work><identification><encoding><software>Orvlet music arrangement</software></encoding></identification><part-list>${partList}</part-list>${parts.join("")}</score-partwise>\n`;
  return { xml, report };
}
