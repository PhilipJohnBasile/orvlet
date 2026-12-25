import type { Arrangement, ArrangementTrack } from "./types.js";
import { durationSeconds, secondsPerBeat } from "./timing.js";

export const SAMPLE_RATE = 44_100;

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 31 - 1;
  };
}

function drum(buf: Float32Array, at: number, pitch: number, gain: number, rand: () => number) {
  const kick = pitch === 35 || pitch === 36;
  const len = Math.floor(SAMPLE_RATE * (kick ? 0.25 : pitch === 42 || pitch === 44 ? 0.06 : 0.18));
  let phase = 0;
  for (let i = 0; i < len && at + i < buf.length; i++) {
    const t = i / SAMPLE_RATE;
    const env = Math.exp((-t * 6) / (kick ? 0.12 : 0.05));
    if (kick) {
      phase += (2 * Math.PI * (45 + 90 * Math.exp(-t * 30))) / SAMPLE_RATE;
      buf[at + i]! += Math.sin(phase) * env * gain;
    } else {
      buf[at + i]! += rand() * env * gain * 0.6;
    }
  }
}

/** Additive instrument voice; `tone` shapes harmonics by track kind. This is not a vocal model. */
function pitched(buf: Float32Array, at: number, hz: number, dur: number, gain: number, kind: ArrangementTrack["kind"]) {
  const attack = Math.floor(0.008 * SAMPLE_RATE);
  const release = Math.floor(0.06 * SAMPLE_RATE);
  const len = Math.floor(dur * SAMPLE_RATE) + release;
  const harmonics = kind === "bass" ? [1, 0.4] : kind === "chords" ? [1, 0.25, 0.1] : [1, 0.5, 0.25, 0.12];
  const w = (2 * Math.PI * hz) / SAMPLE_RATE;
  for (let i = 0; i < len && at + i < buf.length; i++) {
    let env = i < attack ? i / attack : 1;
    if (i > len - release) env *= Math.max(0, (len - i) / release);
    let v = 0;
    for (let h = 0; h < harmonics.length; h++) v += Math.sin(w * (h + 1) * i) * harmonics[h]!;
    buf[at + i]! += v * env * gain;
  }
}

export function renderTrack(a: Arrangement, t: ArrangementTrack, frames: number): Float32Array {
  const buf = new Float32Array(frames);
  const spb = secondsPerBeat(a);
  const rand = lcg(0x1566);
  for (const n of t.notes) {
    const at = Math.floor(n.startBeat * spb * SAMPLE_RATE);
    if (at >= frames) continue;
    const gain = (n.velocity / 127) * 0.25;
    if (t.kind === "drums") drum(buf, at, n.pitch, gain, rand);
    else pitched(buf, at, 440 * 2 ** ((n.pitch - 69) / 12), n.durationBeats * spb, gain, t.kind);
  }
  return buf;
}

export function frameCount(a: Arrangement): number {
  return Math.ceil((durationSeconds(a) + 0.25) * SAMPLE_RATE);
}

export function toPcm16Wav(samples: Float32Array, peak = 0.95): Uint8Array {
  let max = 0;
  for (const s of samples) max = Math.max(max, Math.abs(s));
  const scale = max > peak ? peak / max : 1;
  const out = new Uint8Array(44 + samples.length * 2);
  const dv = new DataView(out.buffer);
  const tag = (o: number, s: string) => [...s].forEach((c, i) => out.set([c.charCodeAt(0)], o + i));
  tag(0, "RIFF"); dv.setUint32(4, 36 + samples.length * 2, true); tag(8, "WAVE"); tag(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, SAMPLE_RATE, true); dv.setUint32(28, SAMPLE_RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  tag(36, "data"); dv.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) dv.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]! * scale)) * 32767), true);
  return out;
}

export function parseWav(bytes: Uint8Array): { sampleRate: number; channels: number; bits: number; frames: number; peak: number; rms: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a WAV file");
  let fmt: { sampleRate: number; channels: number; bits: number } | null = null;
  for (let p = 12; p + 8 <= bytes.length; ) {
    const size = dv.getUint32(p + 4, true);
    if (tag(p) === "fmt ") fmt = { channels: dv.getUint16(p + 10, true), sampleRate: dv.getUint32(p + 12, true), bits: dv.getUint16(p + 22, true) };
    if (tag(p) === "data" && fmt) {
      const n = Math.floor(size / 2);
      let peak = 0, sum = 0;
      for (let i = 0; i < n; i++) { const v = Math.abs(dv.getInt16(p + 8 + i * 2, true)) / 32768; peak = Math.max(peak, v); sum += v * v; }
      return { ...fmt, frames: n / fmt.channels, peak, rms: n ? Math.sqrt(sum / n) : 0 };
    }
    p += 8 + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}
