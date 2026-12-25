// Synthetic fixtures for the music-video tests: a click track of known tempo, white noise, and
// small solid PNGs. Nothing here records or captures live audio or video.
import { PNG } from "pngjs";
import { encodeWav16 } from "../src/music-video/wav.ts";

export function clickTrack(options: { bpm: number; durationSec: number; offsetSec?: number; sampleRate?: number }): Uint8Array {
  const sampleRate = options.sampleRate ?? 22050;
  const offset = options.offsetSec ?? 0.3;
  const samples = new Float32Array(Math.floor(options.durationSec * sampleRate));
  let seed = 1;
  const noise = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5;
  const period = 60 / options.bpm;
  for (let t = offset; t < options.durationSec; t += period) {
    const start = Math.round(t * sampleRate);
    for (let k = 0; k < 1500 && start + k < samples.length; k += 1) {
      samples[start + k] += Math.sin((2 * Math.PI * (120 + 60 * Math.exp(-k / 200)) * k) / sampleRate) * Math.exp(-k / 500) * 0.9 + noise() * 0.3 * Math.exp(-k / 300);
    }
  }
  for (let t = offset + period / 2; t < options.durationSec; t += period) {
    const start = Math.round(t * sampleRate);
    for (let k = 0; k < 400 && start + k < samples.length; k += 1) samples[start + k] += noise() * 0.15 * Math.exp(-k / 100);
  }
  return encodeWav16(samples, sampleRate);
}

export function whiteNoise(durationSec: number, sampleRate = 22050): Uint8Array {
  let seed = 7;
  const samples = new Float32Array(Math.floor(durationSec * sampleRate)).map(() => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 0.6);
  return encodeWav16(samples, sampleRate);
}

export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

export const LRC = [
  "[ar:Orvlet test]",
  "[00:01.00]Hello from the first line",
  "[00:05.50]Second line arrives here",
  "[00:09.20]Third line of the song",
  "[00:14.00]Last line fades out",
].join("\n");
