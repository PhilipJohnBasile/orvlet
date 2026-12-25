import type { Arrangement } from "./types.js";

export function beatsPerBar(a: Pick<Arrangement, "timeSignature">): number {
  return a.timeSignature.beats * (4 / a.timeSignature.unit);
}

export function sectionStarts(a: Arrangement): Array<{ id: string; startBeat: number; endBeat: number }> {
  const bar = beatsPerBar(a);
  let cursor = 0;
  return a.sections.map((s) => {
    const startBeat = cursor;
    cursor += s.bars * bar;
    return { id: s.id, startBeat, endBeat: cursor };
  });
}

export function totalBeats(a: Arrangement): number {
  const spans = sectionStarts(a);
  return spans.length === 0 ? 0 : spans[spans.length - 1]!.endBeat;
}

export function secondsPerBeat(a: Pick<Arrangement, "bpm">): number {
  return 60 / a.bpm;
}

export function durationSeconds(a: Arrangement): number {
  return totalBeats(a) * secondsPerBeat(a);
}
