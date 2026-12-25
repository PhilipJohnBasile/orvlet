// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/wave5MediaRoutes.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SongDetail } from "@orvlet/shared/audio-studio";
import { encodePcm16Wav } from "@orvlet/shared/dubbing-project";
import { readSplatPly } from "@orvlet/shared/splat-ply";
import {
  AutoObjectMaskService,
  Flux2KleinEditService,
  ImageEditStepCache,
  ImageWorkerError,
} from "../src/image/index.js";
import {
  IdolSplatError,
  IdolSplatService,
  LtxVideoWorkerError,
  LtxVideoWorkerService,
  parseBinarySplat,
} from "../src/media/index.js";
import { applyWavTempoMetadata, exportWavBytesToMp3, findFfmpegExecutable } from "../src/audio-studio/audioExport.js";
import { describeExtendedAudioRoutes } from "../src/audio-studio/audioRoutes.js";
import { createAudioStudio } from "../src/audio-studio/audioStudio.js";
import { runMossSoundEffect } from "../src/audio-studio/mossSoundEffectHelper.js";
import { runYue2VocalSynthesis } from "../src/audio-studio/yue2Helper.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const REAL_VENV_PYTHON = process.env.ORVLET_LTX_PYTHON ?? "";
const REAL_MLX_PYTHON = process.env.ORVLET_MLXMEDIA_PYTHON ?? "";

async function firstAvailablePython(): Promise<string> {
  for (const candidate of [REAL_VENV_PYTHON, REAL_MLX_PYTHON, "/opt/homebrew/bin/python3", "/usr/bin/python3"]) {
    if (!candidate) continue;
    try {
      const { access, constants } = await import("node:fs/promises");
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return "python3";
}

/** Creates an executable python wrapper that runs real Python with a stub package path prepended before target `-I` script. */
async function createShimPython(dir: string, realPython: string, stubModulesDir: string): Promise<string> {
  const shim = join(dir, "shim-python");
  const script = `#!/bin/sh
if [ "$1" = "-I" ]; then shift; fi
TARGET="$1"
shift
exec "${realPython}" -c '
import os, runpy, sys
sys.path.insert(0, ${JSON.stringify(stubModulesDir)})
target = sys.argv[1]
sys.argv = [target] + sys.argv[2:]
runpy.run_path(target, run_name="__main__")
' "$TARGET" "$@"
`;
  await writeFile(shim, script, "utf8");
  await chmod(shim, 0o755);
  return shim;
}

function makeToneWav(seconds = 1, rate = 24_000): Uint8Array {
  const frames = Math.round(seconds * rate);
  const channel = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) channel[i] = 0.25 * Math.sin((2 * Math.PI * 330 * i) / rate);
  return encodePcm16Wav({ sampleRate: rate, channels: [channel] });
}

test("Row #2591: FLUX.2 Klein edit supports references/strength/guidance, offline guard, symlink containment, and refuses text-only models", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2591-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  const stubs = join(base, "stubs");
  const kleinModel = join(base, "models", "flux2-klein");
  const textOnlyModel = join(base, "models", "sd-textonly");
  await mkdir(ws, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(stubs, { recursive: true });
  await mkdir(kleinModel, { recursive: true });
  await mkdir(textOnlyModel, { recursive: true });

  await writeFile(join(kleinModel, "model_index.json"), JSON.stringify({ _class_name: "Flux2KleinPipeline" }));
  await writeFile(join(textOnlyModel, "model_index.json"), JSON.stringify({ _class_name: "StableDiffusionPipeline" }));
  await writeFile(join(ws, "ref1.png"), PNG_1X1);
  await writeFile(join(ws, "ref2.png"), PNG_1X1);
  await writeFile(join(outside, "escape.png"), PNG_1X1);
  await symlink(join(outside, "escape.png"), join(ws, "bad-link.png"));

  // Install offline stub diffusers + torch + PIL so the real worker logic runs end-to-end.
  await writeFile(join(stubs, "PIL.py"), `
class _DummyImg:
    def __init__(self, size=(64, 64)):
        self.size = size
    def convert(self, _mode):
        return self
    def save(self, path, format="PNG"):
        with open(path, "wb") as f:
            f.write(${JSON.stringify(PNG_1X1.toString("base64"))} and __import__("base64").b64decode(${JSON.stringify(PNG_1X1.toString("base64"))}))

class Image:
    @staticmethod
    def open(_path):
        return _DummyImg()
`);
  await writeFile(join(stubs, "torch.py"), `
import os
bfloat16 = "bfloat16"
float32 = "float32"
class backends:
    class mps:
        @staticmethod
        def is_available():
            return False
class cuda:
    @staticmethod
    def is_available():
        return False
class Generator:
    def __init__(self, device="cpu"):
        self.device = device
    def manual_seed(self, seed):
        self.seed = seed
        return self
def save(obj, path):
    with open(path, "wb") as f:
        f.write(b"LATENT:" + str(obj.get("step", 0)).encode())
def load(path, map_location="cpu", weights_only=True):
    return {"step": 2, "latents": b"cached-latent"}
`);
  await writeFile(join(stubs, "diffusers.py"), `
import json, os
from PIL import _DummyImg
class _Result:
    def __init__(self):
        self.images = [_DummyImg()]
class Flux2KleinPipeline:
    @classmethod
    def from_pretrained(cls, model_dir, **kwargs):
        assert kwargs.get("local_files_only") is True, "must enforce local_files_only=True"
        assert os.environ.get("HF_HUB_OFFLINE") == "1"
        assert "HTTP_PROXY" not in os.environ
        assert "NODE_OPTIONS" not in os.environ
        return cls()
    def to(self, _device):
        return self
    def __call__(self, prompt, image=None, height=1024, width=1024, num_inference_steps=4, guidance_scale=4.0, generator=None, latents=None, callback_on_step_end=None):
        assert image is not None and isinstance(image, list) and len(image) == 2
        if callback_on_step_end:
            for s in range(num_inference_steps):
                callback_on_step_end(self, s, s, {"latents": b"step-latent"})
        return _Result()
`);

  const realPy = await firstAvailablePython();
  const shimPy = await createShimPython(base, realPy, stubs);
  const stepCache = new ImageEditStepCache({ maxEntries: 4, cacheDir: join(base, "ts-cache") });
  const stepCacheDir = join(base, "py-cache");
  const service = new Flux2KleinEditService({ stepCache, stepCacheDir });

  // Symlink escape refused before spawning Python
  await assert.rejects(
    service.edit({
      pythonPath: shimPy,
      modelDir: kleinModel,
      prompt: "turn into watercolor",
      referenceImagePath: join(ws, "bad-link.png"),
      outputPath: join(ws, "out.png"),
      allowedRoot: ws,
      width: 64,
      height: 64,
    }),
    (err: unknown) => err instanceof ImageWorkerError && err.code === "path-outside-root",
  );

  // Text-only pipeline cleanly refused with edit-unsupported-by-model
  await assert.rejects(
    service.edit({
      pythonPath: shimPy,
      modelDir: textOnlyModel,
      prompt: "edit lighting",
      referenceImagePath: join(ws, "ref1.png"),
      outputPath: join(ws, "out.png"),
      allowedRoot: ws,
      width: 64,
      height: 64,
    }),
    (err: unknown) => err instanceof ImageWorkerError && err.code === "edit-unsupported-by-model",
  );

  // First FLUX.2 Klein multi-ref edit (cache miss -> populates cache + emits progress)
  const progress: number[] = [];
  const res1 = await service.edit(
    {
      pythonPath: shimPy,
      modelDir: kleinModel,
      prompt: "warm cinematic sunset lighting",
      referenceImagePath: join(ws, "ref1.png"),
      referenceImages: [join(ws, "ref1.png"), join(ws, "ref2.png")],
      strength: 0.7,
      guidance: 3.5,
      steps: 4,
      seed: 42,
      width: 64,
      height: 64,
      outputPath: join(ws, "edited1.png"),
      allowedRoot: ws,
    },
    {
      env: { HTTP_PROXY: "http://127.0.0.1:8888", NODE_OPTIONS: "--inspect" },
      onProgress: (step) => progress.push(step),
    },
  );
  assert.equal(res1.modelClass, "Flux2KleinPipeline");
  assert.equal(res1.referenceCount, 2);
  assert.equal(res1.cacheHit, false);
  assert.deepEqual(progress, [1, 2, 3, 4]);

  // Repeat edit with identical prompt/seed/references hits bounded cache cleanly
  const res2 = await service.edit({
    pythonPath: shimPy,
    modelDir: kleinModel,
    prompt: "  warm cinematic   sunset lighting ",
    referenceImagePath: join(ws, "ref1.png"),
    referenceImages: [join(ws, "ref1.png"), join(ws, "ref2.png")],
    strength: 0.7,
    guidance: 3.5,
    steps: 4,
    seed: 42,
    width: 64,
    height: 64,
    outputPath: join(ws, "edited2.png"),
    allowedRoot: ws,
  });
  assert.equal(res2.cacheHit, true);
  assert.equal(res2.resumedFromStep, 2);
  assert.ok(stepCache.stats().hits >= 1);
});

test("Row #2629: AutoObjectMaskService generates binary PNG + bbox + fallback method, and ImageEditStepCache evicts/verifies integrity", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2629-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  await mkdir(ws, { recursive: true });
  await mkdir(outside, { recursive: true });

  // Bounded cache LRU + byte eviction + tamper detection
  const cache = new ImageEditStepCache({ maxEntries: 2, maxBytes: 128, cacheDir: join(base, "cache") });
  const k1 = ImageEditStepCache.computeKey({ modelId: "m", prompt: "a", seed: 1, width: 64, height: 64, steps: 4, guidance: 3, stepIndex: 2 });
  const k2 = ImageEditStepCache.computeKey({ modelId: "m", prompt: "b", seed: 1, width: 64, height: 64, steps: 4, guidance: 3, stepIndex: 2 });
  const k3 = ImageEditStepCache.computeKey({ modelId: "m", prompt: "c", seed: 1, width: 64, height: 64, steps: 4, guidance: 3, stepIndex: 2 });
  const e1 = await cache.put(k1, 2, new Uint8Array(60).fill(1));
  await cache.put(k2, 2, new Uint8Array(60).fill(2));
  assert.equal((await cache.get(k1)).hit, true); // touch k1 so k2 is LRU
  await cache.put(k3, 2, new Uint8Array(60).fill(3)); // evicts k2 (maxEntries=2 and 60+60+60 > 128)
  assert.equal((await cache.get(k2)).hit, false);
  assert.equal((await cache.get(k1)).hit, true);
  assert.equal(cache.stats().evictions, 1);

  // Tampering on disk turns next read into clean miss + corruption increment
  await writeFile(e1.filePath!, new Uint8Array(60).fill(9));
  assert.equal((await cache.get(k1)).hit, false);
  assert.equal(cache.stats().corruptions, 1);

  // Real numpy + PIL saliency fallback if a real scientific venv exists on this Mac
  const py = await firstAvailablePython();
  const hasRealPil = py.includes("venvs/ltx") || py.includes("venvs/mlxmedia");
  if (hasRealPil) {
    const subj = join(ws, "subject.png");
    const makeImg = `
from PIL import Image, ImageDraw
im = Image.new("RGB", (64, 64), (10, 20, 30))
ImageDraw.Draw(im).rectangle([16, 16, 47, 47], fill=(240, 230, 40))
im.save(${JSON.stringify(subj)}, format="PNG")
`;
    const prep = await import("node:child_process");
    prep.execFileSync(py, ["-I", "-c", makeImg]);
    const maskSvc = new AutoObjectMaskService();
    const res = await maskSvc.generateMask({
      pythonPath: py,
      inputImagePath: subj,
      outputMaskPath: join(ws, "mask.png"),
      allowedRoot: ws,
      label: "yellow square",
      mode: "auto",
    });
    assert.equal(res.width, 64);
    assert.equal(res.height, 64);
    assert.equal(res.method, "deterministic-saliency-fallback");
    assert.ok(res.fallbackReason);
    assert.ok(res.foregroundRatio > 0.15 && res.foregroundRatio < 0.4);
    assert.ok(res.boundingBox.x >= 14 && res.boundingBox.x <= 18);
    assert.ok(res.boundingBox.width >= 28 && res.boundingBox.width <= 36);

    // Symlink escape pointing to a real file outside workspace is refused cleanly
    await writeFile(join(outside, "orig.png"), PNG_1X1);
    await symlink(join(outside, "orig.png"), join(ws, "esc.png"));
    await assert.rejects(
      maskSvc.generateMask({
        pythonPath: py,
        inputImagePath: join(ws, "esc.png"),
        outputMaskPath: join(ws, "m2.png"),
        allowedRoot: ws,
      }),
      (err: unknown) => err instanceof ImageWorkerError && err.code === "path-outside-root",
    );

    // Local RF-DETR detector provenance path (offline stub rfdetr + local checkpoint)
    const detModelDir = join(base, "rfdetr-ckpt");
    const detStubs = join(base, "det-stubs");
    await mkdir(detModelDir, { recursive: true });
    await mkdir(detStubs, { recursive: true });
    await writeFile(join(detModelDir, "checkpoint.pth"), "stub-weights");
    await writeFile(join(detStubs, "rfdetr.py"), `
class _DetResult:
    xyxy = [[14.0, 14.0, 49.0, 49.0]]
    confidence = [0.94]
class RFDETRBase:
    def __init__(self, pretrain_weights=None):
        assert pretrain_weights and pretrain_weights.endswith("checkpoint.pth")
    def predict(self, _img, threshold=0.5):
        return _DetResult()
`);
    const detPy = await createShimPython(detStubs, py, detStubs);
    const detRes = await maskSvc.generateMask({
      pythonPath: detPy,
      inputImagePath: subj,
      outputMaskPath: join(ws, "mask-rfdetr.png"),
      allowedRoot: ws,
      detectorModelDir: detModelDir,
      label: "square",
      mode: "detector",
    });
    assert.equal(detRes.method, "rfdetr-local");
    assert.equal(detRes.label, "square");
    assert.ok((detRes.confidence ?? 0) > 0.9);
  }
});

test("Rows #2644 & #2924: YuE2 vocals, MOSS-SoundEffect SFX, offline guard, BPM metadata, and WAV/MP3 export controls", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2644-2924-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  const stubs = join(base, "stubs");
  const yueDir = join(base, "models", "yue2");
  const mossDir = join(base, "models", "OpenMOSS-Team--MOSS-SoundEffect");
  const codecDir = join(base, "models", "OpenMOSS-Team--MOSS-Audio-Tokenizer");
  await mkdir(project, { recursive: true });
  await mkdir(stubs, { recursive: true });
  await mkdir(yueDir, { recursive: true });
  await mkdir(mossDir, { recursive: true });
  await mkdir(codecDir, { recursive: true });
  await writeFile(join(yueDir, "YuE2-3B-Q8_0.gguf"), "gguf-stub");
  await writeFile(join(yueDir, "YuE2-Vae-F32.gguf"), "gguf-stub");
  await writeFile(join(mossDir, "config.json"), JSON.stringify({ model_type: "moss_tts_delay" }));
  await writeFile(join(codecDir, "config.json"), "{}");

  // Stub numpy + yue2_runtime + mlx + mlx_audio
  await writeFile(join(stubs, "numpy.py"), `
import builtins, math, struct
float32 = "f"
def asarray(x, dtype="f"):
    return _Arr(list(x))
def concatenate(xs):
    out = []
    for x in xs:
        out.extend(x.data)
    return _Arr(out)
def clip(a, lo, hi):
    return _Arr([builtins.max(lo, builtins.min(hi, v)) for v in a.data])
def all(a):
    return True
def isfinite(a):
    return _Arr([math.isfinite(v) for v in a.data])
def max(a):
    return builtins.max(a.data) if isinstance(a, _Arr) and a.data else 0.0
def abs(a):
    return _Arr([__builtins__["abs"](v) for v in a.data])
class _Arr:
    def __init__(self, data):
        self.data = data
        self.size = len(data)
        self.shape = (len(data),)
    def reshape(self, _n):
        return self
    def astype(self, _dtype):
        return _Pcm(self.data)
    def __mul__(self, scalar):
        return _Arr([v * scalar for v in self.data])
    def __iter__(self):
        return iter(self.data)
    def __getitem__(self, s):
        if isinstance(s, slice):
            return _Arr(self.data[s])
        return self.data[s]
class _Pcm:
    def __init__(self, data):
        self.data = [int(round(v)) for v in data]
        self.shape = (len(self.data),)
    def tobytes(self):
        return b"".join(struct.pack("<h", v) for v in self.data)
`);
  await mkdir(join(stubs, "mlx"), { recursive: true });
  await writeFile(join(stubs, "mlx", "__init__.py"), "");
  await writeFile(join(stubs, "mlx", "core.py"), `
class random:
    @staticmethod
    def seed(_s):
        pass
`);
  await mkdir(join(stubs, "mlx_audio"), { recursive: true });
  await writeFile(join(stubs, "mlx_audio", "__init__.py"), "");
  await writeFile(join(stubs, "mlx_audio", "tts.py"), `
import math
class _Chunk:
    def __init__(self):
        self.sample_rate = 24000
        self.audio = [0.2 * math.sin(2.0 * math.pi * 220.0 * i / 24000) for i in range(24000)]
class _Model:
    def generate(self, text="", ambient_sound="", tokens=24, max_tokens=32, audio_tokenizer_source=""):
        assert text == "" and ambient_sound and audio_tokenizer_source
        return [_Chunk()]
def load(model_dir, lazy=True):
    assert lazy is True
    return _Model()
`);

  const realPy = await firstAvailablePython();
  const shimPy = await createShimPython(base, realPy, stubs);
  // A stand-in for yue2.cpp's yue-synth: checks the request carries the song's score (cot melody) and writes a 48 kHz stereo WAV.
  const yueSynth = join(base, "yue-synth");
  await writeFile(yueSynth, `#!${realPy}
import json, math, struct, sys, wave
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
req = json.load(open(args["--request"]))
assert req["cot"] == "melody" and req["abc"].startswith("X:1") and "V: Vocal" in req["abc"], req
assert "[Verse]" in req["lyrics"] and req["output_format"] == "wav16"
open(args["--score"], "w").write(req["abc"])
with wave.open(args["--out"], "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
    w.writeframes(b"".join(struct.pack("<hh", v, v) for v in (int(6000 * math.sin(2 * math.pi * 440 * i / 48000)) for i in range(48000))))
`);
  await chmod(yueSynth, 0o755);
  const routesFile = join(base, "routes.json");
  const studio = createAudioStudio(async () => true, { routesFile: () => routesFile, cli: () => null });

  const extRoutes = await describeExtendedAudioRoutes(
    { version: 1, python: shimPy, yue2Synth: yueSynth, models: { yue2: yueDir, mossSoundEffect: mossDir } },
    { engine: false },
  );
  assert.equal(extRoutes.find((r) => r.id === "local-yue2")?.available, true);
  assert.equal(extRoutes.find((r) => r.id === "local-yue2")?.vocals, true);
  assert.equal(extRoutes.find((r) => r.id === "mlx-moss-soundeffect")?.available, true);

  await studio.handleExtended({
    taskId: "t1",
    workspacePath: project,
    request: { kind: "saveExtendedRoutes", config: { version: 1, python: shimPy, yue2Synth: yueSynth, models: { yue2: yueDir, mossSoundEffect: mossDir } } },
  });

  // Create song without lyrics -> YuE2 refuses with lyrics-required
  let song = (await studio.handle({ taskId: "t1", workspacePath: project, request: { kind: "createSong", title: "Lighthouse" } })) as SongDetail;
  const noLyrics = (await studio.handleExtended({
    taskId: "t1",
    workspacePath: project,
    request: { kind: "exportSong", songId: song.song.id, routeId: "local-yue2" },
  })) as SongDetail;
  assert.equal(noLyrics.lastExport?.ok, false);
  assert.equal(noLyrics.lastExport && !noLyrics.lastExport.ok && noLyrics.lastExport.code, "lyrics-required");

  // Add lyrics + tempo, then export via YuE2 with custom BPM=128 + style
  song = (await studio.handle({
    taskId: "t1",
    workspacePath: project,
    request: { kind: "editSong", songId: song.song.id, expectedRev: song.song.rev, edit: { type: "setLyric", sectionId: "verse", startBeat: 0, text: "Waves across the harbour" } },
  })) as SongDetail;
  const fakeFfmpeg = join(base, "fake-ffmpeg");
  await writeFile(
    fakeFfmpeg,
    `#!/bin/sh
OUT=""
for arg in "$@"; do OUT="$arg"; done
printf 'ID3\\x03\\x00\\x00\\x00\\x00\\x00\\x00FRAME' > "$OUT"
echo "$@" > "${join(base, "ffmpeg-args.txt")}"
`,
  );
  await chmod(fakeFfmpeg, 0o755);

  const exported = (await studio.handleExtended({
    taskId: "t1",
    workspacePath: project,
    request: {
      kind: "exportSong",
      songId: song.song.id,
      routeId: "local-yue2",
      bpm: 128,
      style: "dream pop",
      format: "mp3",
      bitrateKbps: 256,
      ffmpegPath: fakeFfmpeg,
    },
  })) as SongDetail & { exportMeta?: { format: string; bpm: number; vocals: boolean; mp3File?: string } };
  assert.equal(exported.lastExport?.ok, true, JSON.stringify(exported.lastExport));
  assert.equal(exported.exportMeta?.vocals, true);
  assert.equal(exported.exportMeta?.bpm, 128);
  assert.equal(exported.exportMeta?.format, "mp3");
  assert.equal(exported.exportMeta?.mp3File, "song.mp3");
  const yueExport = exported.exports.find((e) => e.routeId === "local-yue2")!;
  assert.equal(yueExport.verified, true);
  assert.equal(yueExport.provenance?.performedVocals, true);
  assert.ok(yueExport.files.includes("song.mp3"));
  const wavDisk = await readFile(join(project, "audio-studio", "songs", song.song.id, "exports", yueExport.id, "song.wav"));
  assert.ok(wavDisk.includes(Buffer.from("IBPM")), "WAV should contain RIFF INFO IBPM metadata");
  const ffmpegArgs = await readFile(join(base, "ffmpeg-args.txt"), "utf8");
  assert.match(ffmpegArgs, /TBPM=128/);
  assert.match(ffmpegArgs, /-b:a 256k/);

  // Explicit error when ffmpeg is missing for MP3 export
  await assert.rejects(
    exportWavBytesToMp3({ wavBytes: makeToneWav(), mp3Path: join(base, "bad.mp3"), ffmpegPath: "/nonexistent/ffmpeg-missing", bpm: 120 }),
    /MP3 export requires ffmpeg/i,
  );
  const directWav = applyWavTempoMetadata(makeToneWav(), { bpm: 96, title: "Test" });
  assert.ok(Buffer.from(directWav).includes(Buffer.from("96")));

  // MOSS-SoundEffect generation through AudioStudio
  const sfx = (await studio.handleExtended({
    taskId: "t1",
    workspacePath: project,
    request: { kind: "generateSoundEffect", prompt: "wooden dock creaking in wind", seconds: 1.5, seed: 3 },
  })) as { kind: string; modelId: string; frames: number };
  assert.equal(sfx.kind, "soundEffectGenerated");
  assert.equal(sfx.modelId, "OpenMOSS-Team/MOSS-SoundEffect");
  assert.ok(sfx.frames > 0);
  // Real ffmpeg check when present on machine
  const realFfmpeg = await findFfmpegExecutable();
  if (realFfmpeg) {
    const outRealMp3 = join(base, "real.mp3");
    const encoded = await exportWavBytesToMp3({ wavBytes: makeToneWav(0.5), mp3Path: outRealMp3, bpm: 110, title: "Wave", ffmpegPath: realFfmpeg });
    assert.ok(createHash("sha256").update(await readFile(outRealMp3)).digest("hex") === encoded.sha256);
  }
  void runYue2VocalSynthesis;
  void runMossSoundEffect;
});

test("Row #2922: LtxVideoWorkerService validates frames/resolution, streams JSONL progress, and writes MP4 offline", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2922-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const stubs = join(base, "stubs");
  const modelDir = join(base, "models", "ltx-video");
  await mkdir(ws, { recursive: true });
  await mkdir(stubs, { recursive: true });
  await mkdir(modelDir, { recursive: true });
  await writeFile(join(modelDir, "model_index.json"), JSON.stringify({ _class_name: "LTXPipeline" }));

  await writeFile(join(stubs, "torch.py"), `
bfloat16 = "bfloat16"
float32 = "float32"
class backends:
    class mps:
        @staticmethod
        def is_available():
            return False
class cuda:
    @staticmethod
    def is_available():
        return False
class Generator:
    def __init__(self, device="cpu"):
        pass
    def manual_seed(self, _s):
        return self
`);
  await mkdir(join(stubs, "diffusers"), { recursive: true });
  await writeFile(join(stubs, "diffusers", "utils.py"), `
def export_to_video(frames, output_video_path, fps=24):
    assert len(frames) == 9
    with open(output_video_path, "wb") as f:
        # Minimal valid MP4 ftyp header box
        f.write(b"\\x00\\x00\\x00\\x18ftypmp42\\x00\\x00\\x00\\x00mp42isom")
`);
  await writeFile(join(stubs, "diffusers", "__init__.py"), `
class _Out:
    def __init__(self, n):
        self.frames = [list(range(n))]
class LTXPipeline:
    @classmethod
    def from_pretrained(cls, _dir, **kwargs):
        assert kwargs.get("local_files_only") is True
        return cls()
    def to(self, _dev):
        return self
    def __call__(self, prompt, negative_prompt="", width=704, height=512, num_frames=9, frame_rate=24, num_inference_steps=3, guidance_scale=3.5, generator=None, callback_on_step_end=None):
        for s in range(num_inference_steps):
            if callback_on_step_end:
                callback_on_step_end(self, s, s, {})
        return _Out(num_frames)
`);

  const realPy = await firstAvailablePython();
  const shimPy = await createShimPython(base, realPy, stubs);
  const service = new LtxVideoWorkerService();

  // Bad frame count fails Zod cleanly before spawn
  await assert.rejects(
    service.generate({ pythonPath: shimPy, modelDir, prompt: "waves", outputPath: join(ws, "bad.mp4"), width: 512, height: 512, numFrames: 10 }),
    (err: unknown) => err instanceof LtxVideoWorkerError && err.code === "invalid-request",
  );

  const stepsSeen: number[] = [];
  const videoRes = await service.generate(
    {
      pythonPath: shimPy,
      modelDir,
      prompt: "mist drifting through pine trees",
      outputPath: join(ws, "out.mp4"),
      allowedRoot: ws,
      width: 512,
      height: 512,
      numFrames: 9,
      fps: 24,
      steps: 3,
      seed: 12,
    },
    { onProgress: (ev) => stepsSeen.push(ev.step) },
  );
  assert.deepEqual(stepsSeen, [1, 2, 3]);
  assert.equal(videoRes.numFrames, 9);
  assert.equal(videoRes.modelId, "Lightricks/LTX-Video");
  assert.ok(videoRes.sha256.length === 64);
});

test("Row #2716: IdolSplatService blocks symlinks, surfaces missing-dependency diagnostics, and emits valid .splat and .ply files", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2716-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  const stubs = join(base, "stubs");
  const idolDir = join(base, "models", "speridlabs--idol");
  await mkdir(ws, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(stubs, { recursive: true });
  await mkdir(idolDir, { recursive: true });
  await writeFile(join(ws, "photo.png"), PNG_1X1);
  await writeFile(join(outside, "secret.png"), PNG_1X1);
  await symlink(join(outside, "secret.png"), join(ws, "bad-photo.png"));
  await writeFile(join(idolDir, "config.json"), JSON.stringify({ image_encoders: { dinov3: "facebook/dinov3-vith16plus-pretrain-lvd1689m" } }));
  for (const f of ["birefnet.safetensors", "decoder.safetensors", "decoder_gs.safetensors", "denoiser.safetensors"]) {
    await writeFile(join(idolDir, f), "stub-weights");
  }

  const realPy = await firstAvailablePython();
  const service = new IdolSplatService();

  // Symlink escape refused before spawn
  await assert.rejects(
    service.reconstruct({
      pythonPath: realPy,
      modelDir: idolDir,
      inputImagePath: join(ws, "bad-photo.png"),
      outputPath: join(ws, "out.splat"),
      allowedRoot: ws,
    }),
    (err: unknown) => err instanceof IdolSplatError && err.code === "path-outside-root",
  );

  // Stub idol_runtime generating 2 Gaussians -> test both .splat and .ply validation
  await writeFile(join(stubs, "idol_runtime.py"), `
def reconstruct(**kwargs):
    assert kwargs.get("local_files_only") is True
    return [
        {"xyz": [0.0, 0.0, 0.0], "scale": [0.05, 0.05, 0.05], "rgba": [255, 0, 0, 255], "rot_u8": [255, 128, 128, 128], "rot_f": [1.0, 0.0, 0.0, 0.0]},
        {"xyz": [1.5, -0.5, 2.0], "scale": [0.1, 0.2, 0.3], "rgba": [0, 255, 128, 200], "rot_u8": [128, 255, 128, 128], "rot_f": [0.0, 1.0, 0.0, 0.0]},
    ]
`);
  const shimPy = await createShimPython(base, realPy, stubs);

  const splatRes = await service.reconstruct({
    pythonPath: shimPy,
    modelDir: idolDir,
    inputImagePath: join(ws, "photo.png"),
    outputPath: join(ws, "model.splat"),
    format: "splat",
    allowedRoot: ws,
  });
  assert.equal(splatRes.gaussianCount, 2);
  assert.equal(splatRes.modelId, "speridlabs/idol");
  assert.deepEqual(splatRes.bounds, { min: [0, -0.5, 0], max: [1.5, 0, 2] });
  const parsedSplat = parseBinarySplat(await readFile(splatRes.outputPath));
  assert.equal(parsedSplat.gaussianCount, 2);

  const plyRes = await service.reconstruct({
    pythonPath: shimPy,
    modelDir: idolDir,
    inputImagePath: join(ws, "photo.png"),
    outputPath: join(ws, "model.ply"),
    format: "ply",
    allowedRoot: ws,
  });
  const parsedPly = readSplatPly(await readFile(plyRes.outputPath));
  assert.equal(parsedPly.count, 2);
});
