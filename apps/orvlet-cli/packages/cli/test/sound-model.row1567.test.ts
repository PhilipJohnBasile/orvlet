// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sound-model.row1567.test.ts
// The learned local route mlx.moss-soundeffect/1 (specs/sound-timeline.md "Learned local route"):
// admission, the helper protocol, resampling, failure and cancel handling, with a stub interpreter
// that speaks the helper protocol. The real model run is scripts/verify-sound-model-real.mjs.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { decodeWavMono16, measureLevels } from "@orvlet/shared/sound-wav";
import { runSoundCommand } from "../src/sound-command.ts";
import { SOUND_MODEL_HELPER_SOURCE } from "../src/sound-model.ts";

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _e, callback) { value += chunk.toString(); callback(); } });
  return { stream, text: () => value };
}

async function sound(cwd: string, argv: string[], extra: { env?: Record<string, string>; signal?: AbortSignal } = {}) {
  const out = capture();
  const err = capture();
  const code = await runSoundCommand({ argv, stdout: out.stream, stderr: err.stream, cwd, now: () => new Date("2026-10-14T12:00:00.000Z"), ...extra });
  return { code, out: out.text(), err: err.text() };
}

/** A node script that behaves like the helper: reads --out/--tokens, writes float32 at 24 kHz. */
function stub(mode: "tone" | "silence" | "crash" | "hang" | "short"): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const get = (name) => args[args.indexOf(name) + 1];
const out = get("--out");
const tokens = Number(get("--tokens"));
console.log(JSON.stringify({ event: "loaded", seconds: 0.1 }));
if (${JSON.stringify(mode)} === "crash") { console.error("Traceback: model failed to load"); process.exit(3); }
if (${JSON.stringify(mode)} === "hang") { setInterval(() => {}, 1000); return; }
const rate = 24000;
const count = Math.round((tokens / 12.5) * rate) - ${mode === "short" ? 12000 : 0};
const buffer = new Float32Array(count);
for (let i = 0; i < count; i += 1) buffer[i] = ${mode === "silence" ? "0" : "0.4 * Math.sin((2 * Math.PI * 440 * i) / rate)"};
fs.writeFileSync(out, Buffer.from(buffer.buffer));
console.log(JSON.stringify({ event: "done", sample_rate: rate, samples: count, seconds: 0.2 }));
`;
}

/** Minimal identity files of the qualified checkpoints (the real ones are far larger). */
async function writeQualifiedConfigs(model: string, codec: string) {
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "moss_tts_delay", architectures: ["MossTTSDelayModel"], language_config: { _name_or_path: "Qwen/Qwen3-8B" }, sampling_rate: 24000 }));
  await writeFile(join(model, "model.safetensors.index.json"), JSON.stringify({ metadata: { total_parameters: 8355492864 }, weight_map: {} }));
  await writeFile(join(codec, "config.json"), JSON.stringify({ model_type: "moss-audio-tokenizer", architectures: ["MossAudioTokenizerModel"], sampling_rate: 24000 }));
}

async function setup(mode: Parameters<typeof stub>[0]) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sound-model-"));
  const python = join(dir, "fake-python");
  await writeFile(python, stub(mode));
  await chmod(python, 0o755);
  const model = join(dir, "model");
  const codec = join(dir, "codec");
  for (const folder of [model, codec]) {
    await mkdir(folder);
    await writeFile(join(folder, "model.safetensors"), `weights of ${folder.split("/").at(-1)}`);
  }
  await writeQualifiedConfigs(model, codec);
  assert.equal((await sound(dir, ["new", "p", "--name", "Model"])).code, 0);
  const base = ["generate", "p", "--route", "mlx.moss-soundeffect/1", "--python", python, "--model-dir", model, "--codec-dir", codec];
  return { dir, python, model, codec, base };
}

const projectJson = async (dir: string) => JSON.parse(await readFile(join(dir, "p", "sound-project.json"), "utf8")) as { assets: Array<Record<string, any>>; jobs: Array<Record<string, any>> };

test("the helper source is stable text and names the model call", () => {
  assert.match(SOUND_MODEL_HELPER_SOURCE, /ambient_sound=args\.prompt/u);
  assert.match(SOUND_MODEL_HELPER_SOURCE, /audio_tokenizer_source=args\.codec_dir/u);
});

test("success: model audio is resampled to the project rate with full provenance", async () => {
  const { dir, base } = await setup("tone");
  try {
    const result = await sound(dir, [...base, "--prompt", "a heavy wooden door slams in a hallway", "--duration", "2", "--seed", "7", "--kind", "door slam", "--id", "slam"]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /with OpenMOSS-Team\/MOSS-SoundEffect/u);
    const project = await projectJson(dir);
    const asset = project.assets[0]!;
    assert.equal(asset.id, "slam");
    assert.equal(asset.provenance.model, "OpenMOSS-Team/MOSS-SoundEffect");
    assert.equal(asset.source.route, "mlx.moss-soundeffect/1");
    assert.equal(asset.source.seed, 7);
    assert.equal(asset.source.settings.modelSampleRate, 24000);
    assert.equal(asset.source.settings.resampledToHz, 48000);
    assert.equal(asset.source.settings.resampled, true);
    assert.match(asset.source.settings.modelWeightsSha256, /^[0-9a-f]{64}$/u);
    assert.notEqual(asset.source.settings.modelWeightsSha256, asset.source.settings.codecWeightsSha256);
    assert.equal(asset.loopable, false);
    assert.ok(asset.integratedLufs < -5 && asset.integratedLufs > -30, `lufs ${asset.integratedLufs}`);
    const decoded = decodeWavMono16(await readFile(join(dir, "p", asset.file)));
    assert.equal(decoded.sampleRate, 48000);
    assert.ok(Math.abs(decoded.samples.length / 48000 - 2) < 0.01);
    assert.ok(measureLevels(decoded.samples).peakDbfs > -10);
    const job = project.jobs[0]!;
    assert.equal(job.state, "completed");
    assert.equal(job.assetId, "slam");
    assert.equal(job.request.tokens, 25);
    assert.match(job.request.helperSha256, /^[0-9a-f]{64}$/u);
    assert.equal((await sound(dir, ["verify", "p"])).code, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admission refuses before any job, process or file", async () => {
  const { dir, base } = await setup("tone");
  try {
    const before = await readFile(join(dir, "p", "sound-project.json"), "utf8");
    const cases: Array<[string[], RegExp]> = [
      [["--duration", "2"], /needs --prompt/u],
      [["--prompt", "rain", "--duration", "0.5"], /supports 1 to 20 seconds/u],
      [["--prompt", "rain", "--duration", "40"], /supports 1 to 20 seconds/u],
      [["--prompt", "rain", "--duration", "5", "--loop"], /no loop control/u],
      [["--prompt", "rain", "--duration", "5", "--endpoint", "http://127.0.0.1:1"], /cannot be combined with --endpoint/u],
    ];
    for (const [extra, pattern] of cases) {
      const result = await sound(dir, [...base, ...extra]);
      assert.equal(result.code, 1, extra.join(" "));
      assert.match(result.err, pattern);
    }
    const noPython = await sound(dir, ["generate", "p", "--route", "mlx.moss-soundeffect/1", "--prompt", "rain", "--duration", "2"]);
    assert.equal(noPython.code, 1);
    assert.match(noPython.err, /ORVLET_SOUND_PYTHON/u);
    const noModel = await sound(dir, ["generate", "p", "--route", "mlx.moss-soundeffect/1", "--prompt", "rain", "--duration", "2", "--python", "x", "--model-dir", join(dir, "absent"), "--codec-dir", dir]);
    assert.equal(noModel.code, 1);
    assert.match(noModel.err, /is not a directory/u);
    const other = await sound(dir, ["generate", "p", "--route", "local-model:stable-audio-open", "--prompt", "rain", "--duration", "2"]);
    assert.equal(other.code, 1);
    assert.match(other.err, /Unsupported local effect model "stable-audio-open"/u);
    assert.equal(await readFile(join(dir, "p", "sound-project.json"), "utf8"), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("environment variables supply the python and the weight directories", async () => {
  const { dir, python, model, codec } = await setup("tone");
  try {
    const result = await sound(dir, ["generate", "p", "--route", "mlx.moss-soundeffect/1", "--prompt", "rain on a tin roof", "--duration", "1"], {
      env: { ORVLET_SOUND_PYTHON: python, ORVLET_SOUND_MODEL_DIR: model, ORVLET_SOUND_CODEC_DIR: codec },
    });
    assert.equal(result.code, 0, result.err);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("silent output and a crashing helper record a failed job and add no asset", async () => {
  for (const [mode, pattern] of [["silence", /returned silence/u], ["crash", /exited with code 3/u]] as const) {
    const { dir, base } = await setup(mode);
    try {
      const result = await sound(dir, [...base, "--prompt", "thunder", "--duration", "2"]);
      assert.equal(result.code, 1);
      assert.match(result.err, pattern);
      const project = await projectJson(dir);
      assert.equal(project.assets.length, 0);
      assert.equal(project.jobs[0]!.state, "failed");
      assert.deepEqual(await readdir(join(dir, "p", "assets")), []);
      const placed = await sound(dir, ["place", "p", "--asset", "thunder", "--track", "t", "--at", "0"]);
      assert.equal(placed.code, 1, "a failed generation cannot be placed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("a cancel stops the helper, records a canceled job and exits 130", async () => {
  const { dir, base } = await setup("hang");
  try {
    const controller = new AbortController();
    const pending = sound(dir, [...base, "--prompt", "wind", "--duration", "2"], { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 800));
    controller.abort();
    const result = await pending;
    assert.equal(result.code, 130);
    const project = await projectJson(dir);
    assert.equal(project.jobs[0]!.state, "canceled");
    assert.equal(project.assets.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("routes lists the learned route as requiring selection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sound-model-"));
  try {
    const result = await sound(dir, ["routes", "--json"]);
    const routes = JSON.parse(result.out) as Array<{ id: string; status: string; model: string | null }>;
    const route = routes.find((candidate) => candidate.id === "mlx.moss-soundeffect/1");
    assert.equal(route?.status, "requires-selection");
    assert.equal(route?.model, "OpenMOSS-Team/MOSS-SoundEffect");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a directory that is not the qualified model, codec or an executable python is refused before any job or file", async () => {
  const { dir, python, model, codec, base } = await setup("tone");
  try {
    const before = await readFile(join(dir, "p", "sound-project.json"), "utf8");
    const args = (replace: Record<string, string>) => base.map((value, index) => (replace[base[index - 1] ?? ""] !== undefined ? replace[base[index - 1] as string]! : value));
    const request = ["--prompt", "rain", "--duration", "2"];
    // Weights present but config of another model.
    const other = join(dir, "other");
    await mkdir(other);
    await writeFile(join(other, "model.safetensors"), "x");
    await writeFile(join(other, "config.json"), JSON.stringify({ model_type: "llama", architectures: ["LlamaForCausalLM"] }));
    const wrongModel = await sound(dir, [...args({ "--model-dir": other }), ...request]);
    assert.equal(wrongModel.code, 1);
    assert.match(wrongModel.err, /is not OpenMOSS-Team\/MOSS-SoundEffect/u);
    // Right config but a different parameter count (another size or fine-tune).
    const resized = join(dir, "resized");
    await mkdir(resized);
    await writeFile(join(resized, "model.safetensors"), "x");
    await writeFile(join(resized, "config.json"), await readFile(join(model, "config.json")));
    await writeFile(join(resized, "model.safetensors.index.json"), JSON.stringify({ metadata: { total_parameters: 1 } }));
    assert.match((await sound(dir, [...args({ "--model-dir": resized }), ...request])).err, /is not OpenMOSS-Team\/MOSS-SoundEffect/u);
    // No config at all.
    const bare = join(dir, "bare");
    await mkdir(bare);
    await writeFile(join(bare, "model.safetensors"), "x");
    assert.match((await sound(dir, [...args({ "--model-dir": bare }), ...request])).err, /is not OpenMOSS-Team\/MOSS-SoundEffect/u);
    // The model directory passed as the codec directory.
    const wrongCodec = await sound(dir, [...args({ "--codec-dir": model }), ...request]);
    assert.equal(wrongCodec.code, 1);
    assert.match(wrongCodec.err, /is not OpenMOSS-Team\/MOSS-Audio-Tokenizer/u);
    // Unstartable interpreters: missing path, non-executable file, name not on PATH.
    const plain = join(dir, "plain-file");
    await writeFile(plain, "not executable");
    for (const bad of [join(dir, "no-such-python"), plain, "no-such-python-binary-xyz"]) {
      const result = await sound(dir, [...args({ "--python": bad }), ...request]);
      assert.equal(result.code, 1, bad);
      assert.match(result.err, /is not an executable file/u);
    }
    assert.equal(await readFile(join(dir, "p", "sound-project.json"), "utf8"), before);
    assert.equal((await readdir(join(dir, "p"))).includes("jobs"), false);
    // The qualified directories still pass.
    assert.equal((await sound(dir, [...base, ...request, "--id", "ok"])).code, 0);
    assert.ok(python && codec);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
