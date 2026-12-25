// Run with: pnpm exec tsx --test packages/services/test/openSpeechModels.row2991.test.ts
// Row 2991: desktop LocalSpeechService open speech discovery & synthesis, Media Create speech
// catalog integration, and pure shared model/license/fit helpers.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { encodeWav } from "@orvlet/shared/audio-edit";
import { SPEECH_MODEL_CATALOG, listSpeechModels } from "@orvlet/shared/document-parser-models";
import {
  OPEN_SPEECH_MODELS,
  detectOpenSpeechAsrConfigJson,
  detectOpenSpeechConfigJson,
  detectOpenSpeechConfigYaml,
  localSpeechTranscribeLanguage,
  selectAutoOpenSpeechCheckpoint,
} from "@orvlet/shared";
import { createLocalSpeechService } from "../src/local-speech/localSpeechService.js";
import { addDocumentParserRoutes } from "../src/media-creation/documentParserRoutes.js";
import type { ResolvedRoute } from "../src/media-creation/toolMediaRoutes.js";

const entry = resolve(import.meta.dirname, "../../../tests/support/orvlet-speech-entry.ts");

function tone(seconds: number, rate = 24_000): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i += 1) samples[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / rate);
  return encodeWav({ sampleRate: rate, channels: [samples] });
}

test("shared open speech config, YAML, license and auto-route selection are deterministic and honest", () => {
  assert.equal(OPEN_SPEECH_MODELS.length, 5);
  const vox = detectOpenSpeechConfigJson({ architecture: "voxcpm2", quantization: { bits: 4 }, audio_vae_config: { out_sample_rate: 48000 } });
  assert.deepEqual(vox, { ok: true, routeId: "voxcpm2", architecture: "voxcpm2", sampleRate: 48_000, quantizationBits: 4 });

  const fish = detectOpenSpeechConfigJson({ model_type: "fish_qwen3_omni", quantization: { bits: 8 } });
  assert.deepEqual(fish, { ok: true, routeId: "fish-s2-pro", architecture: "fish_qwen3_omni", sampleRate: 44_100, quantizationBits: 8 });

  const yaml = detectOpenSpeechConfigYaml("gpt:\n  model_dim: 1280\ns2mel:\n  preprocess_params:\n    sr: 22050\nvocoder:\n  type: bigvgan\n");
  assert.deepEqual(yaml, { ok: true, routeId: "indextts2", architecture: "indextts2", sampleRate: 22_050 });

  // SPEECH_MODEL_CATALOG includes all open TTS and row 2415 ASR/TTS models without adding unofficial gated entries.
  const ids = SPEECH_MODEL_CATALOG.map((item) => item.id);
  for (const id of [
    "voxcpm2-4bit",
    "zonos2",
    "fish-audio-s2-pro-8bit",
    "indextts",
    "index-tts2-mlx",
    "granite-speech-5-0-470m-turboctc",
    "phonon-2",
    "ming-3-0-asr-tiny-4bit",
    "maya2-native",
  ]) {
    assert.ok(ids.includes(id), `missing ${id} in SPEECH_MODEL_CATALOG`);
  }
  const rows = listSpeechModels([
    { id: "mlx-community--VoxCPM2-4bit", name: "mlx-community--VoxCPM2-4bit", path: "/models/mlx-community--VoxCPM2-4bit" },
    { id: "mlx-community--IndexTTS", name: "mlx-community--IndexTTS", path: "/models/mlx-community--IndexTTS" },
  ]);
  assert.equal(rows.find((r) => r.entry.id === "voxcpm2-4bit")?.state, "installed");
  assert.equal(rows.find((r) => r.entry.id === "indextts")?.state, "installed");
});

test("addDocumentParserRoutes exposes zero-shot open speech checkpoints for Media Create and marks reference-only checkpoints unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-speech-create-routes-"));
  try {
    const fakePy = join(root, "python3");
    const fakeVision = join(root, "orvlet_mlx_vision.py");
    const fakeAudio = join(root, "orvlet_mlx_audio.py");
    for (const file of [fakePy, fakeVision, fakeAudio]) await writeFile(file, "#!/bin/sh\n");

    const routes: ResolvedRoute[] = [];
    await addDocumentParserRoutes(routes, {
      models: async () => [
        { id: "mlx-community--VoxCPM2-4bit", name: "mlx-community--VoxCPM2-4bit", path: "/models/mlx-community--VoxCPM2-4bit" },
        { id: "mlx-community--fish-audio-s2-pro-8bit", name: "mlx-community--fish-audio-s2-pro-8bit", path: "/models/mlx-community--fish-audio-s2-pro-8bit" },
        { id: "mlx-community--IndexTTS", name: "mlx-community--IndexTTS", path: "/models/mlx-community--IndexTTS" },
      ],
      runtime: async () => ({ python: fakePy, tool: fakeVision }),
    });
    const voxRoute = routes.find((r) => r.route.capabilities.routeId === "local:tool:document-parser-voxcpm2-4bit");
    const fishRoute = routes.find((r) => r.route.capabilities.routeId === "local:tool:document-parser-fish-audio-s2-pro-8bit");
    const idxRoute = routes.find((r) => r.route.capabilities.routeId === "local:tool:document-parser-indextts");
    assert.equal(voxRoute?.available, true);
    assert.equal(fishRoute?.available, true);
    assert.equal(idxRoute?.available, false);
    assert.match(idxRoute?.reason ?? "", /reference-conditioned voice model/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalSpeechService discovers open speech checkpoints and synthesizes zero-shot and profile-conditioned open routes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "local-open-speech-svc-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    const voxDir = join(modelsDir, "mlx-community--VoxCPM2-4bit");
    await mkdir(voxDir, { recursive: true });
    await writeFile(join(voxDir, "config.json"), JSON.stringify({ model_type: "voxcpm2", audio_vae_config: { out_sample_rate: 48000 } }));
    await writeFile(join(voxDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(voxDir, "tokenizer.json"), "{}");

    const idxDir = join(modelsDir, "mlx-community--IndexTTS");
    await mkdir(idxDir, { recursive: true });
    await writeFile(join(idxDir, "config.json"), JSON.stringify({ model_type: "indextts", dataset: { sample_rate: 24000 } }));
    await writeFile(join(idxDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(idxDir, "tokenizer.model"), "tok");

    const graniteDir = join(modelsDir, "ibm-granite--granite-speech-5.0-470m-turboctc");
    await mkdir(graniteDir, { recursive: true });
    await writeFile(join(graniteDir, "config.json"), JSON.stringify({ model_type: "granite_speech" }));
    await writeFile(join(graniteDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(graniteDir, "tokenizer.json"), "{}");

    const phononDir = join(modelsDir, "mlx-community--Phonon-2");
    await mkdir(phononDir, { recursive: true });
    await writeFile(join(phononDir, "config.json"), JSON.stringify({ model_type: "phonon" }));
    await writeFile(join(phononDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(phononDir, "tokenizer.json"), "{}");

    const logFile = join(root, "stub.jsonl");
    const stubCjs = join(root, "stub.cjs");
    await writeFile(
      stubCjs,
      `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a.includes(k) ? a[a.indexOf(k) + 1] : null;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(a) + "\\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const task = get("--task");
if (task && task !== "mlxtts" && task !== "indextts2" && task !== "kokoro" && task !== "qwen_clone" && task !== "maya2") {
  emit({ event: "start", weightsSha256: "c".repeat(64) });
  const dir = get("--model-dir") || "";
  const label = dir.includes("granite") ? "granite-speech5" : dir.includes("Phonon") ? "phonon2" : task;
  emit({ event: "transcript", text: "transcribed by " + label, elapsed: 0.46, language: get("--language") || "en" });
  process.exit(0);
}
const rate = get("--model-dir").includes("VoxCPM2") ? 48000 : 24000;
emit({ event: "start", weightsSha256: "b".repeat(64), loadSeconds: 0.1 });
const n = rate;
const b = Buffer.alloc(44 + n * 2);
b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
fs.writeFileSync(get("--out") + ".part", b);
fs.renameSync(get("--out") + ".part", get("--out"));
emit({ event: "done", sampleRate: rate, seconds: 1.0, elapsed: 0.4, loadSeconds: 0.1, deterministic: true });
`,
    );
    const python = join(root, "python");
    await writeFile(python, `#!/bin/sh\nexec "${process.execPath}" "${stubCjs}" "$@"\n`);
    await chmod(python, 0o755);

    const service = createLocalSpeechService({
      program: () => ({ file: process.execPath, args: ["--import", import.meta.resolve("tsx"), entry], env: {} }),
      dataRoot: () => dataRoot,
      baseEnv: () => ({ PATH: process.env.PATH, HOME: root }),
    });

    const disc = await service.discoverOpenSpeechModels({ modelsDirectory: modelsDir });
    assert.equal(disc.ok, true);
    if (!disc.ok) return;
    assert.equal(disc.models.find((m) => m.routeId === "voxcpm2")?.installed, true);
    assert.equal(disc.models.find((m) => m.routeId === "indextts")?.installed, true);
    assert.equal(disc.models.find((m) => m.routeId === "zonos2")?.installed, false);
    assert.equal(disc.asrModels?.find((m) => m.routeId === "granite-speech5")?.installed, true);
    assert.equal(disc.asrModels?.find((m) => m.routeId === "phonon2")?.installed, true);
    assert.equal(disc.asrModels?.find((m) => m.routeId === "ming3-asr")?.installed, false);

    // Row 2415: transcribe routes granite-speech5 and phonon2 resolve from discovered checkpoints.
    const sig = new AbortController().signal;
    const graniteText = await service.transcribe({ python, modelsDirectory: modelsDir }, tone(1), "en-US", sig, "granite-speech5");
    assert.equal(graniteText, "transcribed by granite-speech5");
    const phononText = await service.transcribe({ python, modelsDirectory: modelsDir }, tone(1), "en-US", sig, "phonon2");
    assert.equal(phononText, "transcribed by phonon2");

    // Auto-selector chooses voxcpm2 when no reference voice is supplied, and indextts when one is.
    assert.equal(selectAutoOpenSpeechCheckpoint(disc.models, { hasReferenceVoice: false })?.routeId, "voxcpm2");
    assert.equal(selectAutoOpenSpeechCheckpoint(disc.models, { hasReferenceVoice: true })?.routeId, "indextts");

    const signal = new AbortController().signal;
    const spoken = await service.synthesize(
      { python, modelsDirectory: modelsDir },
      { route: "voxcpm2", text: "Local VoxCPM2 test.", temperature: 0, seed: 42 },
      signal,
    );
    assert.equal(spoken.ok, true, JSON.stringify(spoken));
    if (!spoken.ok) return;
    assert.equal(spoken.route, "voxcpm2");
    assert.equal(spoken.sampleRate, 48_000);
    assert.equal(spoken.realTimeFactor, 0.4);
    assert.equal(spoken.deterministic, true);
    assert.match(spoken.wavSha256 ?? "", /^[0-9a-f]{64}$/u);

    // Consented profile with IndexTTS.
    const refFile = join(root, "ref.wav");
    await writeFile(refFile, tone(3));
    const prof = await service.createProfile({ name: "Index Speaker", transcript: "Sample voice clip.", referencePath: refFile, source: "file" });
    assert.equal(prof.ok, true);
    if (!prof.ok) return;

    const cloned = await service.synthesize(
      { python, modelsDirectory: modelsDir },
      { route: "indextts", text: "Spoken via IndexTTS.", profileId: prof.profile.id, temperature: 0 },
      signal,
    );
    assert.equal(cloned.ok, true, JSON.stringify(cloned));
    if (!cloned.ok) return;
    assert.equal(cloned.route, "indextts");
    assert.equal(cloned.sampleRate, 24_000);

    const calls = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.ok(calls.some((args) => args.includes("--temperature") && args.includes("0") && args.includes("--seed") && args.includes("42")));

    // B4 #2415: route-aware --language propagation, addon.json Python fallback, and strict ASR discovery with symlinks.
    assert.equal(localSpeechTranscribeLanguage("phonon2", "fr-FR"), "fr");
    assert.equal(localSpeechTranscribeLanguage("granite-speech5", "de-DE"), "de");
    assert.equal(localSpeechTranscribeLanguage("ming3-asr", "zh-HK"), "yue");
    assert.equal(localSpeechTranscribeLanguage("sensevoice", "fr-FR"), "auto");

    assert.equal(detectOpenSpeechAsrConfigJson({}).ok, false);
    assert.equal(detectOpenSpeechAsrConfigJson({ model_type: "unknown" }).ok, false);

    // Reject empty config.json or missing tokenizer.json on ASR checkpoints, and follow symlinked weights.
    const badMingDir = join(modelsDir, "mlx-community--Ming-3.0-asr-tiny-4bit");
    await mkdir(badMingDir, { recursive: true });
    await writeFile(join(badMingDir, "config.json"), "{}");
    await writeFile(join(badMingDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(badMingDir, "tokenizer.json"), "{}");
    const badDisc = await service.discoverOpenSpeechModels({ modelsDirectory: modelsDir });
    assert.equal(badDisc.ok, true);
    if (badDisc.ok) assert.equal(badDisc.asrModels?.find((m) => m.routeId === "ming3-asr")?.installed, false);

    // Real ming3_asr config without tokenizer.json is still refused; adding tokenizer.json + symlinked weights succeeds.
    await writeFile(join(badMingDir, "config.json"), JSON.stringify({ model_type: "ming3_asr" }));
    await rm(join(badMingDir, "tokenizer.json"));
    const noTokDisc = await service.discoverOpenSpeechModels({ modelsDirectory: modelsDir });
    if (noTokDisc.ok) assert.equal(noTokDisc.asrModels?.find((m) => m.routeId === "ming3-asr")?.installed, false);

    const shardTarget = join(root, "real-ming-weights.safetensors");
    await writeFile(shardTarget, Buffer.alloc(2048));
    await rm(join(badMingDir, "model.safetensors"));
    await symlink(shardTarget, join(badMingDir, "model.safetensors"));
    await writeFile(join(badMingDir, "tokenizer.json"), "{}");
    const symDisc = await service.discoverOpenSpeechModels({ modelsDirectory: modelsDir });
    assert.equal(symDisc.ok, true);
    if (symDisc.ok) {
      const ming = symDisc.asrModels?.find((m) => m.routeId === "ming3-asr");
      assert.equal(ming?.installed, true);
      assert.ok((ming?.weightsBytes ?? 0) >= 2048);
    }

    // Addon python fallback works when config.python is omitted, and Phonon 2 / Granite receive EU/ISO --language.
    await mkdir(join(dataRoot, "training"), { recursive: true });
    await writeFile(join(dataRoot, "training", "addon.json"), JSON.stringify({ python }));
    const frText = await service.transcribe({ modelsDirectory: modelsDir }, tone(1), "fr-FR", sig, "phonon2");
    assert.equal(frText, "transcribed by phonon2");
    const deText = await service.transcribe({ modelsDirectory: modelsDir }, tone(1), "de-DE", sig, "granite-speech5");
    assert.equal(deText, "transcribed by granite-speech5");
    const allCalls = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.ok(allCalls.some((args) => args.includes("phonon2") || (args.includes("--language") && args.includes("fr"))));
    assert.ok(allCalls.some((args) => args.includes("--task") && args.includes("--language") && args[args.indexOf("--language") + 1] === "fr"));
    assert.ok(allCalls.some((args) => args.includes("--task") && args.includes("--language") && args[args.indexOf("--language") + 1] === "de"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
