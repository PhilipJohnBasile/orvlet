// The objective audio checks used by the row 1189 real-model receipt (tests/support/audioChecks.ts)
// on synthetic WAVs with known answers. Run: pnpm exec tsx --test tests/audio-checks.row1189.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWav, decodeWav, wordErrorRate } from "./support/audioChecks.ts";

function wav(samples: Float32Array, sampleRate = 24_000): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((value, index) => view.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true));
  return bytes;
}

/** A voiced-like tone: fundamental plus two harmonics, 0.5 amplitude. */
function tone(f0: number, seconds: number, sampleRate = 24_000): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (let index = 0; index < out.length; index += 1) {
    const t = index / sampleRate;
    out[index] = 0.3 * Math.sin(2 * Math.PI * f0 * t) + 0.15 * Math.sin(4 * Math.PI * f0 * t) + 0.05 * Math.sin(6 * Math.PI * f0 * t);
  }
  return out;
}

test("duration, peak and loudness of a known tone", () => {
  const metrics = analyzeWav(wav(tone(200, 2)));
  assert.equal(metrics.sampleRate, 24_000);
  assert.ok(Math.abs(metrics.durationSeconds - 2) < 1e-6);
  assert.ok(metrics.peak > 10_000 && metrics.peak < 16_000, `peak ${metrics.peak}`);
  assert.ok(metrics.rmsDbfs > -15 && metrics.rmsDbfs < -9, `rms ${metrics.rmsDbfs}`);
  assert.ok(metrics.voicedFraction > 0.9);
});

test("median f0 follows the fundamental, not an octave below, and resolves a 4-semitone shift", () => {
  for (const f0 of [110, 150, 220, 300]) {
    const measured = analyzeWav(wav(tone(f0, 1))).medianF0Hz!;
    assert.ok(Math.abs(measured / f0 - 1) < 0.03, `${f0} Hz measured as ${measured}`);
  }
  const base = analyzeWav(wav(tone(180, 1))).medianF0Hz!;
  const up = analyzeWav(wav(tone(180 * 2 ** (4 / 12), 1))).medianF0Hz!;
  assert.ok(up / base > 1.2 && up / base < 1.32, `ratio ${up / base}`);
});

test("silence has no pitch and no loudness", () => {
  const metrics = analyzeWav(wav(new Float32Array(24_000)));
  assert.equal(metrics.peak, 0);
  assert.equal(metrics.rmsDbfs, -Infinity);
  assert.equal(metrics.medianF0Hz, null);
});

test("non-PCM and non-WAV input is refused", () => {
  assert.throws(() => decodeWav(new TextEncoder().encode("not audio at all, not even close")), /Not a WAV/u);
});

test("word error rate ignores case and punctuation and counts edits", () => {
  assert.equal(wordErrorRate("This sentence is read aloud.", "this sentence is read aloud"), 0);
  assert.equal(wordErrorRate("one two three four", "one too three"), 0.5);
  assert.equal(wordErrorRate("", ""), 0);
});
