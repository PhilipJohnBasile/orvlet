// Run with: pnpm exec tsx --test packages/shared/test/music-arrangement.row1566.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  addNote, addSection, admitRender, exportBundle, exportMidi, moveSection, openBundle, parseMidi,
  parseWav, removeSection, setLyric, setTempo, validateArrangement, durationSeconds,
  type Arrangement, type RouteQualification,
} from "../src/music-arrangement/index.js";

const song = (): Arrangement => ({
  schemaVersion: 1, title: "Harbour Light", bpm: 120, key: { tonic: "C", mode: "major" },
  timeSignature: { beats: 4, unit: 4 },
  sections: [{ id: "verse", name: "Verse", bars: 2 }, { id: "chorus", name: "Chorus", bars: 2 }],
  tracks: [
    { id: "lead", name: "Lead", kind: "melody", program: 80, notes: [
      { startBeat: 0, durationBeats: 1, pitch: 60, velocity: 90 }, { startBeat: 1, durationBeats: 1, pitch: 64, velocity: 90 },
      { startBeat: 8, durationBeats: 2, pitch: 67, velocity: 100 } ] },
    { id: "bass", name: "Bass", kind: "bass", program: 33, notes: [{ startBeat: 0, durationBeats: 4, pitch: 36, velocity: 80 }] },
    { id: "kit", name: "Kit", kind: "drums", program: 0, notes: [{ startBeat: 0, durationBeats: 0.25, pitch: 36, velocity: 100 }, { startBeat: 2, durationBeats: 0.25, pitch: 38, velocity: 90 }] },
  ],
  lyrics: [{ sectionId: "verse", startBeat: 0, text: "Lanterns along the quay" }, { sectionId: "chorus", startBeat: 0, text: "Bring me home" }],
  references: [{ title: "Own melody sketch", kind: "melody", license: "CC0-1.0", source: "owner" }],
});

test("validation reports every problem and rejects unlicensed references", () => {
  const bad = { ...song(), bpm: 5, references: [{ title: "x", kind: "lyrics", license: "", source: "" }] };
  const r = validateArrangement(bad);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.issues.map((i) => i.path).sort(), ["bpm", "references[0].license"]);
  const late = song();
  late.tracks[0]!.notes.push({ startBeat: 15.5, durationBeats: 2, pitch: 60, velocity: 80 });
  assert.equal(validateArrangement(late).ok, false);
  assert.equal(validateArrangement(null).ok, false);
});

test("edits keep notes with their sections and shift timing", () => {
  const a = song();
  const moved = moveSection(a, "chorus", 0);
  assert.deepEqual(moved.sections.map((s) => s.id), ["chorus", "verse"]);
  assert.equal(moved.tracks[0]!.notes.find((n) => n.pitch === 67)!.startBeat, 0);
  assert.equal(moved.tracks[0]!.notes.find((n) => n.pitch === 60)!.startBeat, 8);
  const added = addSection(a, { id: "intro", name: "Intro", bars: 1 }, 0);
  assert.equal(added.tracks[0]!.notes[0]!.startBeat, 4);
  const removed = removeSection(a, "verse");
  assert.deepEqual(removed.tracks[0]!.notes.map((n) => n.startBeat), [0]);
  assert.equal(removed.lyrics.length, 1);
  assert.equal(setTempo(a, 90).bpm, 90);
  assert.equal(setLyric(a, "verse", 4, "Salt on the rail").lyrics.length, 3);
  assert.throws(() => addNote(a, "ghost", { startBeat: 0, durationBeats: 1, pitch: 60, velocity: 80 }));
  assert.throws(() => setTempo(a, 900));
  assert.equal(a.sections[0]!.id, "verse", "edits do not mutate the input");
});

test("MIDI export parses back with tempo, signature, lyrics and notes", () => {
  const m = parseMidi(exportMidi(song()));
  assert.equal(m.ppq, 480);
  assert.equal(m.bpm, 120);
  assert.deepEqual(m.timeSignature, { beats: 4, unit: 4 });
  assert.deepEqual(m.lyrics.map((l) => [l.tick, l.text]), [[0, "Lanterns along the quay"], [3840, "Bring me home"]]);
  assert.equal(m.tracks.length, 4);
  assert.equal(m.tracks[3]!.channel, 9, "drums on channel 10");
  assert.deepEqual(m.tracks[1]!.notes.map((n) => [n.tick, n.durationTicks, n.pitch]), [[0, 480, 60], [480, 480, 64], [3840, 960, 67]]);
});

test("notation render exports playable instrumental audio and is labelled as not vocals", async () => {
  const r = await exportBundle(song());
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.provenance.performedVocals, false);
  assert.equal(r.provenance.source, "notation-render");
  assert.ok(r.provenance.unsupportedOutputs.some((u) => u.output === "sung-vocals"));
  assert.ok(!r.provenance.unsupportedOutputs.some((u) => u.output === "musicxml"));
  assert.ok(r.files.some((f) => f.name === "song.musicxml"));
  const wav = parseWav(r.files.find((f) => f.name === "song.wav")!.bytes);
  assert.equal(wav.sampleRate, 44100);
  assert.ok(Math.abs(wav.frames / 44100 - (durationSeconds(song()) + 0.25)) < 0.01);
  assert.ok(wav.peak > 0.1 && wav.peak <= 0.96 && wav.rms > 0.005);
  assert.deepEqual(r.files.filter((f) => f.name.startsWith("stems/")).map((f) => f.name).sort(), ["stems/bass.wav", "stems/kit.wav", "stems/lead.wav"]);
  const again = await exportBundle(song());
  assert.ok(again.ok && again.provenance.files["song.wav"] === r.provenance.files["song.wav"], "render is deterministic");
});

test("open refuses edited audio and an invalid document", async () => {
  const r = await exportBundle(song());
  assert.ok(r.ok);
  if (!r.ok) return;
  const map = new Map(r.files.map((f) => [f.name, f.bytes]));
  const ok = await openBundle(map);
  assert.ok(ok.ok);
  const edited = new Map(map);
  const wav = new Uint8Array(map.get("song.wav")!);
  wav[100] = wav[100]! ^ 0xff;
  edited.set("song.wav", wav);
  const bad = await openBundle(edited);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.problems.join(), /song\.wav no longer matches/);
});

test("model and external routes need a qualification and never fall back", async () => {
  const a = song();
  const route = { kind: "local-model", modelId: "example/instrumental-gen", revision: "r1" } as const;
  const none = admitRender(a, route);
  assert.ok(!none.ok && none.refusal.code === "route-not-qualified");
  const q: RouteQualification = { route, maxDurationSeconds: 10, input: "instrumental", returnsStems: false, returnsVocals: false };
  const lyricRefusal = admitRender(a, route, [q]);
  assert.ok(!lyricRefusal.ok && lyricRefusal.refusal.code === "lyrics-not-accepted");
  const inst = { ...a, lyrics: [] };
  const long = admitRender(setTempo(inst, 20), route, [q]);
  assert.ok(!long.ok && long.refusal.code === "duration-exceeds-route-limit");
  const ok = admitRender(inst, route, [q]);
  assert.ok(ok.ok && ok.unsupportedOutputs.some((u) => u.output === "stems"));
  const missing = await exportBundle(inst, { route, qualifications: [q] });
  assert.ok(!missing.ok);
});

test("built CLI exports a bundle to disk and reopens it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "row1566-"));
  const doc = join(dir, "song.json");
  await writeFile(doc, JSON.stringify(song()));
  const cli = join(import.meta.dirname, "../src/music-arrangement/cli.ts");
  const run = promisify(execFile);
  const exp = await run(process.execPath, ["--import", "tsx", cli, "export", doc, join(dir, "out")], { cwd: join(import.meta.dirname, "../../..") });
  assert.equal(JSON.parse(exp.stdout).ok, true);
  const opened = JSON.parse((await run(process.execPath, ["--import", "tsx", cli, "open", join(dir, "out")], { cwd: join(import.meta.dirname, "../../..") })).stdout);
  assert.equal(opened.ok, true);
  assert.equal(opened.title, "Harbour Light");
  assert.equal(opened.provenance.performedVocals, false);
  assert.equal(opened.midi.lyrics, 2);
  assert.ok((await readFile(join(dir, "out", "song.mid"))).length > 100);
});

test("MusicXML: measures fill exactly, ties cross barlines, keys and drums are notated", async () => {
  const { exportMusicXml, splitDuration } = await import("../src/music-arrangement/index.js");
  const a = song();
  a.key = { tonic: "D", mode: "major" };
  a.tracks[0]!.notes.push({ startBeat: 3, durationBeats: 2, pitch: 66, velocity: 90 }, { startBeat: 0.1, durationBeats: 0.5, pitch: 62, velocity: 90 });
  const { xml, report } = exportMusicXml(a);
  assert.match(xml, /<score-partwise version="4.0">/);
  assert.match(xml, /<fifths>2<\/fifths>/);
  assert.match(xml, /<step>F<\/step><alter>1<\/alter>/);
  assert.match(xml, /<sign>percussion<\/sign>/);
  assert.match(xml, /<tie type="start"\/>/);
  assert.match(xml, /<rehearsal>Chorus<\/rehearsal>/);
  assert.match(xml, /<words>Bring me home<\/words>/);
  assert.equal(report.parts, 3);
  assert.equal(report.measures, 4);
  assert.ok(report.quantizedNotes >= 1);
  assert.ok(report.voices.lead! >= 2, "overlapping notes go to a second voice");
  // Every voice of every measure sums to the measure length (32 divisions in 4/4).
  for (const measure of xml.split("<measure ").slice(1)) {
    for (const voice of measure.split("<backup>")) {
      const notes = [...voice.matchAll(/<note>(<chord\/>)?.*?<duration>(\d+)<\/duration>/gu)].filter((m) => !m[1]).map((m) => Number(m[2]));
      assert.equal(notes.reduce((x, y) => x + y, 0), 32, measure.slice(0, 40));
    }
  }
  assert.deepEqual(splitDuration(7).map((v) => v.divisions), [6, 1]);
});
