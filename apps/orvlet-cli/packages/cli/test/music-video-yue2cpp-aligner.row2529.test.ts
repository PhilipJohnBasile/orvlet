// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/music-video-yue2cpp-aligner.row2529.test.ts
// Row 2529: `orvlet music generate --yue-synth` (yue2.cpp) and `music-video plan --align-qwen3`
// (local Qwen3-ForcedAligner) with stub executables: the request yue2.cpp receives, the result fields,
// option refusals, and word timings from the aligner helper turned into aligned lyric lines.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeWav } from "@orvlet/shared/audio-edit";
import { runMusicCommand } from "../src/music/music-command.ts";
import { alignLyricLines } from "../src/music-video/lyric-align.ts";
import { QWEN3_ALIGNER_HELPER, qwen3WindowAligner } from "../src/music-video/qwen3-aligner.ts";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

async function callMusic(argv: string[], env: NodeJS.ProcessEnv, cwd: string) {
  let stdout = "";
  let stderr = "";
  const ctx = {
    argv: ["music", ...argv],
    stdout: { write: (chunk: string) => ((stdout += chunk), true) },
    stderr: { write: (chunk: string) => ((stderr += chunk), true) },
  } as unknown as Parameters<typeof runMusicCommand>[0];
  const code = await runMusicCommand(ctx, argv, { env, cwd: () => cwd } as unknown as Parameters<typeof runMusicCommand>[2]);
  return { code, stdout, stderr };
}

function tone(seconds: number, rate = 48_000): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i += 1) samples[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / rate);
  return encodeWav({ sampleRate: rate, channels: [samples] });
}

test("music generate --yue-synth runs yue2.cpp with a request file and reports the song", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-yue2cpp-"));
  try {
    const models = join(dir, "YuE2-GGUF");
    await mkdir(models);
    await writeFile(join(models, "YuE2-3B-Q8_0.gguf"), "main");
    await writeFile(join(models, "YuE2-Vae-F32.gguf"), "vae");
    const wav = join(dir, "fixture.wav");
    await writeFile(wav, tone(12));
    const seen = join(dir, "seen-request.json");
    const synth = join(dir, "yue-synth");
    await writeFile(
      synth,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --request) cp "$2" "${seen}"; shift 2;; --out) cp "${wav}" "$2"; shift 2;; *) shift;; esac; done\n`,
    );
    await chmod(synth, 0o755);
    await writeFile(join(dir, "lyrics.txt"), "[Verse]\nLanterns on the road\n[Chorus]\nSing it home\n");
    const result = await callMusic(
      ["generate", "--model-dir", models, "--yue-synth", synth, "--style", "indie pop, warm vocal", "--lyrics-file", "lyrics.txt", "--duration", "60", "--seed", "7", "--out", "song.wav", "--json"],
      {},
      dir,
    );
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout.trim()) as { model: string; seconds: number; licence: string; outSha256: string };
    assert.match(json.model, /yue2\.cpp/u);
    assert.match(json.licence, /CC-BY-NC-4\.0/u);
    assert.ok(Math.abs(json.seconds - 12) < 0.01);
    const request = JSON.parse(await readFile(seen, "utf8")) as Record<string, unknown>;
    assert.deepEqual(
      { style: request.style, cot: request.cot, duration: request.duration, seed: request.seed, lm_seed: request.lm_seed, output_format: request.output_format },
      { style: "indie pop, warm vocal", cot: "full", duration: 60, seed: 7, lm_seed: 7, output_format: "wav16" },
    );
    assert.match(String(request.lyrics), /^\[Verse\]/u);
    assert.equal(await stat(join(dir, "song.wav.request.json")).catch(() => null), null, "the request file is removed");
    const refused = await callMusic(["generate", "--model-dir", models, "--yue-synth", synth, "--style", "x", "--lyrics-file", "lyrics.txt", "--duration", "5", "--out", "b.wav"], {}, dir);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /--duration must be between 10 and 300/u);
    const missing = await callMusic(["generate", "--model-dir", dir, "--yue-synth", synth, "--style", "x", "--lyrics-file", "lyrics.txt", "--out", "c.wav"], {}, dir);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /model-missing/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Qwen3-ForcedAligner helper refuses non-loopback connections and reads the transcript from a file", () => {
  assert.match(QWEN3_ALIGNER_HELPER, /network refused: the aligner runs offline/u);
  assert.match(QWEN3_ALIGNER_HELPER, /--text-file/u);
  assert.match(QWEN3_ALIGNER_HELPER, /HF_HUB_OFFLINE/u);
});

test("qwen3WindowAligner turns helper word timings into aligned lines; zero-length words count as not heard", { skip: !hasFfmpeg && "ffmpeg is not installed" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-qwen3-align-"));
  try {
    const audio = join(dir, "song.wav");
    await writeFile(audio, tone(20, 16_000));
    // A stub Python: prints one timed word per supplied word, 0.5 s apart; "silent" gets no duration.
    const python = join(dir, "python");
    await writeFile(
      python,
      `#!/usr/bin/env python3\nimport json, sys\nargs = sys.argv[1:]\ntext = open(args[args.index("--text-file") + 1]).read().split()\nprint(json.dumps({"event": "start"}))\nprint(json.dumps({"event": "words", "words": [{"text": w, "start": 1 + i * 0.5, "end": 1 + i * 0.5 + (0 if w == "silent" else 0.4)} for i, w in enumerate(text)]}))\n`,
    );
    await chmod(python, 0o755);
    const align = qwen3WindowAligner({ python, modelDir: dir, audioFile: audio });
    const outcome = await alignLyricLines({
      lines: [
        { id: "l1", text: "lanterns on the road", startSec: 0, endSec: 5 },
        { id: "l2", text: "a silent line", startSec: 5, endSec: 10 },
      ],
      durationSec: 20,
      align,
    });
    assert.ok(outcome.aligned.has("l1"));
    assert.ok(!outcome.aligned.has("l2"), "a line with a zero-length word keeps its estimate");
    const first = outcome.lines.find((line) => line.id === "l1") as { startSec: number; endSec: number };
    assert.equal(first.startSec, 1);
    assert.equal(first.endSec, 2.9);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
