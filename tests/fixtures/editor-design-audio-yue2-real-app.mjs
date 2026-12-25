// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2644 scenario for tests/fixtures/editor-design-rows-real-app.mjs (specs/audio-studio.md, "Singing Vocals"): the user writes
// lyrics, a style and a melody in Songs, YuE2 (yue2.cpp) sings the song from that score, the user edits a note and the song
// re-renders from the edited score.
//   ORVLET_AUDIO_PYTHON   any Python 3 (the YuE2 path of the audio worker needs only the standard library)
//   ORVLET_YUE2_SYNTH     yue2.cpp's built yue-synth
//   ORVLET_YUE2_MODELS    folder with YuE2-3B-Q8_0.gguf and YuE2-Vae-F32.gguf (Serveurperso/YuE2-GGUF)
import assert from "node:assert/strict";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import { openAudioStudio, pcm16RmsDb, requirePython, sha, wavInfo } from "./editor-design-audio-studio-helpers.mjs";

const LYRICS = {
  verse: ["Lanterns on the river road", "carry me home tonight"],
  chorus: ["Sing it slow and sing it low", "the morning comes in light"],
};

export async function row2644(ctx) {
  const { model, submit, reply, check, report, workspace, home } = ctx;
  const page = () => ctx.pageRef();
  const python = requirePython();
  const synth = process.env.ORVLET_YUE2_SYNTH;
  const models = process.env.ORVLET_YUE2_MODELS;
  assert.ok(synth && models, "Set ORVLET_YUE2_SYNTH and ORVLET_YUE2_MODELS");
  const routesDir = join(home, ".orvlet", "audio-routes", "v1");
  await mkdir(routesDir, { recursive: true });
  await writeFile(join(routesDir, "routes.json"), JSON.stringify({ version: 1, python, yue2Synth: synth, models: { yue2: models } }, null, 2));

  model.script.push({ text: ["Song task ready."] });
  await submit("Start the song task.");
  await reply("Song task ready.");
  await openAudioStudio(ctx);

  await page().getByTestId("song-new-title").fill("Lantern Road");
  await page().getByTestId("song-create").click();
  await page().getByTestId("song-title").waitFor();
  const songsRoot = join(workspace, "audio-studio", "songs");
  const [songId] = await readdir(songsRoot);
  const songFile = join(songsRoot, songId, "song.json");
  const song = async () => JSON.parse(await readFile(songFile, "utf8"));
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
  await commit("song-bpm", "92");
  await page().getByTestId("song-section-name").fill("Chorus");
  await page().getByTestId("song-section-bars").fill("4");
  await page().getByTestId("song-section-add").click();
  await next();
  const sections = (await song()).arrangement.sections;
  const setLyric = async (sectionId, beat, text) => {
    await page().getByTestId("song-lyric-section").selectOption(sectionId);
    await page().getByTestId("song-lyric-beat").fill(String(beat));
    await page().getByTestId("song-lyric-text").fill(text);
    await page().getByTestId("song-lyric-set").click();
    await next();
  };
  for (const [i, text] of LYRICS.verse.entries()) await setLyric(sections[0].id, i * 8, text);
  for (const [i, text] of LYRICS.chorus.entries()) await setLyric(sections[1].id, i * 8, text);
  await page().getByTestId("song-reference-title").fill("folk pop, acoustic guitar, warm female vocal");
  await page().getByTestId("song-reference-kind").selectOption("style");
  await page().getByTestId("song-reference-license").fill("own words");
  await page().getByTestId("song-reference-source").fill("the user");
  await page().getByTestId("song-reference-add").click();
  await next();
  const addNote = async (start, duration, pitch) => {
    await page().getByTestId("song-note-track").selectOption("melody");
    await page().getByTestId("song-note-start").fill(String(start));
    await page().getByTestId("song-note-duration").fill(String(duration));
    await page().getByTestId("song-note-pitch").fill(String(pitch));
    await page().getByTestId("song-note-velocity").fill("90");
    await page().getByTestId("song-note-add").click();
    await next();
  };
  // A C major tune over the 8 bars (verse then chorus), two beats a note.
  const tune = [64, 67, 69, 67, 64, 62, 60, 62, 64, 67, 72, 71, 69, 67, 64, 62];
  for (const [index, pitch] of tune.entries()) await addNote(index * 2, 2, pitch);
  for (const [index, pitch] of [72, 71, 69, 67, 69, 71, 72, 72, 67, 69, 71, 72, 71, 69, 67, 60].entries()) await addNote(32 + index * 2, 2, pitch);
  await page().getByTestId("song-score").locator(":scope > summary").click();
  const scoreBefore = await page().getByTestId("song-score-abc").innerText();
  assert.match(scoreBefore, /^X:1/u);
  assert.match(scoreBefore, /V: Vocal/u);
  assert.match(scoreBefore, /% verse/u);
  assert.match(scoreBefore, /% chorus/u);
  report.scoreBefore = scoreBefore;
  await page().screenshot({ path: join(home, "song-score.png") });
  check("Songs: lyrics for verse and chorus, a style reference and a 32-note melody written with the Songs controls; the Score (ABC) view shows the melody YuE2 will sing");

  const exportsDir = join(songsRoot, songId, "exports");
  const entries = () => page().getByTestId("song-export-entry");
  const yueOption = page().getByTestId("song-route").locator('option[value="local-yue2"]');
  assert.equal(await yueOption.isDisabled(), false, `YuE2 route available: ${await page().getByTestId("song-route").innerText()}`);
  await page().getByTestId("song-route").selectOption("local-yue2");
  await page().getByTestId("song-seed").fill("7");
  const exportOnce = async (count) => {
    await page().getByTestId("song-export").click();
    await waitFor(async () => (await entries().count()) === count || (await page().getByTestId("song-last-export").innerText().catch(() => "")).startsWith("Refused"), `YuE2 export ${count}`, 1_500_000);
    const last = await page().getByTestId("song-last-export").innerText();
    assert.match(last, /^Exported x/u, last);
    const entry = entries().nth(0);
    const id = await entry.getAttribute("data-export-id");
    const dir = join(exportsDir, id);
    const wavBytes = await readFile(join(dir, "song.wav"));
    const provenance = JSON.parse(await readFile(join(dir, "provenance.json"), "utf8"));
    return { id, verified: await entry.getAttribute("data-verified"), text: await entry.innerText(), wav: wavInfo(wavBytes), rmsDb: pcm16RmsDb(wavBytes), sha256: sha(wavBytes), provenance, dir };
  };
  const first = await exportOnce(1);
  report.firstExport = { ...first, dir: undefined };
  assert.equal(first.verified, "yes");
  assert.equal(first.provenance.performedVocals, true);
  assert.equal(first.provenance.route.modelId, "m-a-p/YuE2-3B");
  assert.match(first.text, /sung vocals/u);
  assert.ok(first.wav.seconds > 15, `sung song is ${first.wav.seconds} s`);
  assert.ok(first.rmsDb > -40, `audible (${first.rmsDb} dB)`);
  await copyFile(join(first.dir, "song.wav"), join(home, "yue2-first.wav"));
  await page().screenshot({ path: join(home, "song-first-export.png") });
  check(`YuE2 sang the song from its score: ${first.wav.seconds.toFixed(1)} s, ${first.rmsDb.toFixed(1)} dB, verified export, provenance performedVocals true`);

  // Edit the score: the chorus climbs higher (two notes replaced), then the song re-renders from the edited score.
  const melodyNotes = page().locator('[data-testid="song-track"][data-track-id="melody"] [data-testid="song-note"]');
  const before = (await song()).arrangement.tracks.find((t) => t.id === "melody").notes.length;
  await melodyNotes.nth(16).click();
  await next();
  await addNote(32, 2, 76);
  await waitFor(async () => (await page().getByTestId("song-score-abc").innerText()) !== scoreBefore, "the score shows the edit", 10_000);
  const scoreAfter = await page().getByTestId("song-score-abc").innerText();
  report.scoreAfter = scoreAfter;
  assert.equal((await song()).arrangement.tracks.find((t) => t.id === "melody").notes.length, before);
  const second = await exportOnce(2);
  report.secondExport = { ...second, dir: undefined };
  assert.equal(second.verified, "yes");
  assert.equal(second.provenance.performedVocals, true);
  assert.notEqual(second.sha256, first.sha256, "the edited score renders a different song");
  await copyFile(join(second.dir, "song.wav"), join(home, "yue2-edited.wav"));
  await page().screenshot({ path: join(home, "song-second-export.png") });
  check(`Edited a chorus note in Songs; the Score (ABC) view changed and the YuE2 export re-rendered from it (${second.wav.seconds.toFixed(1)} s, new audio hash)`);
}
