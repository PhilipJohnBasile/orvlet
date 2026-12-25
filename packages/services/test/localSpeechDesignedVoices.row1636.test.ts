// Run with: pnpm exec tsx --test packages/services/test/localSpeechDesignedVoices.row1636.test.ts
// Row 1636 (specs/local-speech-routes.md, "Designed voices" and "Desktop"): the desktop's local speech
// service runs the real `orvlet speech voice …` and `say --designed-voice` commands (from source, as the
// built CLI does) with a stub "python" that speaks the helper protocol, so no model loads: a design
// gives preview samples under the data root, a sample's WAV is read back to play it, one is kept as a
// named voice, listed, renamed, spoken with the Base folder, and deleted; refusals start nothing and a
// cancelled design keeps nothing.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { voiceDesignRequestSchema } from "@orvlet/shared";
import { createLocalSpeechService } from "../src/local-speech/localSpeechService.js";

const entry = resolve(import.meta.dirname, "../../../tests/support/orvlet-speech-entry.ts");

// Stub helper: records its arguments; design writes one 3 s tone per seed into --out-dir, the clone
// task writes one second to --out; STUB_SLEEP hangs (to be cancelled).
const STUB = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ pid: process.pid, args: a }) + "\\n");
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
if (process.env.STUB_SLEEP) { setTimeout(() => {}, 600000); return; }
if (get("--task") === "design") {
  get("--seeds").split(",").map(Number).forEach((seed, i) => {
    const out = get("--out-dir") + "/sample-" + (i + 1) + ".wav";
    wav(out, 3, 150 + seed * 10);
    emit({ event: "sample", index: i + 1, seed, file: out, sampleRate: 24000, seconds: 3 });
  });
  emit({ event: "done", sampleRate: 24000 });
  process.exit(0);
}
wav(get("--out"), 1, 200);
emit({ event: "done", sampleRate: 24000, seconds: 1 });
`;

async function qwenFolder(root: string, name: string, kind: string): Promise<string> {
  const folder = join(root, name);
  await mkdir(join(folder, "speech_tokenizer"), { recursive: true });
  await writeFile(join(folder, "model.safetensors"), "x");
  await writeFile(join(folder, "speech_tokenizer/model.safetensors"), "x");
  await writeFile(join(folder, "config.json"), JSON.stringify({ model_type: "qwen3_tts", tts_model_type: kind }));
  return folder;
}

async function setup(extraEnv: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "designed-voices-"));
  const dataRoot = join(root, "data");
  await mkdir(dataRoot);
  await writeFile(join(root, "stub.cjs"), STUB);
  const python = join(root, "python");
  await writeFile(python, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "stub.cjs")}" "$@"\n`);
  await chmod(python, 0o755);
  const log = join(root, "stub.log");
  await writeFile(log, "");
  const design = await qwenFolder(root, "design", "voice_design");
  const base = await qwenFolder(root, "base", "base");
  let spawns = 0;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, STUB_LOG: log, ...extraEnv };
  const service = createLocalSpeechService({
    program: () => {
      spawns += 1;
      return { file: process.execPath, args: ["--import", import.meta.resolve("tsx"), entry], env: {} };
    },
    dataRoot: () => dataRoot,
    baseEnv: () => env,
  });
  const calls = async () =>
    (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid?: number; args?: string[] });
  return { root, dataRoot, python, design, base, service, calls, spawns: () => spawns };
}

test("design, play, keep, list, rename, speak and delete a designed voice through orvlet speech", { timeout: 180_000 }, async () => {
  const s = await setup();
  try {
    const config = { python: s.python, voiceDesignModelPath: s.design, cloneModelPath: s.base };
    const signal = new AbortController().signal;
    const designed = await s.service.designVoice(config, { description: "A warm, low, slow voice", samples: 2 }, signal);
    assert.equal(designed.ok, true, JSON.stringify(designed));
    if (!designed.ok) return;
    assert.match(designed.preview.id, /^pv-/u);
    assert.equal(designed.preview.description, "A warm, low, slow voice");
    assert.deepEqual(designed.preview.samples.map((sample) => [sample.index, sample.seconds]), [[1, 3], [2, 3]]);
    const designCall = (await s.calls()).find((call) => call.args?.includes("design"))!.args!;
    assert.equal(designCall[designCall.indexOf("--model-dir") + 1], s.design, "the VoiceDesign folder from settings");
    assert.equal(designCall[designCall.indexOf("--description") + 1], "A warm, low, slow voice");
    assert.equal(designCall[0], "-I", "the helper runs isolated");

    const previews = await s.service.listVoicePreviews();
    assert.deepEqual(previews.ok ? previews.previews.map((preview) => preview.id) : previews, [designed.preview.id]);
    const sample = await s.service.previewSampleAudio({ previewId: designed.preview.id, sample: 2 });
    assert.equal(sample.ok && Buffer.from(sample.audio.subarray(0, 4)).toString(), "RIFF", "sample 2 is read back to play");
    const missing = await s.service.previewSampleAudio({ previewId: designed.preview.id, sample: 3 });
    assert.equal(missing.ok, false);
    const traversal = await s.service.previewSampleAudio({ previewId: "../../etc", sample: 1 });
    assert.equal(traversal.ok, false, "an id is never a path");

    const kept = await s.service.saveDesignedVoice({ previewId: designed.preview.id, sample: 2, name: "Warm narrator" });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    if (!kept.ok) return;
    assert.match(kept.voice.id, /^dv-/u);
    assert.equal(kept.voice.name, "Warm narrator");
    assert.equal(kept.voice.seconds, 3);
    assert.deepEqual(await readdir(join(s.dataRoot, "designed-voices", "previews")), [], "the preview is removed once the voice is kept");
    assert.deepEqual((await s.service.listVoicePreviews()).ok && (await s.service.listVoicePreviews()), { ok: true, previews: [] });

    const renamed = await s.service.renameDesignedVoice({ voiceId: kept.voice.id, name: "Night reader" });
    assert.equal(renamed.ok && renamed.voice.name, "Night reader");
    const listed = await s.service.listDesignedVoices();
    assert.deepEqual(listed.ok && listed.voices.map((voice) => [voice.id, voice.name, voice.description]), [[kept.voice.id, "Night reader", "A warm, low, slow voice"]]);

    const spoken = await s.service.synthesize(config, { route: "designedVoice", text: "Your build passed.", voiceId: kept.voice.id }, signal);
    assert.equal(spoken.ok, true, JSON.stringify(spoken));
    assert.equal(spoken.ok && Buffer.from(spoken.audio.subarray(0, 4)).toString(), "RIFF");
    const sayCall = (await s.calls()).filter((call) => call.args?.includes("Your build passed.")).at(-1)!.args!;
    assert.equal(sayCall[sayCall.indexOf("--model-dir") + 1], s.base, "a designed voice is spoken by the Base folder");
    assert.equal(sayCall[sayCall.indexOf("--ref-audio") + 1], join(s.dataRoot, "designed-voices", kept.voice.id, "voice.wav"), "with the kept clip as the reference");

    assert.deepEqual(await s.service.deleteDesignedVoice(kept.voice.id), { ok: true });
    assert.deepEqual(await s.service.listDesignedVoices(), { ok: true, voices: [] });
    const afterDelete = await s.service.synthesize(config, { route: "designedVoice", text: "Hello.", voiceId: kept.voice.id }, signal);
    assert.equal(afterDelete.ok, false, "a deleted voice no longer speaks");
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("refusals and cancellation: no Python or VoiceDesign folder starts nothing; a cancelled design keeps nothing", { timeout: 120_000 }, async () => {
  const s = await setup({ STUB_SLEEP: "1" });
  try {
    const signal = new AbortController().signal;
    const noPython = await s.service.designVoice({ voiceDesignModelPath: s.design }, { description: "warm", samples: 1 }, signal);
    assert.equal(noPython.ok ? "" : noPython.code, "python-missing");
    const noFolder = await s.service.designVoice({ python: s.python }, { description: "warm", samples: 1 }, signal);
    assert.equal(noFolder.ok ? "" : noFolder.code, "model-missing");
    assert.equal(s.spawns(), 0, "nothing was started");
    assert.equal(voiceDesignRequestSchema.safeParse({ description: "x".repeat(501), samples: 1 }).success, false);
    assert.equal(voiceDesignRequestSchema.safeParse({ description: "warm", samples: 5 }).success, false);
    assert.equal(voiceDesignRequestSchema.safeParse({ description: "   ", samples: 1 }).success, false);

    const controller = new AbortController();
    const pending = s.service.designVoice({ python: s.python, voiceDesignModelPath: s.design }, { description: "warm", samples: 2 }, controller.signal);
    for (let i = 0; i < 200 && !(await s.calls()).some((call) => call.args?.includes("design")); i += 1) await new Promise((done) => setTimeout(done, 50));
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(!cancelled.ok && cancelled.cancelled, true);
    const helperPid = (await s.calls()).find((call) => call.args?.includes("design"))!.pid!;
    let alive = true;
    for (let i = 0; i < 100 && alive; i += 1) {
      try {
        process.kill(helperPid, 0);
        await new Promise((done) => setTimeout(done, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the helper process ended with the design");
    const previews = await readdir(join(s.dataRoot, "designed-voices", "previews")).catch(() => []);
    assert.deepEqual(previews.filter((name) => name.startsWith("pv-")), [], "a cancelled design keeps no preview");
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});
