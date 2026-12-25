// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/music-video.row1571.test.ts
// Pure modules of `orvlet music-video` (specs/music-video-assembly.md): WAV decoding, beat and
// onset estimation on synthetic click tracks, lyric parsing and shot planning.
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBeats } from "../src/music-video/beats.ts";
import { parseLyrics } from "../src/music-video/lyrics.ts";
import { planShots } from "../src/music-video/plan.ts";
import { decodeWav, encodeWav16, isWav, WavDecodeError } from "../src/music-video/wav.ts";
import { LRC, clickTrack, whiteNoise } from "./music-video-fixtures.ts";

function truth(bpm: number, offset: number, duration: number): number[] {
  const out: number[] = [];
  for (let t = offset; t < duration; t += 60 / bpm) out.push(t);
  return out;
}

test("WAV round trip and rejection of other bytes", () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const wav = encodeWav16(samples, 8000);
  assert.ok(isWav(wav));
  const decoded = decodeWav(wav);
  assert.equal(decoded.sampleRate, 8000);
  assert.equal(decoded.mono.length, 5);
  assert.ok(Math.abs((decoded.mono[1] as number) - 0.5) < 1e-3);
  assert.throws(() => decodeWav(new Uint8Array(64)), WavDecodeError);
});

for (const bpm of [90, 120, 140]) {
  test(`beat tracking finds ${bpm} BPM and beats within 60 ms`, () => {
    const decoded = decodeWav(clickTrack({ bpm, durationSec: 20 }));
    const analysis = analyzeBeats(decoded.mono, decoded.sampleRate);
    assert.ok(Math.abs(analysis.tempoBpm - bpm) < 2, `tempo ${analysis.tempoBpm}`);
    assert.equal(analysis.reliable, true);
    const expected = truth(bpm, 0.3, 20);
    const worst = Math.max(
      ...expected.map((t) => Math.min(...analysis.beats.map((b) => Math.abs(b - t)))),
    );
    assert.ok(worst < 0.06, `worst beat error ${worst}`);
    assert.ok(analysis.beats.length >= expected.length - 2);
  });
}

test("noise is reported as unreliable and never invents a tempo claim", () => {
  const decoded = decodeWav(whiteNoise(15));
  const analysis = analyzeBeats(decoded.mono, decoded.sampleRate);
  assert.equal(analysis.reliable, false);
  assert.ok(analysis.warnings.length > 0);
});

test("very short audio gives no estimate", () => {
  const analysis = analyzeBeats(new Float32Array(22050), 22050);
  assert.equal(analysis.reliable, false);
  assert.equal(analysis.beats.length, 0);
});

test("LRC, SRT and plain lyric parsing", () => {
  const lrc = parseLyrics(LRC, 20);
  assert.equal(lrc.timing, "timed");
  assert.deepEqual(lrc.lines.map((l) => l.startSec), [1, 5.5, 9.2, 14]);
  assert.equal(lrc.lines[3]?.endSec, 19);
  const srt = parseLyrics("1\n00:00:01,000 --> 00:00:03,500\nHello there\n\n2\n00:00:04,000 --> 00:00:06,000\nGoodbye\n", 20);
  assert.equal(srt.timing, "timed");
  assert.equal(srt.lines[0]?.endSec, 3.5);
  const plain = parseLyrics("one\ntwo\nthree\nfour", 20);
  assert.equal(plain.timing, "estimated");
  assert.equal(plain.lines.length, 4);
  assert.match(plain.warnings[0] ?? "", /no timing/);
  const late = parseLyrics("[00:30.00]too late", 20);
  assert.equal(late.lines.length, 0);
  assert.match(late.warnings[0] ?? "", /dropped/);
});

test("planning lands cuts on lyric starts and beats and covers the whole track", () => {
  const decoded = decodeWav(clickTrack({ bpm: 120, durationSec: 40 }));
  const analysis = analyzeBeats(decoded.mono, decoded.sampleRate);
  const lyrics = parseLyrics(LRC, 40);
  const shots = planShots({ durationSec: 40, beats: analysis.beats, tempoBpm: analysis.tempoBpm, reliable: analysis.reliable, lyrics, shotBeats: 8 });
  assert.equal(shots[0]?.startSec, 0);
  assert.equal(shots.at(-1)?.endSec, 40);
  for (let i = 1; i < shots.length; i += 1) assert.equal(shots[i]?.startSec, shots[i - 1]?.endSec);
  for (const shot of shots.slice(1)) {
    if (shot.boundary === "lyric") assert.ok(lyrics.lines.some((l) => l.startSec === shot.startSec));
    else {
      assert.equal(shot.boundary, "beat");
      assert.ok(analysis.beats.some((b) => Math.abs(b - shot.startSec) < 0.002));
    }
    assert.ok(shot.endSec - shot.startSec >= 1.5 - 1e-9);
  }
});

test("an unreliable analysis plans on a time grid and marks shots unaligned", () => {
  const shots = planShots({
    durationSec: 40,
    beats: [],
    tempoBpm: 0,
    reliable: false,
    lyrics: { timing: "none", lines: [] },
  });
  assert.ok(shots.length >= 3);
  assert.ok(shots.every((s) => s.alignment === "unaligned"));
  assert.ok(shots.slice(1).every((s) => s.boundary === "time"));
});

test("planning rejects impossible shot limits", () => {
  assert.throws(
    () => planShots({ durationSec: 30, beats: [], tempoBpm: 0, reliable: false, lyrics: { timing: "none", lines: [] }, minShotSec: 5, maxShotSec: 6 }),
    /at least twice/,
  );
});

test("a person-supplied tempo fits the grid to that tempo and says so", () => {
  const decoded = decodeWav(clickTrack({ bpm: 100, durationSec: 20 }));
  const given = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 100 });
  assert.equal(given.tempoSource, "user");
  assert.equal(given.reliable, true);
  assert.ok(Math.abs(given.tempoBpm - 100) < 0.01, `tempo ${given.tempoBpm}`);
  const expected = truth(100, 0.3, 20);
  const worst = Math.max(...expected.map((t) => Math.min(...given.beats.map((b) => Math.abs(b - t)))));
  assert.ok(worst < 0.06, `worst beat error ${worst}`);
  assert.ok(given.warnings.some((w) => /supplied by the person/.test(w)));
  // The half-time reading of the same track is honoured when asked for: beats are every other click.
  const half = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 50 });
  assert.ok(Math.abs(half.tempoBpm - 50) < 0.01);
  assert.ok(Math.abs((half.beats[1] as number) - (half.beats[0] as number) - 1.2) < 0.03);
  // A known first beat fixes the phase.
  const phased = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 50, firstBeatSec: 0.9 });
  const offset = ((phased.beats[0] as number) - 0.9 + 1.2) % 1.2;
  assert.ok(Math.min(offset, 1.2 - offset) < 0.06, `phase offset ${offset}`);
  assert.equal(analyzeBeats(decoded.mono, decoded.sampleRate).tempoSource, "detected");
});

test("a supplied tempo and first beat give an exact rigid grid, not onsets snapped beat by beat", () => {
  // Click track with a known first beat at 0.3 s and a period of 60/110 s; the clicks are sample-exact.
  const decoded = decodeWav(clickTrack({ bpm: 110, durationSec: 20, offsetSec: 0.3 }));
  const period = 60 / 110;
  const exact = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 110, firstBeatSec: 0.3 });
  assert.equal(exact.tempoSource, "user");
  assert.ok(Math.abs((exact.beats[0] as number) - 0.3) < 0.0002, `first beat ${exact.beats[0]}`);
  exact.beats.forEach((beat, k) => assert.ok(Math.abs(beat - (0.3 + k * period)) < 0.0002, `beat ${k} at ${beat}`));
  // A first beat later than one period still lands on the same comb.
  const later = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 110, firstBeatSec: 0.3 + 3 * period });
  assert.ok(Math.abs((later.beats[0] as number) - 0.3) < 0.0002, `first beat ${later.beats[0]}`);
  // Without a first beat the phase is fitted once; every beat keeps the exact spacing.
  const fitted = analyzeBeats(decoded.mono, decoded.sampleRate, { tempoBpm: 110 });
  fitted.beats.slice(1).forEach((beat, k) => assert.ok(Math.abs(beat - (fitted.beats[k] as number) - period) < 0.0002, "rigid spacing"));
  const worst = Math.max(...fitted.beats.map((b, k) => Math.abs(b - (0.3 + k * period))));
  assert.ok(worst < 0.05, `fitted phase error ${worst}`);
});
