// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/speech-command.row1271.test.ts
// `orvlet speech` (specs/local-speech-routes.md): the built CLI in an isolated home. The hermetic
// tests use a stub "python" that speaks the helper protocol, so no model loads. The real-model tests
// run only when ORVLET_AUDIO_PYTHON (a Python with mlx-audio) and ORVLET_SPEECH_MODELS (a folder with
// the model folders below) are set; they synthesize and transcribe with the real models, and the
// offline case runs the CLI under a macOS sandbox profile that denies all network access.
// Reference clips are macOS system voices made with `say` (not a person, no microphone).
// Needs `node scripts/build-desktop-agent-cli.mjs` first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { encodeWav, parseWav, type PcmAudio } from "@orvlet/shared/audio-edit";
import { CLI_BUNDLE, createIsolatedHome, runCli, type IsolatedHome } from "./headless-harness.ts";

const BUNDLE_NEEDED = `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`;
const CONSENT = "I am the speaker in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac.";

function tone(seconds: number, hz: number, rate = 16_000): PcmAudio {
  const n = Math.round(seconds * rate);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i += 1) samples[i] = 0.3 * Math.sin((2 * Math.PI * hz * i) / rate);
  return { sampleRate: rate, channels: [samples] };
}

// Stub helper: records its arguments, then writes a one-second WAV to --out (or a transcript).
const STUB_NODE = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(a) + "\\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "start", weightsSha256: "0".repeat(64) });
if (process.env.STUB_FAIL === "network") { emit({ event: "error", code: "network-refused", message: "network access is disabled for the Orvlet speech helper" }); process.exit(5); }
if (get("--task") === "sensevoice") { emit({ event: "transcript", text: "stub transcript", language: "en", emotion: "NEUTRAL", audioEvent: "Speech" }); process.exit(0); }
const rate = 24000, n = rate;
const b = Buffer.alloc(44 + n * 2);
b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 200 * i / rate)), 44 + i * 2);
fs.writeFileSync(get("--out") + ".part", b); fs.renameSync(get("--out") + ".part", get("--out"));
emit({ event: "done", sampleRate: rate, seconds: 1 });
`;

interface Setup {
  home: IsolatedHome;
  stub: string;
  log: string;
  models: { clone: string; customVoice: string; kokoro: string; sensevoice: string };
  run: (args: string[], env?: NodeJS.ProcessEnv) => ReturnType<typeof runCli>;
  calls: () => Promise<string[][]>;
}

async function setup(): Promise<Setup> {
  const home = await createIsolatedHome();
  const js = join(home.home, "stub-helper.cjs");
  const stub = join(home.home, "stub-python");
  const log = join(home.home, "stub-calls.jsonl");
  await writeFile(js, STUB_NODE);
  // The CLI runs "python -I helper.py ..."; the stub drops -I and the helper path.
  await writeFile(stub, `#!/bin/sh\nshift\nshift\nexec "${process.execPath}" "${js}" "$@"\n`);
  await chmod(stub, 0o755);
  const folder = async (name: string, files: Record<string, string>) => {
    const dir = join(home.home, "models", name);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), content);
    }
    return dir;
  };
  const models = {
    clone: await folder("qwen3-base", {
      "model.safetensors": "w",
      "config.json": JSON.stringify({ model_type: "qwen3_tts", tts_model_type: "base" }),
      "speech_tokenizer/model.safetensors": "w",
    }),
    customVoice: await folder("qwen3-custom", {
      "model.safetensors": "w",
      "config.json": JSON.stringify({ model_type: "qwen3_tts", tts_model_type: "custom_voice" }),
      "speech_tokenizer/model.safetensors": "w",
    }),
    kokoro: await folder("kokoro", { "kokoro-v1_0.safetensors": "w", "config.json": "{}", "voices/af_heart.safetensors": "v" }),
    sensevoice: await folder("sensevoice", {
      "model.safetensors": "w",
      "config.json": "{}",
      "am.mvn": "m",
      "chn_jpn_yue_eng_ko_spectok.bpe.model": "b",
    }),
  };
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    runCli(["speech", ...args], { env: { ...home.env, STUB_LOG: log, ...env }, cwd: home.workspace, timeoutMs: 60_000 });
  const calls = async () =>
    existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) : [];
  return { home, stub, log, models, run, calls };
}

const profilesDir = (home: IsolatedHome) => join(home.home, ".orvlet", "voice-profiles");

test("a voice profile needs the exact consent statement, a usable clip and its transcript", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, run } = await setup();
  t.after(() => home.cleanup());
  const clip = join(home.workspace, "me.wav");
  await writeFile(clip, encodeWav(tone(4, 180), 16));
  const base = ["profile", "create", "--name", "My voice", "--reference", clip, "--transcript", "This is my voice."];

  const none = await run(base);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /explicit consent/);
  const wrong = await run([...base, "--consent", "yes"]);
  assert.equal(wrong.code, 2);
  assert.equal(existsSync(profilesDir(home)), false, "a refused profile writes nothing");

  const short = join(home.workspace, "short.wav");
  await writeFile(short, encodeWav(tone(1, 180), 16));
  const tooShort = await run(["profile", "create", "--name", "x", "--reference", short, "--transcript", "Hi.", "--consent", CONSENT]);
  assert.equal(tooShort.code, 1);
  assert.match(tooShort.stderr, /2–30 seconds/);
  const notWav = join(home.workspace, "clip.txt");
  await writeFile(notWav, "not audio");
  assert.equal((await run(["profile", "create", "--name", "x", "--reference", notWav, "--transcript", "Hi.", "--consent", CONSENT])).code, 1);

  const created = await run([...base, "--consent", CONSENT, "--source", "recording", "--json"]);
  assert.equal(created.code, 0, created.stderr);
  const profile = JSON.parse(created.stdout) as { id: string; consent: { statement: string; source: string; givenAt: string; originalName: string }; reference: { sha256: string; seconds: number; transcript: string } };
  assert.match(profile.id, /^vp-/);
  assert.deepEqual(
    { statement: profile.consent.statement, source: profile.consent.source, originalName: profile.consent.originalName },
    { statement: CONSENT, source: "recording", originalName: "me.wav" },
  );
  assert.equal(profile.reference.transcript, "This is my voice.");
  assert.equal(profile.reference.seconds, 4);
  // The clip is stored as-is, privately, only under the data root.
  const dir = join(profilesDir(home), profile.id);
  assert.deepEqual(await readFile(join(dir, "reference.wav")), await readFile(clip));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "reference.wav"))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dir)).sort(), ["profile.json", "reference.wav"]);

  const listed = JSON.parse((await run(["profile", "list", "--json"])).stdout) as Array<{ id: string }>;
  assert.deepEqual(listed.map((entry) => entry.id), [profile.id]);

  const deleted = await run(["profile", "delete", profile.id]);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.equal(existsSync(dir), false, "delete removes the clip and the consent record");
  assert.match((await run(["profile", "list"])).stdout, /No voice profiles/);
  assert.equal((await run(["profile", "delete", profile.id])).code, 1);
  assert.equal((await run(["profile", "delete", "../../etc"])).code, 1, "ids are never paths");
});

test("reference synthesis refuses a missing model, a non-Base checkpoint and a changed clip before any process starts", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, stub, models, run, calls } = await setup();
  t.after(() => home.cleanup());
  const clip = join(home.workspace, "me.wav");
  await writeFile(clip, encodeWav(tone(4, 180), 16));
  const created = await run(["profile", "create", "--name", "Me", "--reference", clip, "--transcript", "This is my voice.", "--consent", CONSENT, "--json"]);
  const { id } = JSON.parse(created.stdout) as { id: string };
  const say = (extra: string[], out = "out.wav") =>
    run(["say", "--route", "qwen3-tts-clone", "--profile", id, "--text", "Hello there.", "--out", out, "--python", stub, ...extra]);

  const noModel = await say([]);
  assert.equal(noModel.code, 1);
  assert.match(noModel.stderr, /^model-missing:/m);
  const emptyModel = await say(["--model-dir", join(home.home, "models", "absent")]);
  assert.match(emptyModel.stderr, /^model-missing:/m);
  const custom = await say(["--model-dir", models.customVoice]);
  assert.equal(custom.code, 1);
  assert.match(custom.stderr, /model-not-reference-conditioned/);
  const unknown = await run(["say", "--route", "qwen3-tts-clone", "--profile", "vp-00000000-0000-4000-8000-000000000000", "--text", "Hi", "--out", "x.wav", "--model-dir", models.clone, "--python", stub]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown voice profile/);
  assert.deepEqual(await calls(), [], "no refusal started the helper");
  assert.equal(existsSync(join(home.workspace, "out.wav")), false, "no refusal produced audio");

  const ok = await say(["--model-dir", models.clone, "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  const result = JSON.parse(ok.stdout) as { route: string; profile: { id: string; consent: { statement: string } }; seconds: number; sampleRate: number; helperSha256: string };
  assert.equal(result.route, "qwen3-tts-clone");
  assert.equal(result.profile.id, id);
  assert.equal(result.profile.consent.statement, CONSENT);
  assert.equal(parseWav(new Uint8Array(await readFile(join(home.workspace, "out.wav")))).sampleRate, 24_000);
  const [args] = await calls();
  const get = (key: string) => args![args!.indexOf(key) + 1];
  assert.equal(get("--task"), "clone");
  assert.equal(get("--ref-audio"), join(profilesDir(home), id, "reference.wav"), "the stored clip, never the original file");
  assert.equal(get("--ref-text"), "This is my voice.");

  // An existing output is never overwritten; a changed reference clip is refused.
  assert.equal((await say(["--model-dir", models.clone])).code, 1);
  await writeFile(join(profilesDir(home), id, "reference.wav"), encodeWav(tone(4, 300), 16));
  const changed = await say(["--model-dir", models.clone], "again.wav");
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /missing or changed/);
  assert.equal((await calls()).length, 1);

  // The helper's own refusal (a route that tried the network) is reported and leaves no audio.
  await writeFile(join(profilesDir(home), id, "reference.wav"), await readFile(clip));
  const network = await run(
    ["say", "--route", "qwen3-tts-clone", "--profile", id, "--text", "Hi", "--out", "net.wav", "--model-dir", models.clone, "--python", stub],
    { STUB_FAIL: "network" },
  );
  assert.equal(network.code, 1);
  assert.match(network.stderr, /network-refused/);
  assert.equal(existsSync(join(home.workspace, "net.wav")), false);
});

test("Kokoro speech and SenseVoice transcription check their model folders and report the route", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, stub, models, run, calls } = await setup();
  t.after(() => home.cleanup());
  const missingVoice = await run(["say", "--route", "kokoro", "--model-dir", models.kokoro, "--voice", "am_adam", "--text", "Hi", "--out", "k.wav", "--python", stub]);
  assert.equal(missingVoice.code, 1);
  assert.match(missingVoice.stderr, /no voice am_adam/);
  const spoken = await run(["say", "--route", "kokoro", "--model-dir", models.kokoro, "--voice", "af_heart", "--text", "The build finished.", "--out", "k.wav", "--python", stub, "--json"]);
  assert.equal(spoken.code, 0, spoken.stderr);
  assert.equal((JSON.parse(spoken.stdout) as { licence: string }).licence, "Apache-2.0");
  const [kokoroArgs] = await calls();
  assert.equal(kokoroArgs![kokoroArgs!.indexOf("--voice-file") + 1], join(models.kokoro, "voices", "af_heart.safetensors"));
  assert.equal((await run(["say", "--route", "kokoro", "--profile", "vp-x", "--model-dir", models.kokoro, "--voice", "af_heart", "--text", "Hi", "--out", "p.wav", "--python", stub])).code, 2);

  const audio = join(home.workspace, "a.wav");
  await writeFile(audio, encodeWav(tone(2, 200), 16));
  const heard = await run(["transcribe", "--route", "sensevoice", "--model-dir", models.sensevoice, "--audio", audio, "--language", "en", "--python", stub, "--json"]);
  assert.equal(heard.code, 0, heard.stderr);
  assert.equal((JSON.parse(heard.stdout) as { text: string }).text, "stub transcript");
  const noModel = await run(["transcribe", "--route", "sensevoice", "--audio", audio, "--python", stub]);
  assert.match(noModel.stderr, /^model-missing:/m);
  assert.equal((await run(["transcribe", "--route", "kokoro", "--model-dir", models.kokoro, "--audio", audio, "--python", stub])).code, 2);
});

// ── Real models (opt-in) ──

const PYTHON = process.env.ORVLET_AUDIO_PYTHON;
const MODELS = process.env.ORVLET_SPEECH_MODELS;
const realSkip = PYTHON && MODELS && process.platform === "darwin" ? false : "set ORVLET_AUDIO_PYTHON and ORVLET_SPEECH_MODELS to run the real models";
const CLONE_MODEL = MODELS ? join(MODELS, "mlx-community--Qwen3-TTS-12Hz-0.6B-Base-bf16") : "";
const KOKORO_MODEL = MODELS ? join(MODELS, "mlx-community--Kokoro-82M-bf16") : "";
const SENSEVOICE_MODEL = MODELS ? join(MODELS, "mlx-community--SenseVoiceSmall") : "";
const SENTENCE = "The weather today is sunny and warm.";

/** A `say` recording as 24 kHz mono 16-bit WAV. */
function sayClip(dir: string, name: string, voice: string, text: string): string {
  const aiff = join(dir, `${name}.aiff`);
  const wav = join(dir, `${name}.wav`);
  assert.equal(spawnSync("/usr/bin/say", ["-v", voice, "-o", aiff, text]).status, 0, `say -v ${voice}`);
  assert.equal(spawnSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@24000", "-c", "1", aiff, wav]).status, 0);
  return wav;
}

/** Median fundamental frequency (Hz) of the voiced 40 ms frames, by normalized autocorrelation. */
function medianPitch(audio: PcmAudio): number {
  const x = audio.channels[0]!;
  const rate = audio.sampleRate;
  const frame = Math.round(0.04 * rate);
  const minLag = Math.floor(rate / 400);
  const maxLag = Math.ceil(rate / 70);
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

test("real models: a consented profile speaks a fixed sentence in its own voice, offline, and is deletable", { skip: realSkip, timeout: 900_000 }, async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, run } = await setup();
  t.after(() => home.cleanup());
  const reference = "This is my own voice, recorded for Orvlet with my consent.";
  const high = sayClip(home.workspace, "high", "Samantha", reference);
  const low = sayClip(home.workspace, "low", "Daniel", reference);
  const create = async (name: string, clip: string) => {
    const created = await run(["profile", "create", "--name", name, "--reference", clip, "--transcript", reference, "--consent", CONSENT, "--json"]);
    assert.equal(created.code, 0, created.stderr);
    return (JSON.parse(created.stdout) as { id: string }).id;
  };
  const highId = await create("Higher voice", high);
  const lowId = await create("Lower voice", low);

  // Offline: the CLI and its helper run under a sandbox profile that denies every network operation.
  const sandbox = ["-p", "(version 1)(allow default)(deny network-outbound (remote ip))(deny network-inbound)(deny network-bind)"];
  const offline = spawnSync(
    "/usr/bin/sandbox-exec",
    [...sandbox, process.execPath, CLI_BUNDLE, "speech", "say", "--route", "qwen3-tts-clone", "--profile", highId, "--model-dir", CLONE_MODEL, "--text", SENTENCE, "--out", "high-out.wav", "--python", PYTHON!, "--json"],
    { cwd: home.workspace, env: home.env, encoding: "utf8", timeout: 600_000 },
  );
  assert.equal(offline.status, 0, offline.stderr);
  const lowRun = await run(["say", "--route", "qwen3-tts-clone", "--profile", lowId, "--model-dir", CLONE_MODEL, "--text", SENTENCE, "--out", "low-out.wav", "--python", PYTHON!, "--json"]);
  assert.equal(lowRun.code, 0, lowRun.stderr);
  const outHigh = parseWav(new Uint8Array(await readFile(join(home.workspace, "high-out.wav"))));
  const outLow = parseWav(new Uint8Array(await readFile(join(home.workspace, "low-out.wav"))));
  for (const out of [outHigh, outLow]) {
    const seconds = out.channels[0]!.length / out.sampleRate;
    assert.ok(seconds > 1.5 && seconds < 15, `${seconds} s of speech`);
  }
  // The voice follows the reference: the higher reference voice yields a higher-pitched result.
  const pitch = {
    referenceHigh: medianPitch(parseWav(new Uint8Array(await readFile(high)))),
    referenceLow: medianPitch(parseWav(new Uint8Array(await readFile(low)))),
    outputHigh: medianPitch(outHigh),
    outputLow: medianPitch(outLow),
  };
  t.diagnostic(`median pitch (Hz): ${JSON.stringify(pitch)}`);
  assert.ok(pitch.referenceHigh > pitch.referenceLow * 1.3, "the two reference voices differ in pitch");
  assert.ok(pitch.outputHigh > pitch.outputLow * 1.2, "each synthesized voice follows its own reference");
  // Intelligibility: SenseVoice hears the fixed sentence in the cloned audio.
  const heard = await run(["transcribe", "--route", "sensevoice", "--model-dir", SENSEVOICE_MODEL, "--audio", "high-out.wav", "--language", "en", "--python", PYTHON!, "--json"]);
  assert.equal(heard.code, 0, heard.stderr);
  const text = (JSON.parse(heard.stdout) as { text: string }).text;
  t.diagnostic(`SenseVoice heard: ${text}`);
  const expected = words(SENTENCE);
  const got = new Set(words(text));
  assert.ok(expected.filter((word) => got.has(word)).length >= expected.length - 2, `heard "${text}"`);

  assert.equal((await run(["profile", "delete", highId])).code, 0);
  const gone = await run(["say", "--route", "qwen3-tts-clone", "--profile", highId, "--model-dir", CLONE_MODEL, "--text", SENTENCE, "--out", "gone.wav", "--python", PYTHON!]);
  assert.equal(gone.code, 1);
  assert.equal(existsSync(join(home.workspace, "gone.wav")), false);
});

test("real models: Kokoro speaks a sentence that SenseVoice transcribes back", { skip: realSkip, timeout: 600_000 }, async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, run } = await setup();
  t.after(() => home.cleanup());
  const sentence = "The build finished and all forty two tests passed.";
  const spoken = await run(["say", "--route", "kokoro", "--model-dir", KOKORO_MODEL, "--voice", "af_heart", "--text", sentence, "--out", "kokoro.wav", "--python", PYTHON!, "--json"]);
  assert.equal(spoken.code, 0, spoken.stderr);
  t.diagnostic(`Kokoro result: ${spoken.stdout.trim()}`);
  const audio = parseWav(new Uint8Array(await readFile(join(home.workspace, "kokoro.wav"))));
  assert.equal(audio.sampleRate, 24_000);
  assert.ok(audio.channels[0]!.length / audio.sampleRate > 1.5);
  const heard = await run(["transcribe", "--route", "sensevoice", "--model-dir", SENSEVOICE_MODEL, "--audio", "kokoro.wav", "--language", "en", "--python", PYTHON!, "--json"]);
  assert.equal(heard.code, 0, heard.stderr);
  const text = (JSON.parse(heard.stdout) as { text: string }).text;
  t.diagnostic(`SenseVoice heard: ${text}`);
  const got = new Set(words(text));
  for (const word of ["build", "finished", "tests", "passed"]) assert.ok(got.has(word), `"${word}" in "${text}"`);
});
