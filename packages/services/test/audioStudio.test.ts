// Run with: pnpm exec tsx --test packages/services/test/audioStudio.test.ts
// Audio studio on the Host (specs/audio-studio.md): songs with MusicXML and route provenance (row
// 1566), CLI-backed audio projects with stem and text-guided separation (row 1568), dubs with
// diarization, background stem and intelligibility check (row 1569). Model processes are stubs that
// speak each helper's protocol; the engine is a stub port. Real-model runs are in the row receipts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AudioProjectDetail, AudioStudioRequest, AudioStudioResponse, DubDetail, SongDetail } from "@orvlet/shared/audio-studio";
import { encodePcm16Wav } from "@orvlet/shared/dubbing-project";
import { describeAudioRoutes, huggingFaceHubCache } from "../src/audio-studio/audioRoutes.js";
import { createAudioStudio, type DubEngine } from "../src/audio-studio/audioStudio.js";

const REPO = new URL("../../../", import.meta.url).pathname;
const CLI_BUNDLE = join(REPO, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function tone(seconds: number, rate = 44_100, frequency = 220, channels = 2): Uint8Array {
  const frames = Math.round(seconds * rate);
  const data = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i += 1) for (const channel of data) channel[i] = 0.3 * Math.sin((2 * Math.PI * frequency * i) / rate);
  return encodePcm16Wav({ sampleRate: rate, channels: data });
}

// A stub "python": a shell script that runs this node program. It answers the separation helper
// (raw float32 in/out) and the MusicGen helper (writes a WAV), so the Host's real code paths run.
const STUB = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (a.includes("--prompt")) {
  emit({ event: "start", weightsSha256: "b".repeat(64) });
  const rate = 32000, seconds = Number(get("--seconds")), n = Math.round(rate * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(8000 * Math.sin(i / 7)), 44 + i * 2);
  fs.writeFileSync(get("--output"), buf);
  fs.writeFileSync(get("--output") + ".prompt.txt", get("--prompt"));
  emit({ event: "done", seconds: 0.1, frames: n, sampleRate: rate });
  process.exit(0);
}
const channels = Number(get("--channels"));
const raw = fs.readFileSync(get("--input"));
const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
emit({ event: "start", weightsSha256: "c".repeat(64), samples: f.length / channels });
emit({ event: "plan", chunkSamples: f.length / channels, stepSamples: f.length / channels, chunks: 1, samples: f.length / channels, task: get("--task"), query: get("--query"), stem: get("--stem") });
const out = new Float32Array(f.length);
for (let i = 0; i < f.length; i += 1) out[i] = f[i] * 0.25;
const finish = () => {
  emit({ event: "chunk", index: 0, start: 0, end: f.length / channels });
  fs.writeFileSync(get("--output"), Buffer.from(out.buffer));
  emit({ event: "done", seconds: 0 });
};
if (fs.existsSync(__dirname + "/hang")) setTimeout(finish, 60000); else finish();
`;

async function fixture(t: test.TestContext, engine?: DubEngine) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-audio-studio-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project, { recursive: true });
  const python = join(base, "stub-python");
  await writeFile(join(base, "stub.cjs"), STUB);
  await writeFile(python, `#!/bin/sh\nif [ "$1" = "-I" ]; then shift; fi\nshift\nexec "${process.execPath}" "${join(base, "stub.cjs")}" "$@"\n`);
  await chmod(python, 0o755);
  const models: Record<string, string> = {};
  for (const [key, files] of Object.entries({
    musicgen: ["config.json", "model.safetensors"],
    melRoformer: ["config.json", "model.safetensors"],
    htdemucs: ["955717e8-8726e21a.th", "htdemucs.yaml"],
    samAudio: ["config.json", "model-00001-of-00001.safetensors"],
    whisper: ["config.json", "model.safetensors"],
  })) {
    const dir = join(base, "models", key);
    await mkdir(dir, { recursive: true });
    for (const file of files) await writeFile(join(dir, file), "stub");
    models[key] = dir;
  }
  await mkdir(join(models.musicgen!, ".cache", "huggingface", "download"), { recursive: true });
  await writeFile(join(models.musicgen!, ".cache", "huggingface", "download", "model.safetensors.metadata"), `${"4c8334b02c6ec4e8664a91979669a501ec497792"}\n${"0".repeat(64)}\n1\n`);
  const routesFile = join(base, "data", "audio-routes", "v1", "routes.json");
  const studio = createAudioStudio(async ({ taskId }) => taskId !== "stranger", {
    routesFile: () => routesFile,
    cli: () => (existsSync(CLI_BUNDLE) ? { file: process.execPath, args: [CLI_BUNDLE], env: {} } : null),
    ...(engine ? { engine } : {}),
  });
  const scope = { taskId: "task-1", workspacePath: project };
  const call = <T extends AudioStudioResponse>(request: AudioStudioRequest) => studio.handle({ ...scope, request }) as Promise<T>;
  await call({ kind: "saveRoutes", config: { version: 1, python, models } });
  return { base, project, call, studio, scope, python, models, routesFile };
}

test("a task outside the project and an invalid request are refused before anything is written", async (t) => {
  const { studio, project } = await fixture(t);
  await assert.rejects(studio.handle({ taskId: "stranger", workspacePath: project, request: { kind: "listSongs" } }), /does not belong/);
  await assert.rejects(studio.handle({ taskId: "task-1", workspacePath: project, request: { kind: "createSong", title: "" } }), /not valid/);
  await assert.rejects(studio.handle({ taskId: "task-1", workspacePath: project, request: { kind: "readSong", songId: "../escape" } }), /not valid/);
  assert.equal(existsSync(join(project, "audio-studio", "songs")), false);
});

test("songs: edits, notation export with MusicXML, reopen with hash checks, MusicGen route provenance and refusals", async (t) => {
  const { call, project } = await fixture(t);
  const routes = await call<{ kind: "routes"; routes: Array<{ id: string; available: boolean }> }>({ kind: "routes" });
  assert.ok(routes.routes.find((route) => route.id === "local-musicgen")?.available);
  let song = await call<SongDetail>({ kind: "createSong", title: "Harbour Light" });
  const edit = async (e: Extract<AudioStudioRequest, { kind: "editSong" }>["edit"]) => (song = await call<SongDetail>({ kind: "editSong", songId: song.song.id, expectedRev: song.song.rev, edit: e }));
  await edit({ type: "setTempo", bpm: 120 });
  await edit({ type: "setKey", tonic: "G", mode: "major" });
  await edit({ type: "addSection", name: "Chorus", bars: 2 });
  await edit({ type: "setLyric", sectionId: "verse", startBeat: 0, text: "Lanterns along the quay" });
  await edit({ type: "addNote", trackId: "melody", startBeat: 0, durationBeats: 1.5, pitch: 66, velocity: 90 });
  await edit({ type: "addNote", trackId: "melody", startBeat: 3, durationBeats: 2, pitch: 67, velocity: 90 });
  await edit({ type: "addNote", trackId: "bass", startBeat: 0, durationBeats: 4, pitch: 43, velocity: 80 });
  await edit({ type: "addReference", title: "Sea shanty feel", kind: "style", license: "CC0-1.0", source: "own notes" });
  assert.equal(song.song.rev, 9);
  assert.equal(song.durationSeconds, 12);
  await assert.rejects(call({ kind: "editSong", songId: song.song.id, expectedRev: 2, edit: { type: "setTempo", bpm: 90 } }), /changed/);
  await assert.rejects(call({ kind: "editSong", songId: song.song.id, expectedRev: song.song.rev, edit: { type: "addReference", title: "x", kind: "lyrics", license: "", source: "y" } }), /not valid/);

  song = await call<SongDetail>({ kind: "exportSong", songId: song.song.id, routeId: "notation-synth" });
  assert.equal(song.lastExport?.ok, true);
  const first = song.exports[0]!;
  assert.equal(first.verified, true);
  assert.ok(first.files.includes("song.musicxml") && first.files.includes("song.mid") && first.files.includes("stems/melody.wav"));
  assert.equal(first.provenance?.source, "notation-render");
  assert.equal(first.provenance?.notation?.parts, 3);
  assert.equal(first.provenance?.notation?.measures, 6);
  assert.ok(!first.provenance?.unsupportedOutputs.some((entry) => entry.output === "musicxml"));
  const xml = await readFile(join(project, "audio-studio", "songs", song.song.id, "exports", first.id, "song.musicxml"), "utf8");
  assert.match(xml, /<score-partwise version="4.0">/);
  assert.match(xml, /<fifths>1<\/fifths>/);
  assert.match(xml, /<step>F<\/step><alter>1<\/alter>/, "F sharp spelled in G major");
  assert.match(xml, /<words>Lanterns along the quay<\/words>/);

  song = await call<SongDetail>({ kind: "exportSong", songId: song.song.id, routeId: "local-musicgen", prompt: "warm accordion", seed: 7 });
  assert.equal(song.lastExport?.ok, true, JSON.stringify(song.lastExport));
  const generated = song.exports.find((entry) => entry.routeId === "local-musicgen")!;
  assert.equal(generated.verified, true);
  assert.equal(generated.provenance?.source, "model-generation");
  assert.deepEqual(generated.provenance?.route, { kind: "local-model", modelId: "facebook/musicgen-small", revision: "4c8334b02c6ec4e8664a91979669a501ec497792" });
  assert.equal(generated.provenance?.generation?.seed, 7);
  assert.equal(generated.provenance?.generation?.weightsSha256, "b".repeat(64));
  assert.match(generated.provenance?.generation?.prompt ?? "", /Harbour Light: instrumental, 120 BPM, G major, 4\/4 time.*Sea shanty feel.*warm accordion/);
  assert.equal(generated.provenance?.performedVocals, false);
  assert.ok(generated.provenance?.unsupportedOutputs.some((entry) => entry.output === "stems"));
  assert.ok(generated.provenance?.unsupportedOutputs.some((entry) => entry.output === "sung-vocals"));
  assert.equal(generated.audio?.sampleRate, 32_000);
  assert.equal(generated.audio?.seconds, 12);
  // The song list counts the two export bundles, not their metadata files.
  const listed = await call<{ kind: "songs"; songs: Array<{ id: string; exports: number }> }>({ kind: "listSongs" });
  assert.equal(listed.songs.find((entry) => entry.id === song.song.id)?.exports, 2);

  // Tampering with a generated file is detected on reopen.
  const wav = join(project, "audio-studio", "songs", song.song.id, "exports", generated.id, "song.wav");
  const bytes = await readFile(wav);
  bytes[100] = (bytes[100]! + 1) % 256;
  await writeFile(wav, bytes);
  song = await call<SongDetail>({ kind: "readSong", songId: song.song.id });
  const tampered = song.exports.find((entry) => entry.id === generated.id)!;
  assert.equal(tampered.verified, false);
  assert.match(tampered.problems.join(" "), /song.wav no longer matches/);

  // Longer than the route allows: refused before the model runs, nothing written.
  await edit({ type: "addSection", name: "Bridge", bars: 12 });
  const before = (await readdir(join(project, "audio-studio", "songs", song.song.id, "exports"))).length;
  song = await call<SongDetail>({ kind: "exportSong", songId: song.song.id, routeId: "local-musicgen" });
  assert.deepEqual(song.lastExport && !song.lastExport.ok && song.lastExport.code, "duration-exceeds-route-limit");
  assert.equal((await readdir(join(project, "audio-studio", "songs", song.song.id, "exports"))).length, before);
});

test("audio projects: import, reversible edits, render, HTDemucs stem and text-guided separation through the CLI", { skip: !existsSync(CLI_BUNDLE) && "the CLI bundle is not built" }, async (t) => {
  const { call, base } = await fixture(t);
  const source = join(base, "mix.wav");
  await writeFile(source, tone(3));
  let audio = await call<AudioProjectDetail>({ kind: "createAudio", name: "Session" });
  audio = await call<AudioProjectDetail>({ kind: "importAudio", projectId: audio.project.id, filePath: source, licenseName: "Own recording" });
  const s1 = audio.sources[0]!;
  assert.equal(s1.sha256, sha(await readFile(source)));
  audio = await call<AudioProjectDetail>({ kind: "editAudio", projectId: audio.project.id, sourceId: s1.id, operation: { type: "cut", start: 0.5, end: 1 } });
  audio = await call<AudioProjectDetail>({ kind: "editAudio", projectId: audio.project.id, sourceId: s1.id, operation: { type: "fade-out", start: 2, duration: 0.5 } });
  assert.deepEqual(audio.sources[0]!.edits.map((entry) => `${entry.type}:${entry.state}`), ["cut:active", "fade-out:active"]);
  // A negative gain reaches the CLI as a value, not as an option (found in the Electron run of row 1568).
  audio = await call<AudioProjectDetail>({ kind: "editAudio", projectId: audio.project.id, sourceId: s1.id, operation: { type: "gain", start: 0, end: 0.5, db: -6 } });
  assert.equal(audio.sources[0]!.edits[2]!.summary, "gain -6 dB 0.00 s-0.50 s");
  audio = await call<AudioProjectDetail>({ kind: "undoAudio", projectId: audio.project.id, sourceId: s1.id });
  assert.equal(audio.sources[0]!.edits[2]!.state, "undone");
  audio = await call<AudioProjectDetail>({ kind: "undoAudio", projectId: audio.project.id, sourceId: s1.id });
  assert.equal(audio.sources[0]!.edits[1]!.state, "undone");
  audio = await call<AudioProjectDetail>({ kind: "redoAudio", projectId: audio.project.id, sourceId: s1.id });
  assert.equal(audio.sources[0]!.edits[1]!.state, "active");
  await assert.rejects(call({ kind: "editAudio", projectId: audio.project.id, sourceId: s1.id, operation: { type: "cut", start: 2, end: 9 } }), /past the end/);
  audio = await call<AudioProjectDetail>({ kind: "renderAudio", projectId: audio.project.id, sourceId: s1.id });
  assert.equal(audio.renders.length, 1);
  assert.match(audio.lastResult?.message ?? "", /2\.500 s/);
  assert.equal(sha(await readFile(source)), s1.sha256, "the original is unchanged");

  audio = await call<AudioProjectDetail>({ kind: "separateAudio", projectId: audio.project.id, sourceId: s1.id, routeId: "torch-htdemucs", stem: "drums" });
  const drums = audio.sources.find((entry) => entry.origin.kind === "separation-target" && entry.origin.stem === "drums")!;
  assert.equal(drums.origin.route, "torch-htdemucs");
  assert.ok(audio.sources.some((entry) => entry.origin.kind === "separation-residual" && entry.origin.parent === s1.id));
  assert.equal(audio.lastResult?.report?.stem, "drums");
  assert.ok(Number((audio.lastResult!.report!.reconstruction as { maxAbsError: number }).maxAbsError) < 1e-4);

  audio = await call<AudioProjectDetail>({ kind: "separateAudio", projectId: audio.project.id, sourceId: s1.id, routeId: "mlx-sam-audio", query: "a dog barking" });
  const text = audio.sources.find((entry) => entry.origin.query === "a dog barking")!;
  assert.equal(text.origin.route, "mlx-sam-audio");
  assert.equal(text.origin.synthetic, true);
  assert.equal(text.sampleRate, 44_100, "converted back to the source's rate");
  await assert.rejects(call({ kind: "separateAudio", projectId: audio.project.id, sourceId: s1.id, routeId: "mlx-sam-audio", stem: "drums" }), /text-guided/);
  await assert.rejects(call({ kind: "separateAudio", projectId: audio.project.id, sourceId: s1.id, routeId: "mlx-mel-roformer", query: "a dog" }), /unsupported-text-query/);
  await assert.rejects(call({ kind: "separateAudio", projectId: audio.project.id, sourceId: s1.id, routeId: "mlx-mel-roformer", stem: "drums" }), /Routes with drums: torch-htdemucs/);
  assert.ok(audio.history.some((entry) => entry.action === "separate"));
});

test("audio projects: Cancel stops a running separation and promotes nothing", { skip: !existsSync(CLI_BUNDLE) && "the CLI bundle is not built" }, async (t) => {
  const { call, base } = await fixture(t);
  await writeFile(join(base, "mix.wav"), tone(2));
  let audio = await call<AudioProjectDetail>({ kind: "createAudio", name: "Cancel" });
  audio = await call<AudioProjectDetail>({ kind: "importAudio", projectId: audio.project.id, filePath: join(base, "mix.wav"), licenseName: "Own" });
  await writeFile(join(base, "hang"), "");
  const running = call({ kind: "separateAudio", projectId: audio.project.id, sourceId: "s1", routeId: "mlx-mel-roformer", stem: "vocals", jobId: "job-cancel" });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const cancelled = await call<{ kind: "cancelled"; cancelled: boolean }>({ kind: "cancel", jobId: "job-cancel" });
  assert.equal(cancelled.cancelled, true);
  await assert.rejects(running, /cancelled/i);
  await rm(join(base, "hang"));
  audio = await call<AudioProjectDetail>({ kind: "readAudio", projectId: audio.project.id });
  assert.equal(audio.sources.length, 1);
});

test("dubs: diarize into speakers and segments, separate the background stem, render with an intelligibility check, reuse the cache", { skip: !existsSync(CLI_BUNDLE) && "the CLI bundle is not built" }, async (t) => {
  const calls = { synthesize: 0, transcribe: 0 };
  const engine: DubEngine = {
    async synthesize(request) {
      calls.synthesize += 1;
      return tone(Math.min(1.2, 0.2 + request.text.length * 0.03), 24_000, 300, 1);
    },
    async listVoices() {
      return [
        { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: 1 },
        { id: "com.apple.voice.compact.en-GB.Daniel", name: "Daniel", language: "en-GB", quality: 1 },
      ];
    },
    async transcribe(request) {
      calls.transcribe += 1;
      assert.ok(request.whisperModelPath?.endsWith("whisper"));
      return { text: request.fileName.startsWith("s001") ? "Good morning everyone." : "Welcome to the harbour" };
    },
    async transcribeWithSpeakers() {
      return {
        diarizationId: "d1",
        fileName: "source.wav",
        durationSeconds: 6,
        overlapSeconds: 0,
        suggestionsAvailable: false,
        speakers: [{ id: "speaker_0", speakingSeconds: 2, suggestion: null }, { id: "speaker_1", speakingSeconds: 2, suggestion: null }],
        turns: [{ start: 0.5, end: 2, speaker: "speaker_0" }, { start: 3, end: 5, speaker: "speaker_1" }],
        transcript: { text: "", language: "en", assignment: "speaker_runs", segments: [
          { start: 0.5, end: 2, speaker: "speaker_0", text: "Good morning everyone." },
          { start: 3, end: 5, speaker: "speaker_1", text: "Welcome to the harbour." },
        ] },
      };
    },
    async speakerDiarizationStatus() {
      return { name: "SpeakerKit", repository: "argmaxinc/speakerkit-coreml", revision: "556fc52a13327837688f02289457cded017802e9", state: "installed", expectedBytes: 12_000_000, license: "CC-BY-4.0" };
    },
    async installSpeakerDiarization() {
      return { name: "SpeakerKit", repository: "argmaxinc/speakerkit-coreml", revision: "x", state: "downloading", expectedBytes: 12_000_000 };
    },
  };
  const { call, base, project } = await fixture(t, engine);
  await writeFile(join(base, "clip.wav"), tone(6, 44_100, 180, 2));
  let dub = await call<DubDetail>({ kind: "createDub", title: "Harbour", sourcePath: join(base, "clip.wav"), rightsStatement: "I recorded this clip myself.", targetLanguage: "en" });
  assert.equal(dub.project.source.durationMs, 6000);
  const status = await call<{ kind: "diarization"; state: string }>({ kind: "diarizationStatus" });
  assert.equal(status.state, "installed");
  dub = await call<DubDetail>({ kind: "diarizeDub", dubId: dub.dub.id });
  assert.equal(dub.project.speakers.length, 2);
  assert.deepEqual(dub.project.segments.map((s) => [s.speakerId, s.startMs, s.endMs, s.sourceText]), [["speaker-1", 500, 2000, "Good morning everyone."], ["speaker-2", 3000, 5000, "Welcome to the harbour."]]);
  assert.notEqual(dub.project.speakers[0]!.voice, dub.project.speakers[1]!.voice);
  assert.equal(dub.diarization?.speakers, 2);

  dub = await call<DubDetail>({ kind: "separateDubBackground", dubId: dub.dub.id });
  assert.equal(dub.project.background.mode, "stem");
  assert.equal(dub.background?.route, "mlx-mel-roformer");
  assert.ok(dub.dub.stemFile && existsSync(dub.dub.stemFile));

  dub = await call<DubDetail>({ kind: "renderDub", dubId: dub.dub.id, checkIntelligibility: true });
  const report = dub.lastRender!;
  assert.equal(report.rendered.length, 2);
  assert.equal(report.intelligibility?.segments.length, 2);
  assert.equal(report.intelligibility?.segments[0]!.passed, true);
  assert.ok(report.intelligibility!.segments[1]!.wordErrorRate <= 0.35);
  assert.ok(report.files.includes("export/dub.wav") && report.files.includes("export/intelligibility.json") && report.files.includes("export/transcript.srt"));
  const synthesized = calls.synthesize;

  // Edit one segment: only it re-renders; the other comes from the stored cache (after a reload).
  const edited = structuredClone(dub.project);
  edited.segments[1]!.text = "Welcome back to the harbour.";
  dub = await call<DubDetail>({ kind: "editDub", dubId: dub.dub.id, expectedRev: dub.dub.rev, project: edited });
  dub = await call<DubDetail>({ kind: "renderDub", dubId: dub.dub.id, checkIntelligibility: false });
  assert.deepEqual(dub.lastRender?.reusedSegmentIds, ["s001"]);
  assert.ok(calls.synthesize > synthesized);
  // A cloned voice without consent cannot be saved.
  const cloned = structuredClone(dub.project);
  cloned.speakers[0]!.voice = { kind: "cloned", referenceFile: "ref.wav" };
  await assert.rejects(call({ kind: "editDub", dubId: dub.dub.id, expectedRev: dub.dub.rev, project: cloned }), /consent/);
  assert.ok(existsSync(join(project, "audio-studio", "dubs", dub.dub.id, "export", "dub.wav")));
});

test("the SAM-Audio route needs its named text encoder in the Hugging Face cache; nothing is downloaded", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-audio-routes-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sam = join(base, "sam");
  await mkdir(sam, { recursive: true });
  await writeFile(join(sam, "config.json"), JSON.stringify({ text_encoder: { name: "t5-base", dim: 768 } }));
  await writeFile(join(sam, "model-00001-of-00001.safetensors"), "stub");
  await writeFile(join(base, "python"), "stub");
  const config = { version: 1 as const, python: join(base, "python"), models: { samAudio: sam } };
  const cache = join(base, "hub");
  const route = async () => (await describeAudioRoutes(config, { engine: false, env: { HF_HUB_CACHE: cache } })).find((entry) => entry.id === "mlx-sam-audio")!;
  assert.equal((await route()).available, false);
  assert.match((await route()).reason ?? "", /text encoder t5-base is not in the Hugging Face cache/);
  await mkdir(join(cache, "models--t5-base", "snapshots", "abc"), { recursive: true });
  await writeFile(join(cache, "models--t5-base", "snapshots", "abc", "config.json"), "{}");
  assert.equal((await route()).available, false, "a snapshot without weights is not usable");
  await symlink(join(cache, "missing-blob"), join(cache, "models--t5-base", "snapshots", "abc", "model.safetensors"));
  assert.equal((await route()).available, false, "a weights link to a missing blob is not usable");
  await writeFile(join(cache, "missing-blob"), "weights");
  assert.equal((await route()).available, true);
  assert.equal(huggingFaceHubCache({ HF_HOME: "/x" }), "/x/hub");
  assert.equal(huggingFaceHubCache({ HOME: "/home/u" }), "/home/u/.cache/huggingface/hub");
});
