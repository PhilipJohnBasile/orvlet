// Run with: pnpm exec tsx --test packages/shared/test/sound-loudness.row1567.test.ts
// BS.1770-4 integrated loudness for the timed sound project (specs/sound-timeline.md "Loudness").
import assert from "node:assert/strict";
import test from "node:test";
import { measureLoudness } from "../src/sound-loudness.ts";

function sine(frequency: number, amplitude: number, seconds: number, rate: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let index = 0; index < out.length; index += 1) out[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / rate);
  return out;
}

test("a 997 Hz sine reads 20log10(A) - 3.01 LUFS at both project rates (EBU Tech 3341 reference)", () => {
  for (const rate of [44_100, 48_000]) {
    for (const amplitude of [1, 0.5, 0.0707945784384138]) {
      const expected = 20 * Math.log10(amplitude) - 3.0103;
      const result = measureLoudness(sine(997, amplitude, 5, rate), rate);
      assert.ok(result.integratedLufs !== null && Math.abs(result.integratedLufs - expected) < 0.06, `${rate} Hz amplitude ${amplitude}: ${result.integratedLufs} vs ${expected}`);
    }
  }
});

test("K-weighting: low frequencies are attenuated and high frequencies are boosted", () => {
  const rate = 48_000;
  const reference = measureLoudness(sine(997, 0.25, 4, rate), rate).integratedLufs ?? Number.NaN;
  const low = measureLoudness(sine(40, 0.25, 4, rate), rate).integratedLufs ?? Number.NaN;
  const high = measureLoudness(sine(10_000, 0.25, 4, rate), rate).integratedLufs ?? Number.NaN;
  assert.ok(low < reference - 1.5, `40 Hz ${low} vs ${reference}`);
  assert.ok(high > reference + 3.0 && high < reference + 4.2, `10 kHz ${high} vs ${reference}`);
});

test("gating: a quiet passage more than 10 LU below the programme does not change the integrated value", () => {
  const rate = 48_000;
  const loud = sine(997, 0.5, 6, rate);
  const quiet = sine(997, 0.5 * 10 ** (-30 / 20), 6, rate);
  const mixed = new Float32Array(loud.length + quiet.length);
  mixed.set(loud);
  mixed.set(quiet, loud.length);
  const alone = measureLoudness(loud, rate).integratedLufs ?? Number.NaN;
  const gated = measureLoudness(mixed, rate).integratedLufs ?? Number.NaN;
  assert.ok(Math.abs(alone - gated) < 0.25, `${alone} vs ${gated}`);
  // Without gating the mean would be about 3 LU lower.
  assert.ok(gated > alone - 0.5);
});

test("silence is null, a signal under 400 ms is one block, and the momentary maximum is reported", () => {
  const rate = 44_100;
  assert.deepEqual(measureLoudness(new Float32Array(rate), rate), { integratedLufs: null, maxMomentaryLufs: null, blocks: 7 });
  assert.deepEqual(measureLoudness(new Float32Array(0), rate), { integratedLufs: null, maxMomentaryLufs: null, blocks: 0 });
  const shortSignal = measureLoudness(sine(997, 0.5, 0.1, rate), rate);
  assert.equal(shortSignal.blocks, 1);
  assert.ok(shortSignal.integratedLufs !== null && shortSignal.integratedLufs < -5);
  const burst = new Float32Array(rate * 3);
  burst.set(sine(997, 0.8, 1, rate), rate);
  const result = measureLoudness(burst, rate);
  assert.ok((result.maxMomentaryLufs ?? -999) > (result.integratedLufs ?? 0) - 0.1);
});
