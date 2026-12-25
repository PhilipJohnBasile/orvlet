// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1566 scenario (Songs) for tests/fixtures/editor-design-rows-real-app.mjs (specs/audio-studio.md);
// rows 1568 and 1569 are in editor-design-audio-edits-real-app.mjs and editor-design-audio-dubs-real-app.mjs.
//   ORVLET_AUDIO_PYTHON   Python with torch, transformers, demucs and mlx-audio (required for the model routes)
//   ORVLET_AUDIO_MODELS   folder holding the model folders (default ~/.orvlet/models)
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import { AUDIO_MODEL_FOLDERS, openAudioStudio, pcm16RmsDb, requirePython, routeStates, run, sha, wavInfo } from "./editor-design-audio-studio-helpers.mjs";
export { row1568 } from "./editor-design-audio-edits-real-app.mjs";
export { row1569 } from "./editor-design-audio-dubs-real-app.mjs";

export async function row1566(ctx) {
  const { model, submit, reply, check, report, workspace, relaunch } = ctx;
  const page = () => ctx.pageRef();
  const python = requirePython();
  model.script.push({ text: ["Song task ready."] });
  await submit("Start the song task.");
  await reply("Song task ready.");
  await openAudioStudio(ctx, { routes: { python, models: { musicgen: AUDIO_MODEL_FOLDERS.musicgen }, expectAvailable: { "notation-synth": 1, "local-musicgen": 1 } } });
  const states = await routeStates(page());
  report.routes = states;
  assert.equal(states["mlx-sam-audio"], "no", "an unconfigured route stays unavailable");
  check("Audio row: Local routes form saved the user's Python and MusicGen folder; notation synth and local MusicGen are available, unconfigured routes say unavailable");

  await page().getByTestId("song-new-title").fill("Harbour Light");
  await page().getByTestId("song-create").click();
  await page().getByTestId("song-title").waitFor();
  const songsRoot = join(workspace, "audio-studio", "songs");
  const [songId] = await readdir(songsRoot);
  const songFile = join(songsRoot, songId, "song.json");
  const song = async () => JSON.parse(await readFile(songFile, "utf8"));
  // The file and the row's own revision text: the next control is used only once the row re-rendered.
  const atRev = async (rev) =>
    waitFor(async () => (await song()).rev === rev && new RegExp(`revision ${rev}$`).test((await page().getByTestId("song-duration").innerText()).trim()), `song revision ${rev}`, 20_000);
  let rev = (await song()).rev;
  const next = async () => atRev(++rev);
  const commit = async (testId, value) => {
    const field = page().getByTestId(testId);
    await field.fill(value);
    await field.press("Enter");
    await next();
  };
  await commit("song-title", "Harbour Light at Dusk");
  await waitFor(async () => (await page().getByTestId("song-select").locator("option:checked").innerText()) === "Harbour Light at Dusk (0 exports)", "the song list shows the new title", 20_000);
  await commit("song-bpm", "96");
  await page().getByTestId("song-key").selectOption("D");
  await next();
  await page().getByTestId("song-mode").selectOption("minor");
  await next();
  await commit("song-beats", "3");
  await page().getByTestId("song-section-name").fill("Chorus");
  await page().getByTestId("song-section-bars").fill("4");
  await page().getByTestId("song-section-add").click();
  await next();
  const chorusId = (await song()).arrangement.sections[1].id;
  await page().getByTestId("song-lyric-section").selectOption(chorusId);
  await page().getByTestId("song-lyric-beat").fill("0");
  await page().getByTestId("song-lyric-text").fill("Lights along the harbour wall");
  await page().getByTestId("song-lyric-set").click();
  await next();
  await page().getByTestId("song-track-name").fill("Pad");
  await page().getByTestId("song-track-kind").selectOption("chords");
  await page().getByTestId("song-track-program").fill("48");
  await page().getByTestId("song-track-add").click();
  await next();
  const addNote = async (trackId, start, duration, pitch) => {
    await page().getByTestId("song-note-track").selectOption(trackId);
    await page().getByTestId("song-note-start").fill(String(start));
    await page().getByTestId("song-note-duration").fill(String(duration));
    await page().getByTestId("song-note-pitch").fill(String(pitch));
    await page().getByTestId("song-note-velocity").fill("90");
    await page().getByTestId("song-note-add").click();
    await next();
  };
  // A D minor melody over 24 beats (8 bars of 3/4), a bass line, a pad chord and a kick.
  const melody = [62, 65, 69, 67, 65, 64, 62, 60];
  for (const [index, pitch] of melody.entries()) await addNote("melody", index * 3, 2, pitch);
  for (const [index, pitch] of [38, 41, 43, 45].entries()) await addNote("bass", index * 6, 6, pitch);
  await addNote("pad", 0, 12, 50);
  await addNote("drums", 0, 1, 36);
  await addNote("drums", 3, 1, 36);
  // Remove the last melody note again through its note button (an edit, not a rewrite).
  const melodyNotes = page().locator('[data-testid="song-track"][data-track-id="melody"] [data-testid="song-note"]');
  assert.equal(await melodyNotes.count(), 8);
  await melodyNotes.nth(7).click();
  await next();
  assert.equal(await melodyNotes.count(), 7);
  await page().getByTestId("song-reference-title").fill("Harbour field recording");
  await page().getByTestId("song-reference-kind").selectOption("audio");
  await page().getByTestId("song-reference-license").fill("CC0-1.0");
  await page().getByTestId("song-reference-source").fill("own recording, 2026-10-18");
  await page().getByTestId("song-reference-add").click();
  await next();
  const edited = (await song()).arrangement;
  assert.equal(edited.title, "Harbour Light at Dusk");
  assert.equal(edited.bpm, 96);
  assert.deepEqual(edited.key, { tonic: "D", mode: "minor" });
  assert.deepEqual(edited.timeSignature, { beats: 3, unit: 4 });
  assert.deepEqual(edited.sections.map((s) => [s.name, s.bars]), [["Verse", 4], ["Chorus", 4]]);
  assert.deepEqual(edited.lyrics.map((l) => l.text), ["Lights along the harbour wall"]);
  assert.equal(edited.tracks.find((t) => t.id === "melody").notes.length, 7);
  assert.equal(edited.tracks.find((t) => t.id === "pad").kind, "chords");
  assert.equal(edited.references[0].license, "CC0-1.0");
  assert.match(await page().getByTestId("song-duration").innerText(), /^15\.0 s, revision \d+/);
  report.song = { id: songId, rev, durationText: await page().getByTestId("song-duration").innerText() };
  check(`Song edited only through the Songs controls (${rev - 1} revisions): title, 96 BPM, D minor, 3/4, Verse + Chorus, a chorus lyric, a new chords track, 16 notes added and one removed, a CC0 reference; song.json holds each change with its revision; 15.0 s`);

  // Export 1: the built-in notation synthesizer.
  const exportsDir = join(songsRoot, songId, "exports");
  const entries = () => page().getByTestId("song-export-entry");
  await page().getByTestId("song-route").selectOption("notation-synth");
  await page().getByTestId("song-export").click();
  await waitFor(async () => (await entries().count()) === 1, "notation export listed", 60_000);
  assert.match(await page().getByTestId("song-last-export").innerText(), /^Exported x/);
  const synth = entries().first();
  assert.equal(await synth.getAttribute("data-verified"), "yes");
  const synthId = await synth.getAttribute("data-export-id");
  const synthFiles = (await synth.getByTestId("song-export-files").innerText()).split(", ");
  for (const name of ["provenance.json", "song.mid", "song.musicxml", "song.orvlet-song.json", "song.wav", "stems/bass.wav", "stems/drums.wav", "stems/melody.wav", "stems/pad.wav"]) assert.ok(synthFiles.includes(name), `${name} exported`);
  const synthDir = join(exportsDir, synthId);
  const synthWav = wavInfo(await readFile(join(synthDir, "song.wav")));
  assert.ok(Math.abs(synthWav.seconds - 15) < 0.6, `synth length ${synthWav.seconds}`);
  const midi = await readFile(join(synthDir, "song.mid"));
  assert.equal(midi.toString("ascii", 0, 4), "MThd");
  const xml = await readFile(join(synthDir, "song.musicxml"), "utf8");
  assert.match(xml, /<score-partwise version="4\.0">/);
  assert.match(xml, /<fifths>-1<\/fifths>/);
  assert.match(xml, /<beats>3<\/beats>/);
  assert.match(xml, /Lights along the harbour wall/);
  const synthProvenance = JSON.parse(await readFile(join(synthDir, "provenance.json"), "utf8"));
  assert.equal(synthProvenance.route.kind, "notation-synth");
  assert.equal(synthProvenance.performedVocals, false);
  const notationText = await synth.getByTestId("song-export-notation").innerText();
  assert.match(notationText, /MusicXML: 4 parts, 8 measures/);
  const afinfo = (await run("afinfo", [join(synthDir, "song.wav")])).stdout;
  assert.match(afinfo, /File type ID:\s+WAVE/);
  report.synthExport = { id: synthId, wav: synthWav, notation: notationText, afinfo: afinfo.split("\n").filter((line) => /File type|Data format|estimated duration/.test(line)) };
  check("Export with the notation synthesizer wrote a verified bundle: arrangement JSON, MIDI (MThd), MusicXML 4.0 (D minor = 1 flat, 3/4, the lyric), a 15 s WAV, four stems and provenance (notation-synth, no sung vocals); the row lists it verified with 4 parts, 8 measures");

  // A route limit is enforced before the model runs: a 16-bar bridge makes the song 45 s, over MusicGen's 30 s.
  await page().getByTestId("song-section-name").fill("Bridge");
  await page().getByTestId("song-section-bars").fill("16");
  await page().getByTestId("song-section-add").click();
  await next();
  await page().getByTestId("song-route").selectOption("local-musicgen");
  await page().getByTestId("song-prompt").fill("calm acoustic folk with guitar");
  await page().getByTestId("song-seed").fill("1566");
  await page().getByTestId("song-export").click();
  await page().getByTestId("song-last-export").getByText(/Refused \(duration-exceeds-route-limit\)/).waitFor({ timeout: 60_000 });
  assert.equal(await entries().count(), 1, "a refused export writes nothing");
  const bridgeId = (await song()).arrangement.sections[2].id;
  await page().locator(`[data-testid="song-section"][data-section-id="${bridgeId}"] [data-testid="song-section-remove"]`).click();
  await next();
  check("MusicGen export of the 45 s song (with a 16-bar bridge) over the 30 s route limit was refused before the model ran (duration-exceeds-route-limit) and wrote nothing; the bridge was removed again");

  // Export 2: the local MusicGen route (real model, CC-BY-NC weights).
  const started = Date.now();
  await page().getByTestId("song-export").click();
  await page().getByTestId("audio-studio-cancel").waitFor({ timeout: 10_000 });
  await waitFor(async () => (await entries().count()) === 2, "MusicGen export listed", 900_000);
  const generatedSeconds = (Date.now() - started) / 1000;
  const generated = () => page().locator(`[data-testid="song-export-entry"][data-route="local-musicgen"]`);
  assert.equal(await generated().getAttribute("data-verified"), "yes");
  const generatedId = await generated().getAttribute("data-export-id");
  const generatedText = await generated().innerText();
  assert.match(generatedText, /facebook\/musicgen-small/);
  assert.match(generatedText, /no sung vocals/);
  assert.match(await generated().getByTestId("song-export-generation").innerText(), /calm acoustic folk with guitar.*seed 1566.*CC-BY-NC-4\.0/s);
  assert.match(await page().getByTestId("song-last-export").innerText(), /Not produced: stems .*sung-vocals/);
  const generatedDir = join(exportsDir, generatedId);
  const generatedBytes = await readFile(join(generatedDir, "song.wav"));
  const generatedWav = wavInfo(generatedBytes);
  assert.equal(generatedWav.sampleRate, 32000);
  assert.ok(Math.abs(generatedWav.seconds - 15) < 1, `generated length ${generatedWav.seconds}`);
  const generatedRms = pcm16RmsDb(generatedBytes);
  assert.ok(generatedRms > -40, `generated audio is not silent (${generatedRms.toFixed(1)} dBFS)`);
  const generatedProvenance = JSON.parse(await readFile(join(generatedDir, "provenance.json"), "utf8"));
  assert.equal(generatedProvenance.route.kind, "local-model");
  assert.equal(generatedProvenance.route.modelId, "facebook/musicgen-small");
  assert.match(generatedProvenance.generation.weightsSha256, /^[0-9a-f]{64}$/);
  assert.ok((await readdir(generatedDir)).includes("song.musicxml"), "the editable notation is kept with generated audio");
  report.musicgenExport = { id: generatedId, wallSeconds: generatedSeconds, wav: generatedWav, rmsDb: generatedRms, route: generatedProvenance.route, generation: generatedProvenance.generation, row: generatedText };
  check(`Export with the local MusicGen route (Cancel shown while it ran) produced a verified ${generatedWav.seconds.toFixed(2)} s 32 kHz WAV at ${generatedRms.toFixed(1)} dBFS in ${generatedSeconds.toFixed(0)} s, kept the editable arrangement, MIDI and MusicXML, and recorded model id, prompt, seed 1566, weights SHA-256 and the CC-BY-NC licence; stems and sung vocals listed as not produced`);

  // The song list counts exports, not the files beside them.
  const listed = await page().getByTestId("song-select").locator("option:checked").innerText();
  assert.equal(listed, "Harbour Light at Dusk (2 exports)");

  // Relaunch: the song, both exports and their provenance reopen verified; nothing on disk changes.
  const before = await readFile(songFile, "utf8");
  const hashes = async () => {
    const out = {};
    for (const id of [synthId, generatedId]) for (const name of ["song.wav", "song.mid", "song.musicxml", "provenance.json"]) out[`${id}/${name}`] = sha(await readFile(join(exportsDir, id, name)));
    return out;
  };
  const hashesBefore = await hashes();
  await relaunch();
  await page().locator("[data-task-item-key]").first().click();
  await openAudioStudio(ctx);
  await waitFor(async () => (await entries().count()) === 2, "exports listed after relaunch", 60_000);
  assert.equal(await page().getByTestId("song-title").inputValue(), "Harbour Light at Dusk");
  assert.equal(await page().getByTestId("song-bpm").inputValue(), "96");
  assert.equal(await page().getByTestId("song-key").inputValue(), "D");
  assert.equal(await page().getByTestId("song-mode").inputValue(), "minor");
  for (const entry of await entries().all()) assert.equal(await entry.getAttribute("data-verified"), "yes");
  assert.match(await generated().innerText(), /facebook\/musicgen-small/);
  assert.equal(await readFile(songFile, "utf8"), before, "song.json unchanged by reopening");
  assert.deepEqual(await hashes(), hashesBefore, "export files unchanged by reopening");
  check("After quitting and relaunching the app, the song reopened with its title, tempo and key, and both exports were re-verified against their hashes and shown verified with their provenance; song.json and export files byte-identical");

  // A changed export file is caught on reopen.
  const wavPath = join(exportsDir, synthId, "song.wav");
  const tampered = await readFile(wavPath);
  tampered[tampered.length - 1] ^= 1;
  await writeFile(wavPath, tampered);
  await page().getByTestId("audio-studio-routes").locator(":scope > summary").click();
  await page().getByTestId("audio-studio-routes-save").click();
  await waitFor(async () => (await page().locator(`[data-testid="song-export-entry"][data-export-id="${synthId}"]`).getAttribute("data-verified")) === "no", "tampered export flagged", 30_000);
  report.tampered = await page().locator(`[data-testid="song-export-entry"][data-export-id="${synthId}"]`).innerText();
  assert.equal(await generated().getAttribute("data-verified"), "yes");
  check("A one-bit change to the notation export's WAV made that export show as not verified (hash mismatch); the MusicGen export stayed verified");
}

