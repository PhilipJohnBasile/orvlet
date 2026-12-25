// Real ffmpeg-generated WAV fixtures for the local speech output guards
// (specs/local-speech-output-guards-row-2024.md). The manifest records the exact commands and the
// measured numbers; this test re-measures the committed files and checks the decision table.
// Run with: pnpm exec tsx --test packages/services/test/speechOutputGuardWav.row2024.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeSpeechWav,
  decodeSpeechWav,
  evaluateSpeechTake,
  expectedSpeechSeconds,
  resolveSpeechOutputGuardSettings,
} from "../src/local-speech/speechOutputGuard.js";

const DIR = join(import.meta.dirname, "fixtures", "speech-guard-row2024");
const SETTINGS = resolveSpeechOutputGuardSettings({});
const TEXT = "This is a short sentence.";
const EXPECTED = expectedSpeechSeconds(TEXT);

function analyze(file: string) {
  return analyzeSpeechWav(decodeSpeechWav(new Uint8Array(readFileSync(join(DIR, file)))), SETTINGS);
}

function decide(file: string, expected = EXPECTED) {
  const analysis = analyze(file);
  return { analysis, decision: evaluateSpeechTake({ analysis, expectedSeconds: expected, settings: SETTINGS }) };
}

function near(actual: number, expected: number, tolerance: number, label: string) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, measured ${actual}`);
}

test("row 2024: ffmpeg WAV fixtures decode as 24 kHz mono 16-bit", () => {
  for (const file of [
    "clear-tone-220hz-2s.wav",
    "silent-1.5s.wav",
    "short-220hz-0.4s.wav",
    "high-tone-440hz-2s.wav",
    "ends-in-silence-220hz-0.8s-plus-2s.wav",
    "octave-jump-220hz-then-440hz-2s.wav",
  ]) {
    const wav = decodeSpeechWav(new Uint8Array(readFileSync(join(DIR, file))));
    assert.equal(wav.sampleRate, 24_000, file);
    assert.equal(wav.channels, 1, file);
    assert.ok(wav.samples.length > 0, file);
  }
});

test("row 2024: a clear 220 Hz take passes; measured dBFS, duration and pitch match the manifest", () => {
  const { analysis, decision } = decide("clear-tone-220hz-2s.wav");
  near(analysis.durationSeconds, 2, 0.001, "duration");
  near(analysis.rmsDbfs, -31.53, 0.1, "RMS dBFS");
  near(analysis.voicedSeconds, 2, 0.02, "voiced seconds");
  near(analysis.medianPitchHz ?? 0, 220.95, 0.5, "median pitch");
  near(EXPECTED, 2.143, 0.01, "expected seconds");
  assert.deepEqual(decision, { decision: "accept", reason: "clear" });
});

test("row 2024: digital silence is stopped, not redrawn", () => {
  const { analysis, decision } = decide("silent-1.5s.wav");
  near(analysis.durationSeconds, 1.5, 0.001, "duration");
  assert.equal(analysis.rmsDbfs, -120);
  assert.equal(analysis.voicedSeconds, 0);
  assert.equal(analysis.medianPitchHz, null);
  assert.deepEqual(decision, { decision: "stop", reason: "silent-take" });
});

test("row 2024: a 0.4 s take against 2.14 s of text is a short reply", () => {
  const { analysis, decision } = decide("short-220hz-0.4s.wav");
  near(analysis.durationSeconds, 0.4, 0.001, "duration");
  near(analysis.voicedSeconds, 0.4, 0.02, "voiced seconds");
  assert.ok(analysis.voicedSeconds < EXPECTED * SETTINGS.shortReplyRatio);
  assert.deepEqual(decision, { decision: "redraw", reason: "short-reply" });
});

test("row 2024: 2 s of trailing silence after 0.8 s of speech is an ended-in-silence reply", () => {
  const { analysis, decision } = decide("ends-in-silence-220hz-0.8s-plus-2s.wav");
  near(analysis.durationSeconds, 2.8, 0.001, "duration");
  near(analysis.trailingSilenceSeconds, 2, 0.03, "trailing silence");
  assert.ok(analysis.trailingSilenceSeconds >= SETTINGS.silenceMs / 1_000);
  assert.deepEqual(decision, { decision: "redraw", reason: "ended-in-silence" });
});

test("row 2024: a 220→440 Hz octave jump is a pitch-register redraw", () => {
  const { analysis, decision } = decide("octave-jump-220hz-then-440hz-2s.wav");
  near(analysis.startPitchHz ?? 0, 220.95, 1, "start pitch");
  near(analysis.endPitchHz ?? 0, 440.47, 2, "end pitch");
  near(analysis.pitchJumpSemitones, 11.94, 0.2, "semitone jump");
  assert.ok(analysis.pitchJumpSemitones >= SETTINGS.pitchJumpSemitones);
  assert.deepEqual(decision, { decision: "redraw", reason: "pitch-register-jump" });
});

test("row 2024: a steady 440 Hz take alone is clear; the reference pitch makes the register jump visible", () => {
  const alone = analyze("high-tone-440hz-2s.wav");
  near(alone.medianPitchHz ?? 0, 440.47, 2, "median pitch");
  assert.deepEqual(evaluateSpeechTake({ analysis: alone, expectedSeconds: EXPECTED, settings: SETTINGS }), { decision: "accept", reason: "clear" });
  const withReference = analyzeSpeechWav(decodeSpeechWav(new Uint8Array(readFileSync(join(DIR, "high-tone-440hz-2s.wav")))), SETTINGS, 220.95);
  near(withReference.pitchJumpSemitones, 11.94, 0.2, "reference semitone jump");
  assert.deepEqual(
    evaluateSpeechTake({ analysis: withReference, expectedSeconds: EXPECTED, settings: SETTINGS }),
    { decision: "redraw", reason: "pitch-register-jump" },
  );
});

test("row 2024: the manifest's recorded decisions are the measured decisions", () => {
  const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as {
    measured: Record<string, { decision: string; reason: string }>;
  };
  for (const [file, recorded] of Object.entries(manifest.measured)) {
    const expected = file.startsWith("short-") ? EXPECTED : file.startsWith("ends-in-silence") ? 1.4 : EXPECTED;
    const decision = decide(file, expected).decision;
    assert.equal(decision.decision, recorded.decision, `${file} decision`);
    assert.equal(decision.reason, recorded.reason, `${file} reason`);
  }
});
