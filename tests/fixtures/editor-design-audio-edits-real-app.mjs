// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1568 scenario (Audio edits) for tests/fixtures/editor-design-rows-real-app.mjs (specs/audio-studio.md).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import { AUDIO_MODEL_FOLDERS, chooseFile, FFMPEG, makeSpeechOverMusic, openAudioStudio, pcm16Mono, requirePython, run, sha, siSdr, wavInfo } from "./editor-design-audio-studio-helpers.mjs";

export async function row1568(ctx) {
  const { model, submit, reply, check, report, workspace, home } = ctx;
  const page = () => ctx.pageRef();
  const python = requirePython();
  const samQuery = process.env.ORVLET_ROW1568_SAM_QUERY ?? "speech";
  const media = await makeSpeechOverMusic(join(home, "audio-assets"));
  // SAM-Audio's t5-base text encoder comes from the Hugging Face cache under the app's HOME (the
  // disposable home here): clone the user's cached copy (APFS clone, read offline, nothing downloaded).
  const hub = join(home, ".cache", "huggingface", "hub");
  await mkdir(hub, { recursive: true });
  const userHub = join(process.env.ORVLET_AUDIO_HF_HOME ?? join(userInfo().homedir, ".cache", "huggingface"), "hub");
  await run("/bin/cp", ["-cR", join(userHub, "models--t5-base"), join(hub, "models--t5-base")]);
  // This cache keeps large weights in a shared blob folder that the model's blob links point into.
  await run("/bin/cp", ["-cR", join(userHub, "blobs"), join(hub, "blobs")]).catch(() => {});
  const mixHash = sha(await readFile(media.mix));
  model.script.push({ text: ["Audio task ready."] });
  await submit("Start the audio task.");
  await reply("Audio task ready.");
  await openAudioStudio(ctx, {
    routes: {
      python,
      models: { melRoformer: AUDIO_MODEL_FOLDERS.melRoformer, htdemucs: AUDIO_MODEL_FOLDERS.htdemucs, samAudio: AUDIO_MODEL_FOLDERS.samAudio },
      expectAvailable: { "mlx-mel-roformer": 1, "torch-htdemucs": 1, "mlx-sam-audio": 1 },
    },
  });
  await page().getByTestId("audio-studio-tab-audio").click();
  await page().getByTestId("audio-project-new-name").fill("Harbour mix");
  await page().getByTestId("audio-project-create").click();
  await page().getByTestId("audio-import").waitFor();
  assert.equal(await page().getByTestId("audio-import").isDisabled(), true, "import needs a licence");
  const [projectId] = await readdir(join(workspace, "audio-studio", "edits"));
  const projectDir = join(workspace, "audio-studio", "edits", projectId);
  const project = async () => JSON.parse(await readFile(join(projectDir, "project.json"), "utf8"));
  await page().getByTestId("audio-import-license").fill("Apple Loops (macOS licence) + macOS system voice; test use only");
  await chooseFile(ctx, media.mix);
  await page().getByTestId("audio-import").click();
  await waitFor(async () => (await page().getByTestId("audio-source").count()) === 1, "mix imported", 60_000);
  const imported = (await project()).sources[0];
  assert.equal(imported.license.name, "Apple Loops (macOS licence) + macOS system voice; test use only");
  assert.equal(imported.sha256, mixHash);
  assert.match(await page().getByTestId("audio-source").first().innerText(), /10\.000 s · 44100 Hz × 2 · import.*licence Apple Loops/);
  check("Audio edits: a new audio project; Import stayed disabled until a licence was typed; the 10 s 44.1 kHz stereo mix was imported with its licence and SHA-256");

  const addEdit = async (type, fields) => {
    await page().getByTestId("audio-edit-type").selectOption(type);
    for (const [key, value] of Object.entries(fields)) await page().getByTestId(`audio-edit-${key}`).fill(String(value));
    const before = await page().getByTestId("audio-edit").count();
    await page().getByTestId("audio-edit-add").click();
    await waitFor(async () => (await page().getByTestId("audio-edit").count()) === before + 1, `${type} edit listed`, 30_000);
  };
  const editStates = async () => page().getByTestId("audio-edit").evaluateAll((items) => items.map((item) => `${item.textContent.trim()}|${item.getAttribute("data-state")}`));
  await addEdit("cut", { start: 8, end: 9 });
  await addEdit("fade-in", { start: 0, duration: 0.5 });
  await addEdit("gain", { start: 2, end: 4, db: -6 });
  await page().getByTestId("audio-undo").click();
  await waitFor(async () => (await editStates()).at(-1).endsWith("|undone"), "gain undone", 30_000);
  await page().getByTestId("audio-redo").click();
  await waitFor(async () => (await editStates()).at(-1).endsWith("|active"), "gain redone", 30_000);
  await addEdit("gain", { start: 0, end: 1, db: 30 });
  await page().getByTestId("audio-render-clip").selectOption("error");
  const rendersBefore = await readdir(join(projectDir, "renders")).catch(() => []);
  await page().getByTestId("audio-render").click();
  await page().getByTestId("audio-studio-message").getByText(/clip/i).waitFor({ timeout: 60_000 });
  assert.deepEqual(await readdir(join(projectDir, "renders")).catch(() => []), rendersBefore, "a refused render writes nothing");
  await page().getByTestId("audio-undo").click();
  await waitFor(async () => (await editStates()).at(-1).endsWith("|undone"), "+30 dB undone", 30_000);
  report.edits = await editStates();
  check("Cut 8-9 s, a 0.5 s fade-in and a -6 dB gain added; Undo marked the gain undone and Redo restored it; a +30 dB gain made Render with Refuse clipping fail with a reason and no file; Undo took it back");

  await page().getByTestId("audio-render-depth").selectOption("16");
  await page().getByTestId("audio-render").click();
  await waitFor(async () => (await page().getByTestId("audio-renders").count()) === 1, "render listed", 60_000);
  const renderName = (await readdir(join(projectDir, "renders"))).find((name) => name.endsWith(".wav"));
  const rendered = wavInfo(await readFile(join(projectDir, "renders", renderName)));
  assert.equal(rendered.frames, 441000 - 44100, "the cut removed exactly one second");
  assert.equal(rendered.bits, 16);
  assert.equal(sha(await readFile(join(projectDir, imported.file))), mixHash, "the original source is unchanged");
  assert.equal(sha(await readFile(media.mix)), mixHash, "the user's file is unchanged");
  report.render = { file: renderName, frames: rendered.frames, seconds: rendered.seconds };
  check(`Render wrote ${renderName}: 16-bit, ${rendered.frames} frames (exactly 1 s shorter after the cut); the imported source and the user's file are byte-identical`);

  // Separation: HTDemucs drums, Mel-Band RoFormer vocals and SAM-Audio from a text description.
  const sourceRadio = async (id) => page().locator(`[data-testid="audio-source"][data-source-id="${id}"] input[type="radio"]`).check();
  const separate = async (routeId, setup, label) => {
    await sourceRadio(imported.id);
    await page().getByTestId("audio-separate-route").selectOption(routeId);
    await setup();
    const before = (await project()).sources.length;
    const started = Date.now();
    await page().getByTestId("audio-separate").click();
    await waitFor(async () => (await project()).sources.length === before + 2, `${label} outputs`, 900_000);
    await page().getByTestId("audio-last-result").getByText(/target \+ residual = source within/).waitFor({ timeout: 60_000 });
    const resultText = await page().getByTestId("audio-last-result").innerText();
    const sources = (await project()).sources.slice(before);
    const target = sources.find((source) => source.origin.kind === "separation-target");
    const residual = sources.find((source) => source.origin.kind === "separation-residual");
    assert.ok(target && residual, "a target and a residual source");
    return { seconds: (Date.now() - started) / 1000, resultText, target, residual };
  };
  const truth = { voice: pcm16Mono(await readFile(media.voice)), music: pcm16Mono(await readFile(media.music)) };
  const decodeAny = async (file) => {
    const path = join(projectDir, file);
    const wav = join(home, `decoded-${createHash("md5").update(path).digest("hex").slice(0, 8)}.wav`);
    await run("ffmpeg", [...FFMPEG, "-i", path, "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", wav]);
    return pcm16Mono(await readFile(wav));
  };
  const score = async (result) => {
    const target = await decodeAny(result.target.file);
    return { voice: siSdr(truth.voice, target), music: siSdr(truth.music, target) };
  };

  const drums = await separate("torch-htdemucs", async () => page().getByTestId("audio-separate-stem").selectOption("drums"), "HTDemucs drums");
  report.htdemucs = { seconds: drums.seconds, text: drums.resultText, target: drums.target, residual: drums.residual?.id, score: await score(drums) };
  assert.equal(drums.target.origin.stem, "drums");
  assert.equal(drums.target.origin.route, "torch-htdemucs");
  check(`Separate with HTDemucs (stem drums) ran in ${drums.seconds.toFixed(1)} s and added a target and its exact residual (${drums.resultText.split("·")[1]?.trim() ?? drums.resultText}); against the music-only reference the drums target correlates ${report.htdemucs.score.music.correlation.toFixed(2)}, against the voice ${report.htdemucs.score.voice.correlation.toFixed(2)}`);

  const vocals = await separate("mlx-mel-roformer", async () => {}, "Mel-Band RoFormer vocals");
  report.melRoformer = { seconds: vocals.seconds, text: vocals.resultText, score: await score(vocals) };
  check(`Separate with Mel-Band RoFormer (vocals) for comparison: voice SI-SDR ${report.melRoformer.score.voice.siSdrDb.toFixed(1)} dB, target ${report.melRoformer.score.voice.rmsDb.toFixed(1)} dBFS`);

  const sam = await separate("mlx-sam-audio", async () => page().getByTestId("audio-separate-query").fill(samQuery), "SAM-Audio text query");
  report.samAudio = { query: samQuery, seconds: sam.seconds, text: sam.resultText, target: sam.target, score: await score(sam) };
  assert.equal(sam.target.origin.query, samQuery);
  const isolated = report.samAudio.score.voice.siSdrDb > 0 && report.samAudio.score.voice.rmsDb > -40;
  report.samAudio.isolatedVoice = isolated;
  check(`Separate with SAM-Audio for the text "${samQuery}" ran in ${sam.seconds.toFixed(1)} s with an exact residual; voice SI-SDR ${report.samAudio.score.voice.siSdrDb.toFixed(1)} dB, correlation ${report.samAudio.score.voice.correlation.toFixed(2)}, target ${report.samAudio.score.voice.rmsDb.toFixed(1)} dBFS: ${isolated ? "the voice was isolated" : "the voice was NOT isolated"}`);

  await page().getByTestId("audio-history").locator(":scope > summary").click();
  const history = await page().getByTestId("audio-history").innerText();
  for (const action of ["import", "edit", "undo", "redo", "render", "separate"]) assert.match(history, new RegExp(action), `history lists ${action}`);
  report.history = history.split("\n").slice(0, 40);
  assert.equal(sha(await readFile(join(projectDir, imported.file))), mixHash, "the original is retained unchanged after separation");
  check("History lists the timed import, edits, undo, redo, render and separation jobs; the original source is still byte-identical");
}

