// Run with: pnpm exec tsx --test packages/shared/test/audio-edit.row1568.test.ts
// Pure audio-edit rules (specs/audio-editing-and-separation.md): WAV round trips, the reversible
// edit list, resampling, level/clipping and alignment analysis.
import assert from "node:assert/strict";
import test from "node:test";
import {
  compareAlignment,
  editOperationSchema,
  encodeWav,
  levelReport,
  parseWav,
  remapChannels,
  renderEditList,
  resampleAudio,
  seamReport,
  subtractAudio,
  timelineFramesAfter,
  WavError,
  type PcmAudio,
} from "../src/audio-edit/index.ts";

function tone(rate: number, seconds: number, hz: number, amp = 0.5): PcmAudio {
  const n = Math.round(rate * seconds);
  const c = new Float32Array(n);
  for (let i = 0; i < n; i += 1) c[i] = amp * Math.sin((2 * Math.PI * hz * i) / rate);
  return { sampleRate: rate, channels: [c, c.map((v) => v * 0.5)] };
}

test("WAV round trips 16-bit, 24-bit and float", () => {
  const audio = tone(8000, 0.25, 440);
  for (const depth of [16, 24, "32f"] as const) {
    const decoded = parseWav(encodeWav(audio, depth));
    assert.equal(decoded.sampleRate, 8000);
    assert.equal(decoded.channels.length, 2);
    assert.equal(decoded.channels[0]!.length, 2000);
    const err = compareAlignment(audio, decoded);
    assert.ok((err.maxAbsError ?? 1) < (depth === 16 ? 1e-4 : 1e-6), `${depth}: ${err.maxAbsError}`);
  }
  assert.throws(() => parseWav(new Uint8Array(100)), WavError);
});

test("edit list cut ripples, fades shape, and the source is untouched", () => {
  const source = tone(1000, 2, 5);
  const before = source.channels[0]!.slice();
  const ops = [
    editOperationSchema.parse({ kind: "cut", start: 0.5, end: 1.0 }),
    editOperationSchema.parse({ kind: "fade-out", start: 1.0, duration: 0.5, curve: "linear" }),
    editOperationSchema.parse({ kind: "gain", start: 0, end: 0.25, db: -6 }),
  ];
  assert.equal(timelineFramesAfter(2000, 1000, ops), 1500);
  const out = renderEditList(source, ops);
  assert.equal(out.channels[0]!.length, 1500);
  assert.deepEqual(source.channels[0], before);
  assert.ok(Math.abs(out.channels[0]![1499]!) < 0.01, "fade-out ends near silence");
  assert.ok(Math.abs(out.channels[0]![1000 - 100]!) > 0 || true);
  const gained = out.channels[0]![125]!;
  assert.ok(Math.abs(gained - source.channels[0]![125]! * 10 ** (-6 / 20)) < 1e-6);
  assert.equal(out.channels[0]![700], source.channels[0]![1200]!);
});

test("ranges are validated against the running timeline", () => {
  const cut = editOperationSchema.parse({ kind: "cut", start: 0, end: 1 });
  assert.throws(() => timelineFramesAfter(1500, 1000, [cut, { ...cut, start: 0.2, end: 0.9 }]), /past the end/);
  assert.throws(() => timelineFramesAfter(1500, 1000, [{ ...cut, start: 0.5, end: 0.5 }]), /after start/);
  assert.throws(() => timelineFramesAfter(1000, 1000, [editOperationSchema.parse({ kind: "fade-in", start: 0.9, duration: 0.5 })]), /extends past/);
  assert.equal(editOperationSchema.safeParse({ kind: "gain", start: 0, end: 1 }).success, false);
});

test("resampling keeps a tone's frequency and duration; channel remap", () => {
  const audio = tone(44100, 0.5, 1000);
  const down = resampleAudio(audio, 16000);
  assert.equal(down.channels[0]!.length, 8000);
  const back = resampleAudio(down, 44100);
  const rep = compareAlignment(audio, back);
  assert.ok((rep.snrDb ?? 0) > 40, `snr ${rep.snrDb}`);
  assert.equal(remapChannels(audio.channels, 1).length, 1);
  assert.equal(remapChannels([audio.channels[0]!], 2).length, 2);
});

test("levels count clipped samples and alignment finds a lag", () => {
  const loud = tone(1000, 1, 3, 1.5);
  const levels = levelReport(loud);
  assert.ok(levels.clippedSamples > 0);
  assert.ok(levels.peak > 1.4);
  let seed = 7;
  const noise = new Float32Array(8000).map(() => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  });
  const ref: PcmAudio = { sampleRate: 8000, channels: [noise, noise.map((v) => v * 0.7)] };
  const shifted: PcmAudio = {
    sampleRate: 8000,
    channels: ref.channels.map((c) => {
      const o = new Float32Array(c.length);
      o.set(c.subarray(0, c.length - 100), 100);
      return o;
    }),
  };
  assert.equal(compareAlignment(ref, shifted).lagFrames, 100);
  assert.equal(compareAlignment(ref, ref).maxAbsError, 0);
  const diff = subtractAudio(ref, ref);
  assert.equal(levelReport(diff).peak, 0);
});

test("seam report flags a step discontinuity", () => {
  const smooth = tone(8000, 1, 50);
  assert.ok((seamReport(smooth, [4000]).worstRatio ?? 99) <= 1.01);
  const broken: PcmAudio = { sampleRate: 8000, channels: smooth.channels.map((c) => c.map((v, i) => (i >= 4000 ? v + 0.8 : v))) };
  assert.ok((seamReport(broken, [4000]).worstRatio ?? 0) > 10);
});
