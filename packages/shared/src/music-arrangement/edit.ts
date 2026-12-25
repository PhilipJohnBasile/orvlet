import type { Arrangement, ArrangementNote, ArrangementSection } from "./types.js";
import { beatsPerBar, sectionStarts } from "./timing.js";
import { assertArrangement } from "./validate.js";

const clone = (a: Arrangement): Arrangement => structuredClone(a);

export function setTempo(a: Arrangement, bpm: number): Arrangement {
  return assertArrangement({ ...clone(a), bpm });
}

/** Shifts note times that sit at/after `from` by `delta` beats, using the old section layout. */
function remap(a: Arrangement, f: (beat: number) => number | null): Arrangement {
  const out = clone(a);
  for (const t of out.tracks) {
    t.notes = t.notes.flatMap((n) => {
      const s = f(n.startBeat);
      return s === null ? [] : [{ ...n, startBeat: s }];
    });
  }
  return out;
}

export function addSection(a: Arrangement, section: ArrangementSection, index = a.sections.length): Arrangement {
  const spans = sectionStarts(a);
  const at = index >= spans.length ? (spans.at(-1)?.endBeat ?? 0) : spans[index]!.startBeat;
  const len = section.bars * beatsPerBar(a);
  const out = remap(a, (b) => (b >= at ? b + len : b));
  out.sections.splice(Math.min(index, out.sections.length), 0, { ...section });
  return assertArrangement(out);
}

export function removeSection(a: Arrangement, id: string): Arrangement {
  const spans = sectionStarts(a);
  const span = spans.find((s) => s.id === id);
  if (!span) throw new Error(`Unknown section ${id}`);
  const len = span.endBeat - span.startBeat;
  const out = remap(a, (b) => (b >= span.endBeat ? b - len : b >= span.startBeat ? null : b));
  out.sections = out.sections.filter((s) => s.id !== id);
  out.lyrics = out.lyrics.filter((l) => l.sectionId !== id);
  return assertArrangement(out);
}

/** Reorders sections; notes travel with their section and lyrics are section relative. */
export function moveSection(a: Arrangement, id: string, toIndex: number): Arrangement {
  const from = a.sections.findIndex((s) => s.id === id);
  if (from < 0) throw new Error(`Unknown section ${id}`);
  const target = Math.max(0, Math.min(a.sections.length - 1, toIndex));
  const spans = sectionStarts(a);
  const order = a.sections.map((_, i) => i);
  order.splice(target, 0, order.splice(from, 1)[0]!);
  const newStart = new Map<string, number>();
  let cursor = 0;
  for (const i of order) {
    newStart.set(spans[i]!.id, cursor);
    cursor += spans[i]!.endBeat - spans[i]!.startBeat;
  }
  const out = remap(a, (b) => {
    const s = spans.find((x) => b >= x.startBeat && b < x.endBeat);
    return s ? newStart.get(s.id)! + (b - s.startBeat) : b;
  });
  out.sections = order.map((i) => ({ ...a.sections[i]! }));
  return assertArrangement(out);
}

export function setLyric(a: Arrangement, sectionId: string, startBeat: number, text: string): Arrangement {
  const out = clone(a);
  out.lyrics = out.lyrics.filter((l) => !(l.sectionId === sectionId && l.startBeat === startBeat));
  if (text.length > 0) out.lyrics.push({ sectionId, startBeat, text });
  out.lyrics.sort((x, y) => out.sections.findIndex((s) => s.id === x.sectionId) - out.sections.findIndex((s) => s.id === y.sectionId) || x.startBeat - y.startBeat);
  return assertArrangement(out);
}

export function addNote(a: Arrangement, trackId: string, note: ArrangementNote): Arrangement {
  const out = clone(a);
  const t = out.tracks.find((x) => x.id === trackId);
  if (!t) throw new Error(`Unknown track ${trackId}`);
  t.notes.push({ ...note });
  t.notes.sort((x, y) => x.startBeat - y.startBeat || x.pitch - y.pitch);
  return assertArrangement(out);
}
