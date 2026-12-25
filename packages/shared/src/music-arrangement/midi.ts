import type { Arrangement } from "./types.js";
import { sectionStarts } from "./timing.js";

export const MIDI_PPQ = 480;
const enc = new TextEncoder();

function vlq(n: number): number[] {
  const out = [n & 0x7f];
  for (let v = n >>> 7; v > 0; v >>>= 7) out.unshift((v & 0x7f) | 0x80);
  return out;
}
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >>> 8) & 255, n & 255];

interface Ev { tick: number; order: number; bytes: number[] }

function trackChunk(events: Ev[]): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let last = 0;
  for (const e of events) {
    body.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  body.push(...vlq(0), 0xff, 0x2f, 0x00);
  return [...enc.encode("MTrk"), ...u32(body.length), ...body];
}
const meta = (type: number, data: number[]) => [0xff, type, ...vlq(data.length), ...data];
const tick = (beat: number) => Math.round(beat * MIDI_PPQ);

/** Standard MIDI File type 1: tempo/time-signature/lyric track plus one track per arrangement track. */
export function exportMidi(a: Arrangement): Uint8Array {
  const chunks: number[][] = [];
  const conductor: Ev[] = [
    { tick: 0, order: 0, bytes: meta(0x03, [...enc.encode(a.title)]) },
    { tick: 0, order: 1, bytes: meta(0x51, u32(Math.round(60_000_000 / a.bpm)).slice(1)) },
    { tick: 0, order: 2, bytes: meta(0x58, [a.timeSignature.beats, Math.log2(a.timeSignature.unit), 24, 8]) },
  ];
  const spans = new Map(sectionStarts(a).map((s) => [s.id, s.startBeat]));
  for (const s of a.sections) conductor.push({ tick: tick(spans.get(s.id)!), order: 3, bytes: meta(0x06, [...enc.encode(s.name)]) });
  for (const l of a.lyrics) conductor.push({ tick: tick(spans.get(l.sectionId)! + l.startBeat), order: 4, bytes: meta(0x05, [...enc.encode(l.text)]) });
  chunks.push(trackChunk(conductor));
  let melodic = 0;
  for (const t of a.tracks) {
    let channel = 9;
    if (t.kind !== "drums") {
      channel = melodic % 15;
      if (channel >= 9) channel += 1;
      melodic += 1;
    }
    const ev: Ev[] = [{ tick: 0, order: 0, bytes: meta(0x03, [...enc.encode(t.name)]) }];
    if (t.kind !== "drums") ev.push({ tick: 0, order: 1, bytes: [0xc0 | channel, t.program] });
    for (const n of t.notes) {
      ev.push({ tick: tick(n.startBeat), order: 3, bytes: [0x90 | channel, n.pitch, n.velocity] });
      ev.push({ tick: Math.max(tick(n.startBeat) + 1, tick(n.startBeat + n.durationBeats)), order: 2, bytes: [0x80 | channel, n.pitch, 0] });
    }
    chunks.push(trackChunk(ev));
  }
  return Uint8Array.from([...enc.encode("MThd"), ...u32(6), ...u16(1), ...u16(chunks.length), ...u16(MIDI_PPQ), ...chunks.flat()]);
}

export interface ParsedMidi {
  ppq: number;
  bpm: number;
  timeSignature: { beats: number; unit: number } | null;
  lyrics: Array<{ tick: number; text: string }>;
  tracks: Array<{ name: string; channel: number | null; notes: Array<{ tick: number; durationTicks: number; pitch: number; velocity: number }> }>;
}

/** Minimal SMF reader used to verify exports and reopened bundles independently of the writer. */
export function parseMidi(bytes: Uint8Array): ParsedMidi {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  if (dec.decode(bytes.subarray(0, 4)) !== "MThd") throw new Error("Not a MIDI file");
  const count = dv.getUint16(10);
  const out: ParsedMidi = { ppq: dv.getUint16(12), bpm: 120, timeSignature: null, lyrics: [], tracks: [] };
  let p = 14;
  for (let t = 0; t < count; t++) {
    if (dec.decode(bytes.subarray(p, p + 4)) !== "MTrk") throw new Error("Bad track chunk");
    const end = p + 8 + dv.getUint32(p + 4);
    p += 8;
    let abs = 0;
    let running = 0;
    const track: ParsedMidi["tracks"][number] = { name: "", channel: null, notes: [] };
    const open = new Map<string, { tick: number; velocity: number }>();
    const readVlq = () => {
      let v = 0;
      for (;;) {
        const b = bytes[p++]!;
        v = (v << 7) | (b & 0x7f);
        if (!(b & 0x80)) return v;
      }
    };
    while (p < end) {
      abs += readVlq();
      let status = bytes[p]!;
      if (status < 0x80) status = running; else p++;
      if (status === 0xff) {
        const type = bytes[p++]!;
        const len = readVlq();
        const data = bytes.subarray(p, p + len);
        p += len;
        if (type === 0x03) track.name = dec.decode(data);
        else if (type === 0x05) out.lyrics.push({ tick: abs, text: dec.decode(data) });
        else if (type === 0x51) out.bpm = Math.round((60_000_000 / ((data[0]! << 16) | (data[1]! << 8) | data[2]!)) * 1000) / 1000;
        else if (type === 0x58) out.timeSignature = { beats: data[0]!, unit: 2 ** data[1]! };
        continue;
      }
      running = status;
      const kind = status & 0xf0;
      const channel = status & 0x0f;
      if (kind === 0xc0 || kind === 0xd0) { p += 1; continue; }
      const d1 = bytes[p++]!;
      const d2 = bytes[p++]!;
      if (kind === 0x90 && d2 > 0) { track.channel = channel; open.set(`${channel}:${d1}`, { tick: abs, velocity: d2 }); }
      else if (kind === 0x80 || kind === 0x90) {
        const o = open.get(`${channel}:${d1}`);
        if (o) { track.notes.push({ tick: o.tick, durationTicks: abs - o.tick, pitch: d1, velocity: o.velocity }); open.delete(`${channel}:${d1}`); }
      }
    }
    p = end;
    out.tracks.push(track);
  }
  return out;
}
