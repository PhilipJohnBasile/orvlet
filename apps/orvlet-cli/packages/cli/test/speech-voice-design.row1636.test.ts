// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/speech-voice-design.row1636.test.ts
// Designed voices (specs/local-speech-routes.md, "Designed voices (row 1636)"): the built CLI in an
// isolated home. The hermetic tests use a stub "python" that speaks the helper protocol. The real
// test runs only with ORVLET_AUDIO_PYTHON (a Python with mlx-audio) and ORVLET_SPEECH_MODELS (a folder
// holding the VoiceDesign, Base and SenseVoice model folders named below): it designs two voices from
// two descriptions under a sandbox that denies all network, keeps one sample of each, speaks a reply
// sentence in each, checks they differ the way the descriptions say, and deletes one.
// Needs `node scripts/build-desktop-agent-cli.mjs` first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseWav, type PcmAudio } from "@orvlet/shared/audio-edit";
import { CLI_BUNDLE, createIsolatedHome, runCli, type IsolatedHome } from "./headless-harness.ts";

const BUNDLE_NEEDED = `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`;

// Stub helper: records its arguments; the design task writes one 3 s tone per seed (pitch from the
// seed) into --out-dir, the clone task writes one second to --out.
const STUB_NODE = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(a) + "\\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const wav = (path, seconds, hz) => {
  const rate = 24000, n = Math.round(rate * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + i * 2);
  fs.writeFileSync(path + ".part", b); fs.renameSync(path + ".part", path);
};
emit({ event: "start", weightsSha256: "1".repeat(64) });
if (process.env.STUB_FAIL === "network") { emit({ event: "error", code: "network-refused", message: "network access is disabled for the Orvlet speech helper" }); process.exit(5); }
if (get("--task") === "design") {
  const seeds = get("--seeds").split(",").map(Number);
  seeds.forEach((seed, i) => {
    if (process.env.STUB_FAIL === "second" && i === 1) { emit({ event: "error", code: "model-failed", message: "boom" }); process.exit(3); }
    const out = get("--out-dir") + "/sample-" + (i + 1) + ".wav";
    wav(out, Number(process.env.STUB_SECONDS || 3), 150 + seed * 10);
    emit({ event: "sample", index: i + 1, seed, file: out, sampleRate: 24000, seconds: 3 });
  });
  emit({ event: "done", sampleRate: 24000 });
  process.exit(0);
}
wav(get("--out"), 1, 200);
emit({ event: "done", sampleRate: 24000, seconds: 1 });
`;

interface Setup {
  home: IsolatedHome;
  stub: string;
  models: { design: string; base: string; customVoice: string };
  run: (args: string[], env?: NodeJS.ProcessEnv) => ReturnType<typeof runCli>;
  calls: () => Promise<string[][]>;
}

async function setup(): Promise<Setup> {
  const home = await createIsolatedHome();
  const js = join(home.home, "stub-helper.cjs");
  const stub = join(home.home, "stub-python");
  const log = join(home.home, "stub-calls.jsonl");
  await writeFile(js, STUB_NODE);
  await writeFile(stub, `#!/bin/sh\nshift\nshift\nexec "${process.execPath}" "${js}" "$@"\n`);
  await chmod(stub, 0o755);
  const folder = async (name: string, type: string) => {
    const dir = join(home.home, "models", name);
    await mkdir(join(dir, "speech_tokenizer"), { recursive: true });
    await writeFile(join(dir, "model.safetensors"), "w");
    await writeFile(join(dir, "speech_tokenizer", "model.safetensors"), "w");
    await writeFile(join(dir, "config.json"), JSON.stringify({ model_type: "qwen3_tts", tts_model_type: type }));
    return dir;
  };
  const models = { design: await folder("design", "voice_design"), base: await folder("base", "base"), customVoice: await folder("custom", "custom_voice") };
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    runCli(["speech", ...args], { env: { ...home.env, STUB_LOG: log, ...env }, cwd: home.workspace, timeoutMs: 60_000 });
  const calls = async () =>
    existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) : [];
  return { home, stub, models, run, calls };
}

const voicesDir = (home: IsolatedHome) => join(home.home, ".orvlet", "designed-voices");

interface PreviewJson {
  id: string;
  description: string;
  text: string;
  folder: string;
  design: { route: string; licence: string; weightsSha256: string };
  samples: Array<{ index: number; seed: number; sha256: string; seconds: number; file: string }>;
}

test("designing a voice checks the description and the VoiceDesign folder before anything starts", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, stub, models, run, calls } = await setup();
  t.after(() => home.cleanup());
  const design = (extra: string[]) => run(["voice", "design", "--python", stub, ...extra]);

  assert.equal((await design(["--model-dir", models.design])).code, 2, "a description is required");
  assert.equal((await design(["--model-dir", models.design, "--description", "x".repeat(501)])).code, 2);
  assert.equal((await design(["--model-dir", models.design, "--description", "warm", "--samples", "5"])).code, 2);
  const noModel = await design(["--description", "warm and low"]);
  assert.equal(noModel.code, 1);
  assert.match(noModel.stderr, /^model-missing:/m);
  const base = await design(["--model-dir", models.base, "--description", "warm and low"]);
  assert.equal(base.code, 1);
  assert.match(base.stderr, /model-not-voice-design/);
  const custom = await design(["--model-dir", models.customVoice, "--description", "warm and low"]);
  assert.match(custom.stderr, /model-not-voice-design/);
  assert.deepEqual(await calls(), [], "no refusal started the helper");
  assert.equal(existsSync(join(voicesDir(home), "previews")), false, "no refusal wrote a preview");

  // The VoiceDesign folder is not a reference route: say refuses it like any non-Base checkpoint.
  const sayDesign = await run(["say", "--route", "qwen3-tts-design", "--text", "Hi", "--out", "x.wav", "--python", stub]);
  assert.equal(sayDesign.code, 2);

  // A helper failure part-way keeps no preview, and a network refusal is reported.
  const failed = await design(["--model-dir", models.design, "--description", "warm", "--samples", "2"], );
  assert.equal(failed.code, 0, failed.stderr);
  const previewsBefore = (await readdir(join(voicesDir(home), "previews"))).length;
  const second = await run(["voice", "design", "--python", stub, "--model-dir", models.design, "--description", "warm", "--samples", "2"], { STUB_FAIL: "second" });
  assert.equal(second.code, 1);
  const network = await run(["voice", "design", "--python", stub, "--model-dir", models.design, "--description", "warm"], { STUB_FAIL: "network" });
  assert.equal(network.code, 1);
  assert.match(network.stderr, /network-refused/);
  assert.equal((await readdir(join(voicesDir(home), "previews"))).length, previewsBefore, "failed designs leave nothing behind");
});

test("a designed voice is previewed, saved, used for speech, renamed and deleted", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, stub, models, run, calls } = await setup();
  t.after(() => home.cleanup());
  const designed = await run([
    "voice", "design", "--python", stub, "--model-dir", models.design,
    "--description", "  A warm, low and slow voice\nwith a slight accent ", "--samples", "3", "--seed", "7", "--json",
  ]);
  assert.equal(designed.code, 0, designed.stderr);
  const preview = JSON.parse(designed.stdout) as PreviewJson;
  assert.match(preview.id, /^pv-/);
  assert.equal(preview.description, "A warm, low and slow voice with a slight accent");
  assert.equal(preview.design.route, "qwen3-tts-design");
  assert.equal(preview.design.licence, "Apache-2.0");
  assert.deepEqual(preview.samples.map((sample) => [sample.index, sample.seed]), [[1, 7], [2, 8], [3, 9]]);
  const [args] = await calls();
  const get = (key: string) => args![args!.indexOf(key) + 1];
  assert.equal(get("--task"), "design");
  assert.equal(get("--description"), preview.description);
  assert.equal(get("--seeds"), "7,8,9");
  assert.equal((await stat(preview.folder)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(preview.folder)).sort(), ["preview.json", "sample-1.wav", "sample-2.wav", "sample-3.wav"]);
  assert.equal((JSON.parse((await run(["voice", "previews", "--json"])).stdout) as unknown[]).length, 1);

  // Only a sample the design route wrote can become a voice.
  assert.equal((await run(["voice", "save", "--preview", preview.id, "--sample", "4", "--name", "Warm"])).code, 2);
  const tampered = join(preview.folder, "sample-1.wav");
  const original = await readFile(tampered);
  await writeFile(tampered, Buffer.concat([original, Buffer.from([0, 0])]));
  const changed = await run(["voice", "save", "--preview", preview.id, "--sample", "1", "--name", "Warm"]);
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /missing or changed/);

  const saved = await run(["voice", "save", "--preview", preview.id, "--sample", "2", "--name", "Warm narrator", "--json"]);
  assert.equal(saved.code, 0, saved.stderr);
  const voice = JSON.parse(saved.stdout) as { id: string; name: string; origin: string; description: string; design: { seed: number }; reference: { sha256: string; transcript: string } };
  assert.match(voice.id, /^dv-/);
  assert.equal(voice.origin, "designed");
  assert.equal(voice.design.seed, 8);
  assert.equal(voice.reference.sha256, preview.samples[1]!.sha256);
  assert.equal(voice.reference.transcript, preview.text);
  assert.equal(existsSync(preview.folder), false, "saving removes the preview");
  const voiceDir = join(voicesDir(home), voice.id);
  assert.equal((await stat(voiceDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(voiceDir, "voice.wav"))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(voiceDir)).sort(), ["voice.json", "voice.wav"]);

  // Speaking uses the kept clip and its words as the Base model's reference.
  const sayArgs = ["say", "--route", "qwen3-tts-clone", "--designed-voice", voice.id, "--text", "Your build passed.", "--python", stub];
  const missing = await run([...sayArgs, "--out", "r.wav"]);
  assert.match(missing.stderr, /^model-missing:/m);
  const wrongModel = await run([...sayArgs, "--out", "r.wav", "--model-dir", models.design]);
  assert.match(wrongModel.stderr, /model-not-reference-conditioned/);
  assert.equal((await run([...sayArgs, "--out", "r.wav", "--model-dir", models.base, "--profile", "vp-x"])).code, 2, "a profile and a designed voice are exclusive");
  const spoken = await run([...sayArgs, "--out", "reply.wav", "--model-dir", models.base, "--json"]);
  assert.equal(spoken.code, 0, spoken.stderr);
  const result = JSON.parse(spoken.stdout) as { designedVoice: { id: string; name: string; referenceSha256: string } };
  assert.equal(result.designedVoice.id, voice.id);
  const cloneArgs = (await calls()).at(-1)!;
  assert.equal(cloneArgs[cloneArgs.indexOf("--task") + 1], "clone");
  assert.equal(cloneArgs[cloneArgs.indexOf("--ref-audio") + 1], join(voiceDir, "voice.wav"));
  assert.equal(cloneArgs[cloneArgs.indexOf("--ref-text") + 1], preview.text);

  // Rename persists; list shows it; a changed clip is refused; delete removes the folder.
  const renamed = await run(["voice", "rename", voice.id, "--name", "Evening narrator"]);
  assert.equal(renamed.code, 0, renamed.stderr);
  const listed = JSON.parse((await run(["voice", "list", "--json"])).stdout) as Array<{ id: string; name: string }>;
  assert.deepEqual(listed.map((entry) => [entry.id, entry.name]), [[voice.id, "Evening narrator"]]);
  await writeFile(join(voiceDir, "voice.wav"), original);
  const stale = await run([...sayArgs, "--out", "stale.wav", "--model-dir", models.base]);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /missing or changed/);
  assert.equal((await run(["voice", "delete", voice.id])).code, 0);
  assert.equal(existsSync(voiceDir), false);
  assert.match((await run(["voice", "list"])).stdout, /No designed voices/);
  assert.equal((await run(["voice", "delete", "../../etc"])).code, 1, "ids are never paths");

  // Discard removes a preview that was not kept.
  const another = JSON.parse((await run(["voice", "design", "--python", stub, "--model-dir", models.design, "--description", "bright", "--json"])).stdout) as PreviewJson;
  assert.equal((await run(["voice", "discard", another.id])).code, 0);
  assert.equal(existsSync(another.folder), false);
});

test("a sample outside 2–30 s cannot become a designed voice", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, stub, models, run } = await setup();
  t.after(() => home.cleanup());
  const designed = await run(["voice", "design", "--python", stub, "--model-dir", models.design, "--description", "tiny", "--json"], { STUB_SECONDS: "1" });
  const preview = JSON.parse(designed.stdout) as PreviewJson;
  const saved = await run(["voice", "save", "--preview", preview.id, "--sample", "1", "--name", "Short"]);
  assert.equal(saved.code, 1);
  assert.match(saved.stderr, /2–30 s sample/);
});

// ── Real models (opt-in) ──

const PYTHON = process.env.ORVLET_AUDIO_PYTHON;
const MODELS = process.env.ORVLET_SPEECH_MODELS;
const DESIGN_MODEL = MODELS ? join(MODELS, "mlx-community--Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16") : "";
const BASE_MODEL = MODELS ? join(MODELS, "mlx-community--Qwen3-TTS-12Hz-0.6B-Base-bf16") : "";
const SENSEVOICE_MODEL = MODELS ? join(MODELS, "mlx-community--SenseVoiceSmall") : "";
const realSkip =
  PYTHON && MODELS && process.platform === "darwin" && existsSync(join(DESIGN_MODEL, "config.json"))
    ? false
    : "set ORVLET_AUDIO_PYTHON and ORVLET_SPEECH_MODELS (with the VoiceDesign folder) to run the real models";
const REPLY = "Your tests passed and the build is ready.";

/** Median fundamental frequency (Hz) of the voiced 40 ms frames, by normalized autocorrelation. */
function medianPitch(audio: PcmAudio): number {
  const x = audio.channels[0]!;
  const rate = audio.sampleRate;
  const frame = Math.round(0.04 * rate);
  const minLag = Math.floor(rate / 400);
  const maxLag = Math.ceil(rate / 60);
  const pitches: number[] = [];
  for (let start = 0; start + frame + maxLag < x.length; start += frame) {
    let energy = 0;
    for (let i = 0; i < frame; i += 1) energy += x[start + i]! ** 2;
    if (Math.sqrt(energy / frame) < 0.02) continue;
    let bestLag = 0;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let sum = 0;
      let e2 = 0;
      for (let i = 0; i < frame; i += 1) {
        sum += x[start + i]! * x[start + i + lag]!;
        e2 += x[start + i + lag]! ** 2;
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
  return pitches.length ? pitches[Math.floor(pitches.length / 2)]! : 0;
}

const words = (text: string) => text.toLowerCase().replace(/[^a-z\s]/gu, " ").split(/\s+/u).filter(Boolean);

test("real models: two described voices are designed offline, kept, speak a reply and differ as described", { skip: realSkip, timeout: 1_800_000 }, async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, run } = await setup();
  t.after(() => home.cleanup());
  // Offline: the CLI and its helper run under a sandbox profile that denies every network operation.
  const sandbox = ["-p", "(version 1)(allow default)(deny network-outbound (remote ip))(deny network-inbound)(deny network-bind)"];
  const designOffline = (description: string) => {
    const done = spawnSync(
      "/usr/bin/sandbox-exec",
      [...sandbox, process.execPath, CLI_BUNDLE, "speech", "voice", "design", "--description", description, "--model-dir", DESIGN_MODEL, "--samples", "2", "--python", PYTHON!, "--json"],
      { cwd: home.workspace, env: home.env, encoding: "utf8", timeout: 900_000 },
    );
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout) as PreviewJson;
  };
  const deep = designOffline("A deep, low-pitched, calm male voice that speaks slowly.");
  const bright = designOffline("A bright, high-pitched, cheerful young female voice.");
  for (const preview of [deep, bright]) {
    for (const sample of preview.samples) assert.ok(sample.seconds > 1.5 && sample.seconds < 20, `${sample.seconds} s preview`);
  }
  const pitchOf = async (path: string) => medianPitch(parseWav(new Uint8Array(await readFile(path))));
  const previewPitch = {
    deep: await Promise.all(deep.samples.map((sample) => pitchOf(join(deep.folder, sample.file)))),
    bright: await Promise.all(bright.samples.map((sample) => pitchOf(join(bright.folder, sample.file)))),
  };
  t.diagnostic(`preview median pitch (Hz): ${JSON.stringify(previewPitch)}`);

  const keep = async (preview: PreviewJson, name: string) => {
    const saved = await run(["voice", "save", "--preview", preview.id, "--sample", "1", "--name", name, "--json"]);
    assert.equal(saved.code, 0, saved.stderr);
    return (JSON.parse(saved.stdout) as { id: string }).id;
  };
  const deepId = await keep(deep, "Deep narrator");
  const brightId = await keep(bright, "Bright helper");
  const speak = async (id: string, out: string) => {
    const spoken = await run(["say", "--route", "qwen3-tts-clone", "--designed-voice", id, "--model-dir", BASE_MODEL, "--text", REPLY, "--out", out, "--python", PYTHON!, "--json"], );
    assert.equal(spoken.code, 0, spoken.stderr);
    return pitchOf(join(home.workspace, out));
  };
  const replyPitch = { deep: await speak(deepId, "deep-reply.wav"), bright: await speak(brightId, "bright-reply.wav") };
  t.diagnostic(`reply median pitch (Hz): ${JSON.stringify(replyPitch)}`);
  assert.ok(previewPitch.bright[0]! > previewPitch.deep[0]! * 1.3, "the bright description yields a higher voice than the deep one");
  assert.ok(replyPitch.bright > replyPitch.deep * 1.3, "each kept voice keeps its pitch in a spoken reply");
  const heard = await run(["transcribe", "--route", "sensevoice", "--model-dir", SENSEVOICE_MODEL, "--audio", "deep-reply.wav", "--language", "en", "--python", PYTHON!, "--json"]);
  assert.equal(heard.code, 0, heard.stderr);
  const text = (JSON.parse(heard.stdout) as { text: string }).text;
  t.diagnostic(`SenseVoice heard: ${text}`);
  const got = new Set(words(text));
  const expected = words(REPLY);
  assert.ok(expected.filter((word) => got.has(word)).length >= expected.length - 2, `heard "${text}"`);

  // Kept voices survive a new CLI process (they are files), and delete removes one completely.
  const listed = JSON.parse((await run(["voice", "list", "--json"])).stdout) as Array<{ id: string }>;
  assert.deepEqual(listed.map((entry) => entry.id).sort(), [deepId, brightId].sort());
  assert.equal((await run(["voice", "delete", brightId])).code, 0);
  assert.equal(existsSync(join(voicesDir(home), brightId)), false);
  const gone = await run(["say", "--route", "qwen3-tts-clone", "--designed-voice", brightId, "--model-dir", BASE_MODEL, "--text", REPLY, "--out", "gone.wav", "--python", PYTHON!]);
  assert.equal(gone.code, 1);
});
