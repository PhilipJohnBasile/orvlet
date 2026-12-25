// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared helpers of the rows 1566, 1568 and 1569 scenarios for tests/fixtures/editor-design-rows-real-app.mjs
// (specs/audio-studio.md): the design canvas "Audio" row of the built app, driven through its
// controls against the task's own workspace, with the user's local Python and model folders.
//   ORVLET_AUDIO_PYTHON   Python with torch, transformers, demucs and mlx-audio (required for the model routes)
//   ORVLET_AUDIO_MODELS   folder holding the model folders (default ~/.orvlet/models)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { waitFor } from "./wave20-editor-library-helpers.mjs";

export const run = promisify(execFile);
export const sha = (data) => createHash("sha256").update(data).digest("hex");
const MODELS = process.env.ORVLET_AUDIO_MODELS ?? join(userInfo().homedir, ".orvlet", "models");
export const AUDIO_MODEL_FOLDERS = {
  musicgen: join(MODELS, "facebook--musicgen-small"),
  melRoformer: join(MODELS, "mlx-community--mel-roformer-kim-vocal-2-mlx"),
  htdemucs: join(MODELS, "facebook--htdemucs"),
  samAudio: join(MODELS, "mlx-community--sam-audio-base"),
  whisper: join(MODELS, "openai--whisper-tiny"),
};

/** Reads a RIFF WAV header: format, channels, rate, bits and frame count. */
export function wavInfo(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.toString("ascii", 0, 4), "RIFF");
  assert.equal(buffer.toString("ascii", 8, 12), "WAVE");
  let offset = 12;
  let fmt;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") fmt = { format: buffer.readUInt16LE(offset + 8), channels: buffer.readUInt16LE(offset + 10), sampleRate: buffer.readUInt32LE(offset + 12), bits: buffer.readUInt16LE(offset + 22) };
    if (id === "data") {
      assert.ok(fmt, "fmt chunk before data");
      const frames = size / (fmt.channels * (fmt.bits / 8));
      return { ...fmt, frames, seconds: frames / fmt.sampleRate, dataOffset: offset + 8, dataSize: size };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

/** RMS level of a 16-bit PCM WAV in dBFS. */
export function pcm16RmsDb(bytes) {
  const info = wavInfo(bytes);
  assert.equal(info.bits, 16);
  const buffer = Buffer.from(bytes);
  let sum = 0;
  const count = info.dataSize / 2;
  for (let i = 0; i < count; i += 1) {
    const v = buffer.readInt16LE(info.dataOffset + i * 2) / 32768;
    sum += v * v;
  }
  return 10 * Math.log10(sum / Math.max(1, count) + 1e-20);
}

/** Opens the task's design canvas and its Audio row; optionally saves the local routes through the form. */
export async function openAudioStudio(ctx, { routes } = {}) {
  const page = ctx.pageRef();
  await ctx.command("/design");
  await page.getByTestId("design-canvas").waitFor();
  await page.getByTestId("audio-studio").locator(":scope > summary").click();
  await page.getByTestId("audio-studio-tab-songs").waitFor();
  if (routes) {
    await page.getByTestId("audio-studio-routes").locator(":scope > summary").click();
    if (routes.python) await page.getByTestId("audio-studio-python").fill(routes.python);
    for (const [key, value] of Object.entries(routes.models ?? {})) await page.getByTestId(`audio-studio-model-${key}`).fill(value);
    await page.getByTestId("audio-studio-routes-save").click();
    await waitFor(async () => {
      const states = await routeStates(page);
      return Object.keys(routes.expectAvailable ?? {}).every((id) => states[id] === "yes");
    }, "configured audio routes to be available", 30_000);
    await page.getByTestId("audio-studio-routes").locator(":scope > summary").click();
  }
}

export async function routeStates(page) {
  return Object.fromEntries(
    await page.getByTestId("audio-studio-route").evaluateAll((items) => items.map((item) => [item.getAttribute("data-route-id"), item.getAttribute("data-available")])),
  );
}

export const requirePython = () => {
  const python = process.env.ORVLET_AUDIO_PYTHON;
  assert.ok(python, "Set ORVLET_AUDIO_PYTHON to the Python with the audio model packages");
  return python;
};

export const FFMPEG = ["-hide_banner", "-loglevel", "error", "-y"];
export const LOOPS = "/Library/Audio/Apple Loops/Apple/01 Hip Hop";

/** Float mono samples of a 16-bit PCM WAV (channels averaged). */
export function pcm16Mono(bytes) {
  const info = wavInfo(bytes);
  assert.equal(info.bits, 16);
  const buffer = Buffer.from(bytes);
  const out = new Float32Array(info.frames);
  for (let f = 0; f < info.frames; f += 1) {
    let sum = 0;
    for (let c = 0; c < info.channels; c += 1) sum += buffer.readInt16LE(info.dataOffset + (f * info.channels + c) * 2) / 32768;
    out[f] = sum / info.channels;
  }
  return out;
}

/** Scale-invariant SDR (dB) of `estimate` against `reference`, and their correlation. */
export function siSdr(reference, estimate) {
  const n = Math.min(reference.length, estimate.length);
  let dot = 0;
  let rr = 0;
  let ee = 0;
  for (let i = 0; i < n; i += 1) {
    dot += reference[i] * estimate[i];
    rr += reference[i] * reference[i];
    ee += estimate[i] * estimate[i];
  }
  const scale = dot / (rr + 1e-12);
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < n; i += 1) {
    const s = scale * reference[i];
    signal += s * s;
    noise += (estimate[i] - s) ** 2;
  }
  return { siSdrDb: 10 * Math.log10(signal / (noise + 1e-12)), correlation: dot / Math.sqrt(rr * ee + 1e-24), rmsDb: 10 * Math.log10(ee / Math.max(1, n) + 1e-20) };
}

/**
 * A 10 s test mix: a macOS system voice reading one sentence over Apple Loops drums and brass
 * (macOS licence; test use only), plus the voice and music alone as references, all 44.1 kHz
 * stereo 16-bit.
 */
export async function makeSpeechOverMusic(dir) {
  await mkdir(dir, { recursive: true });
  const sentence = "The morning light is rising slowly over the hills, and we carry our stories down the river.";
  await run("say", ["-v", "Samantha", "-o", join(dir, "voice.aiff"), sentence]);
  const out = (name) => join(dir, name);
  const pcm = ["-t", "10", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le"];
  await run("ffmpeg", [...FFMPEG, "-i", out("voice.aiff"), "-af", "adelay=500|500,apad=whole_dur=10", ...pcm, out("voice.wav")]);
  await run("ffmpeg", [...FFMPEG, "-i", join(LOOPS, "Safe And Sound Beat.caf"), "-i", join(LOOPS, "Safe And Sound Brass.caf"), "-filter_complex", "[0:a][1:a]amix=inputs=2:normalize=0,volume=0.35[m]", "-map", "[m]", ...pcm, out("music.wav")]);
  await run("ffmpeg", [...FFMPEG, "-i", out("voice.wav"), "-i", out("music.wav"), "-filter_complex", "[0:a][1:a]amix=inputs=2:normalize=0:duration=first[a]", "-map", "[a]", ...pcm, out("mix.wav")]);
  return { mix: out("mix.wav"), voice: out("voice.wav"), music: out("music.wav"), drumsLoop: join(LOOPS, "Safe And Sound Beat.caf"), sentence };
}

export const chooseFile = (ctx, path) => ctx.appRef().evaluate(({ dialog }, chosen) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
}, path);

/**
 * A two-speaker dialogue (macOS system voices Samantha and Daniel, three lines) over quiet Apple
 * Loops music, 12 s, 44.1 kHz stereo 16-bit; the lines and their spans are returned as truth.
 */
export async function makeDialogue(dir) {
  await mkdir(dir, { recursive: true });
  const lines = [
    { voice: "Samantha", atMs: 500, text: "Good morning, the boats are leaving the harbour early today." },
    { voice: "Daniel", atMs: 4600, text: "Then we should hurry down to the quay before the tide turns." },
    { voice: "Samantha", atMs: 8600, text: "I will bring the map and the warm coats." },
  ];
  const pcm = ["-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le"];
  const inputs = [];
  const filters = [];
  for (const [index, line] of lines.entries()) {
    const aiff = join(dir, `line${index + 1}.aiff`);
    await run("say", ["-v", line.voice, "-o", aiff, line.text]);
    inputs.push("-i", aiff);
    filters.push(`[${index}:a]aformat=sample_rates=44100:channel_layouts=stereo,adelay=${line.atMs}|${line.atMs}[v${index}]`);
  }
  inputs.push("-i", join(LOOPS, "Safe And Sound Brass.caf"));
  filters.push(`[${lines.length}:a]aloop=loop=-1:size=2e6,volume=0.12,atrim=0:12[bg]`);
  filters.push(`${lines.map((_, index) => `[v${index}]`).join("")}[bg]amix=inputs=${lines.length + 1}:normalize=0:duration=longest,atrim=0:12[a]`);
  const mix = join(dir, "dialogue.wav");
  await run("ffmpeg", [...FFMPEG, ...inputs, "-filter_complex", filters.join(";"), "-map", "[a]", "-t", "12", ...pcm, mix]);
  return { mix, lines };
}

