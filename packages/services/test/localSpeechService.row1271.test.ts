// Run with: pnpm exec tsx --test packages/services/test/localSpeechService.row1271.test.ts
// specs/local-speech-routes.md, "Desktop": the desktop's local speech service runs the real
// `orvlet speech` command (from source here, as the built CLI does) with a stub "python" that speaks
// the helper protocol, so no model loads: Kokoro and voice-profile speech come back as WAV bytes,
// SenseVoice dictation text comes back from a temporary WAV that is removed, the profile store is
// the data root's voice-profiles/, refusals happen before any process, the CLI's reason is shown,
// and a cancelled rendering stops the whole process group.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { encodeWav } from "@orvlet/shared/audio-edit";
import { VOICE_PROFILE_CONSENT_STATEMENT } from "@orvlet/shared";
import { VOICE_CONSENT_STATEMENT } from "../../../apps/orvlet-cli/packages/cli/src/speech/profiles.ts";
import { createLocalSpeechService } from "../src/local-speech/localSpeechService.js";

const entry = resolve(import.meta.dirname, "../../../tests/support/orvlet-speech-entry.ts");

// Stub helper: logs its arguments and pid, then writes a one-second WAV to --out (or a transcript).
const STUB = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ pid: process.pid, args: a }) + "\\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "start", weightsSha256: "0".repeat(64) });
if (process.env.STUB_SLEEP) { setTimeout(() => {}, 600000); return; }
if (get("--task") === "sensevoice") {
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ audioBytes: fs.statSync(get("--audio")).size }) + "\\n");
  emit({ event: "transcript", text: "stub transcript", language: get("--language"), emotion: "NEUTRAL", audioEvent: "Speech" });
  process.exit(0);
}
const rate = 24000, n = rate;
const b = Buffer.alloc(44 + n * 2);
b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
fs.writeFileSync(get("--out") + ".part", b); fs.renameSync(get("--out") + ".part", get("--out"));
emit({ event: "done", sampleRate: rate, seconds: 1, ...(get("--task") === "kokoro" ? { espeakFallback: false } : {}) });
`;

function tone(seconds: number, rate = 16_000): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i += 1) samples[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
  return encodeWav({ sampleRate: rate, channels: [samples] });
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "local-speech-"));
  const dataRoot = join(root, "data");
  await mkdir(dataRoot);
  await writeFile(join(root, "stub.cjs"), STUB);
  const python = join(root, "python");
  await writeFile(python, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "stub.cjs")}" "$@"\n`);
  await chmod(python, 0o755);
  const log = join(root, "stub.log");
  await writeFile(log, "");
  const kokoro = join(root, "kokoro");
  await mkdir(join(kokoro, "voices"), { recursive: true });
  for (const file of ["kokoro-v1_0.safetensors", "config.json", "voices/af_heart.safetensors", "voices/am_adam.safetensors", "voices/README.md"]) {
    await writeFile(join(kokoro, file), "x");
  }
  const sensevoice = join(root, "sensevoice");
  await mkdir(sensevoice);
  for (const file of ["model.safetensors", "config.json", "am.mvn", "chn_jpn_yue_eng_ko_spectok.bpe.model"]) await writeFile(join(sensevoice, file), "x");
  const clone = join(root, "clone");
  await mkdir(join(clone, "speech_tokenizer"), { recursive: true });
  await writeFile(join(clone, "model.safetensors"), "x");
  await writeFile(join(clone, "speech_tokenizer/model.safetensors"), "x");
  await writeFile(join(clone, "config.json"), JSON.stringify({ model_type: "qwen3_tts", tts_model_type: "base" }));
  let spawns = 0;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, STUB_LOG: log };
  const service = createLocalSpeechService({
    program: () => {
      spawns += 1;
      return { file: process.execPath, args: ["--import", import.meta.resolve("tsx"), entry], env: {} };
    },
    dataRoot: () => dataRoot,
    baseEnv: () => env,
  });
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { pid?: number; args?: string[]; audioBytes?: number });
  return { root, dataRoot, python, kokoro, sensevoice, clone, env, service, calls, spawns: () => spawns };
}

test("the desktop consent statement is the CLI's", () => {
  assert.equal(VOICE_PROFILE_CONSENT_STATEMENT, VOICE_CONSENT_STATEMENT);
});

test("Kokoro speech and SenseVoice dictation run orvlet speech and clean up", { timeout: 120_000 }, async () => {
  const s = await setup();
  try {
    const config = { python: s.python, kokoroModelPath: s.kokoro, senseVoiceModelPath: s.sensevoice };
    const signal = new AbortController().signal;
    const spoken = await s.service.synthesize(config, { route: "kokoro", text: "The build finished.", speed: 1.2 }, signal);
    assert.equal(spoken.ok, true, JSON.stringify(spoken));
    if (!spoken.ok) return;
    assert.equal(spoken.route, "kokoro");
    assert.equal(spoken.sampleRate, 24_000);
    assert.equal(spoken.espeakFallback, false, "the CLI's espeak-ng state reaches the desktop");
    assert.equal(Buffer.from(spoken.audio.subarray(0, 4)).toString(), "RIFF");
    const say = (await s.calls()).find((call) => call.args?.includes("kokoro"))!.args!;
    assert.equal(say[say.indexOf("--voice-file") + 1], join(s.kokoro, "voices", "af_heart.safetensors"), "default voice af_heart");
    assert.equal(say[say.indexOf("--speed") + 1], "1.2");
    assert.equal(say[0], "-I", "the helper runs isolated");

    const voices = await s.service.listKokoroVoices(config);
    assert.deepEqual(voices, { ok: true, voices: ["af_heart", "am_adam"] });

    const text = await s.service.transcribe(config, tone(2), "en-US", signal);
    assert.equal(text, "stub transcript");
    const transcribeCall = (await s.calls()).find((call) => call.args?.includes("sensevoice"))!.args!;
    assert.equal(transcribeCall[transcribeCall.indexOf("--language") + 1], "en", "en-US maps to SenseVoice's en");
    assert.ok(((await s.calls()).find((call) => call.audioBytes)?.audioBytes ?? 0) > 60_000, "the recording reached the helper");
    const leftovers = (await readdir(tmpdir())).filter((name) => name.startsWith("orvlet-local-speech-") || name.startsWith("orvlet-speech-"));
    for (const name of leftovers) {
      // Another test may be running; only folders of this run would hold this run's audio.
      const files = await readdir(join(tmpdir(), name)).catch(() => []);
      assert.ok(!files.some((file) => file.startsWith("dictation-")), `a dictation WAV was left in ${name}`);
    }
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("refusals: no Python or model folder starts nothing; the CLI's model-missing reason is shown", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    const signal = new AbortController().signal;
    const noPython = await s.service.synthesize({ kokoroModelPath: s.kokoro }, { route: "kokoro", text: "Hello." }, signal);
    assert.equal(noPython.ok, false);
    assert.equal(noPython.ok ? "" : noPython.code, "python-missing");
    const noFolder = await s.service.synthesize({ python: s.python }, { route: "voiceProfile", text: "Hello.", profileId: `vp-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}` }, signal);
    assert.equal(noFolder.ok ? "" : noFolder.code, "model-missing");
    assert.equal(s.spawns(), 0, "nothing was started");
    await rm(join(s.kokoro, "config.json"));
    const broken = await s.service.synthesize({ python: s.python, kokoroModelPath: s.kokoro }, { route: "kokoro", text: "Hello." }, signal);
    assert.equal(broken.ok, false);
    assert.equal(broken.ok ? "" : broken.code, "model-missing");
    assert.match(broken.ok ? "" : broken.message, /kokoro model folder needs/u);
    assert.equal((await s.calls()).length, 0, "the CLI refused before starting the helper");
    await assert.rejects(s.service.transcribe({ python: s.python }, tone(2), "en", signal), /SenseVoice folder/u);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("voice profiles: create from a recording with consent, speak in it, delete it", { timeout: 120_000 }, async () => {
  const s = await setup();
  try {
    const clip = join(s.root, "recording-1.wav");
    await writeFile(clip, tone(3));
    const created = await s.service.createProfile({ name: "Test voice", transcript: "Hello from the test.", referencePath: clip, source: "recording" });
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) return;
    assert.equal(created.profile.consent.source, "recording");
    assert.equal(created.profile.consent.originalName, "recording-1.wav");
    assert.ok(Math.abs(created.profile.seconds - 3) < 0.01);
    const stored = await readdir(join(s.dataRoot, "voice-profiles"));
    assert.deepEqual(stored, [created.profile.id], "the profile is under the data root");
    const listed = await s.service.listProfiles();
    assert.deepEqual(listed.ok ? listed.profiles.map((profile) => profile.id) : [], [created.profile.id]);

    const signal = new AbortController().signal;
    const config = { python: s.python, cloneModelPath: s.clone };
    const spoken = await s.service.synthesize(config, { route: "voiceProfile", text: "The tests passed.", profileId: created.profile.id }, signal);
    assert.equal(spoken.ok, true, JSON.stringify(spoken));
    assert.equal(spoken.ok ? spoken.route : "", "qwen3-tts-clone");
    const cloneCall = (await s.calls()).find((call) => call.args?.includes("clone"))!.args!;
    assert.equal(cloneCall[cloneCall.indexOf("--ref-audio") + 1], join(s.dataRoot, "voice-profiles", created.profile.id, "reference.wav"));
    assert.equal(cloneCall[cloneCall.indexOf("--ref-text") + 1], "Hello from the test.");

    assert.deepEqual(await s.service.deleteProfile(created.profile.id), { ok: true });
    assert.deepEqual(await s.service.listProfiles(), { ok: true, profiles: [] });
    const gone = await s.service.synthesize(config, { route: "voiceProfile", text: "Again.", profileId: created.profile.id }, signal);
    assert.equal(gone.ok, false);
    assert.match(gone.ok ? "" : gone.message, /Unknown voice profile/u);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("cancelling a rendering stops the CLI and its helper and keeps no audio", { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.env.STUB_SLEEP = "1";
    const controller = new AbortController();
    const pending = s.service.synthesize({ python: s.python, kokoroModelPath: s.kokoro }, { route: "kokoro", text: "A long sentence." }, controller.signal);
    let helperPid: number | undefined;
    for (let i = 0; i < 200 && !helperPid; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      helperPid = (await s.calls()).find((call) => call.pid)?.pid;
    }
    assert.ok(helperPid, "the helper started");
    controller.abort();
    const result = await pending;
    assert.deepEqual(result, { ok: false, message: "Speech rendering was cancelled.", cancelled: true });
    let alive = true;
    for (let i = 0; i < 50 && alive; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        process.kill(helperPid!, 0);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the helper process is gone");
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});
