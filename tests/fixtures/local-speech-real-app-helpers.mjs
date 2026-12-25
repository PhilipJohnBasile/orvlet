// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Audio helpers of the local speech real-app fixture (tests/fixtures/local-speech-real-app.row1271.mjs):
// macOS system-voice clips (`say`, not a person), SenseVoice transcription of kept WAVs through the
// built CLI, and the median-pitch comparison of voice profile renderings with their reference clips.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseWav } from "../../packages/shared/src/audio-edit/wav.ts";

/** A 16 kHz mono WAV of a macOS system voice (no microphone). */
export function say(path, text, voice = "Samantha") {
  const result = spawnSync("/usr/bin/say", ["-v", voice, "--data-format=LEI16@16000", "-o", path, text]);
  assert.equal(result.status, 0, String(result.stderr));
}

/** Median fundamental frequency (Hz) of the voiced 40 ms frames, by normalized autocorrelation
 * (the same measure as apps/orvlet-cli/packages/cli/test/speech-command.row1271.test.ts). */
export function medianPitch(audio) {
  const x = audio.channels[0];
  const rate = audio.sampleRate;
  const frame = Math.round(0.04 * rate);
  const minLag = Math.floor(rate / 400);
  const maxLag = Math.ceil(rate / 70);
  const pitches = [];
  for (let start = 0; start + frame + maxLag < x.length; start += frame) {
    let energy = 0;
    for (let i = 0; i < frame; i += 1) energy += x[start + i] ** 2;
    if (Math.sqrt(energy / frame) < 0.02) continue;
    let bestLag = 0;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let sum = 0;
      let e2 = 0;
      for (let i = 0; i < frame; i += 1) {
        sum += x[start + i] * x[start + i + lag];
        e2 += x[start + i + lag] ** 2;
      }
      const r = sum / Math.sqrt(energy * e2 + 1e-12);
      if (r > best) {
        best = r;
        bestLag = lag;
      }
    }
    if (best > 0.6 && bestLag > 0) pitches.push(rate / bestLag);
  }
  pitches.sort((a, b) => a - b);
  return pitches.length ? Math.round(pitches[Math.floor(pitches.length / 2)] * 10) / 10 : 0;
}

export const pitchOf = async (wav) => medianPitch(parseWav(new Uint8Array(await readFile(wav))));

/** SenseVoice on kept WAVs, through the same built CLI the app runs. */
export function speechChecks({ cli, senseVoiceDir, python }) {
  function hear(wav, env) {
    const run = spawnSync(process.execPath, [cli, "speech", "transcribe", "--route", "sensevoice", "--model-dir", senseVoiceDir, "--audio", wav, "--language", "en", "--json"], {
      encoding: "utf8",
      env: { ...env, ORVLET_AUDIO_PYTHON: python },
      timeout: 180_000,
    });
    if (run.status !== 0) return { error: run.stderr.trim().split("\n").filter((line) => !line.startsWith("(")).at(0) ?? `exit ${run.status}` };
    return { text: JSON.parse(run.stdout.trim().split("\n").at(-1)).text };
  }
  /** Every WAV the app kept (ORVLET_LOCAL_SPEECH_TEST_KEEP_DIR), with its request, pitch and what SenseVoice heard. */
  async function collectKept(dir, env) {
    if (!existsSync(dir)) return [];
    const names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
    const kept = [];
    for (const name of names) {
      const meta = JSON.parse(await readFile(join(dir, name), "utf8"));
      const wav = join(dir, name.replace(/\.json$/u, ".wav"));
      kept.push({
        file: wav,
        bytes: (await stat(wav)).size,
        text: meta.request.text,
        route: meta.route,
        profileId: meta.request.profileId ?? null,
        seconds: meta.seconds,
        sampleRate: meta.sampleRate,
        espeakFallback: meta.espeakFallback,
        medianPitchHz: await pitchOf(wav),
        heardBySenseVoice: hear(wav, env),
      });
    }
    return kept;
  }
  return { hear, collectKept };
}

/**
 * Median pitch of the two reference clips and of every kept rendering of each profile, and whether
 * each profile's speech follows its own reference (synthetic system voices, not a person).
 */
export async function comparePitch(kept, imported, recorded) {
  const spoken = (id) => kept.filter((entry) => entry.route === "qwen3-tts-clone" && entry.profileId === id);
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
  const pitch = {
    referenceImportedHz: await pitchOf(imported.file),
    referenceRecordedHz: await pitchOf(recorded.file),
    outputImportedHz: spoken(imported.profileId).map((entry) => entry.medianPitchHz),
    outputRecordedHz: spoken(recorded.profileId).map((entry) => entry.medianPitchHz),
  };
  const outImported = median(pitch.outputImportedHz);
  const outRecorded = median(pitch.outputRecordedHz);
  pitch.verdict = {
    referencesDiffer: pitch.referenceImportedHz > pitch.referenceRecordedHz * 1.3,
    importedOutputCloserToItsReference: Math.abs(outImported - pitch.referenceImportedHz) < Math.abs(outImported - pitch.referenceRecordedHz),
    recordedOutputCloserToItsReference: Math.abs(outRecorded - pitch.referenceRecordedHz) < Math.abs(outRecorded - pitch.referenceImportedHz),
    importedOutputHigherThanRecorded: outImported > outRecorded * 1.2,
  };
  return pitch;
}
