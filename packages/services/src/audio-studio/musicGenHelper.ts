// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Python source of the local MusicGen route (specs/audio-studio.md, "Song generation route"). It is
// written next to each job and hashed into the song's provenance. It loads the model from the local
// folder only (HF_HUB_OFFLINE=1), generates instrumental audio for the prompt and writes a 16-bit
// mono WAV at the model's sampling rate. One JSON object per stdout line.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWav } from "@orvlet/shared/music-arrangement";
import { runAudioProcess, stderrTail } from "./audioProcess.js";

export const MUSICGEN_HELPER_SOURCE = String.raw`# Orvlet MusicGen helper (specs/audio-studio.md).
import argparse, hashlib, json, sys, time, wave


def emit(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--model-dir", required=True)
    p.add_argument("--prompt", required=True)
    p.add_argument("--seconds", type=float, required=True)
    p.add_argument("--seed", type=int, required=True)
    p.add_argument("--output", required=True)
    a = p.parse_args()
    import numpy as np
    import torch
    from transformers import AutoProcessor, MusicgenForConditionalGeneration

    emit(event="start", weightsSha256=sha256(a.model_dir + "/model.safetensors"))
    t = time.time()
    torch.manual_seed(a.seed)
    processor = AutoProcessor.from_pretrained(a.model_dir, local_files_only=True)
    model = MusicgenForConditionalGeneration.from_pretrained(a.model_dir, local_files_only=True)
    model.eval()
    rate = int(model.config.audio_encoder.sampling_rate)
    frame_rate = int(model.config.audio_encoder.frame_rate)
    tokens = int(round(a.seconds * frame_rate)) + 3
    emit(event="plan", tokens=tokens, sampleRate=rate, seconds=a.seconds)
    inputs = processor(text=[a.prompt], padding=True, return_tensors="pt")
    with torch.no_grad():
        audio = model.generate(**inputs, do_sample=True, guidance_scale=3.0, max_new_tokens=tokens)
    y = audio[0, 0].float().cpu().numpy()
    n = int(round(a.seconds * rate))
    y = y[:n]
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    if peak > 0.99:
        y = y * (0.99 / peak)
    pcm = (np.clip(y, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(a.output, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())
    emit(event="done", seconds=round(time.time() - t, 3), frames=int(pcm.shape[0]), sampleRate=rate)


main()
`;

export async function runMusicGenSynthesis(input: {
  pythonPath: string;
  modelDir: string;
  prompt: string;
  seconds: number;
  seed: number;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}): Promise<{ wavBytes: Uint8Array; sampleRate: number; seconds: number; weightsSha256: string; helperSha256: string }> {
  const work = await mkdtemp(join(tmpdir(), "orvlet-musicgen-"));
  try {
    const helper = join(work, "musicgen.py");
    await writeFile(helper, MUSICGEN_HELPER_SOURCE);
    const output = join(work, "song.wav");
    let weightsSha256 = "";
    let ran = 0;
    const run = await runAudioProcess({
      file: input.pythonPath,
      args: [
        "-I",
        helper,
        "--model-dir",
        input.modelDir,
        "--prompt",
        input.prompt,
        "--seconds",
        String(input.seconds),
        "--seed",
        String(input.seed),
        "--output",
        output,
      ],
      env: input.env,
      signal: input.signal,
      timeoutMs: 20 * 60_000,
      onEvent: (event) => {
        if (event.event === "start") weightsSha256 = String(event.weightsSha256 ?? "");
        if (event.event === "done") ran = Number(event.seconds ?? 0);
      },
    });
    if (run.code !== 0) {
      throw new Error(`MusicGen exited with code ${String(run.code)}. ${stderrTail(run.stderr)}`.trim());
    }
    const wavBytes = new Uint8Array(await readFile(output));
    return {
      wavBytes,
      sampleRate: parseWav(wavBytes).sampleRate,
      seconds: ran,
      weightsSha256,
      helperSha256: createHash("sha256").update(MUSICGEN_HELPER_SOURCE).digest("hex"),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
