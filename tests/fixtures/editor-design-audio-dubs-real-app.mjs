// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1569 scenario (Dubbing) for tests/fixtures/editor-design-rows-real-app.mjs (specs/audio-studio.md).
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import { AUDIO_MODEL_FOLDERS, chooseFile, makeDialogue, openAudioStudio, requirePython, wavInfo } from "./editor-design-audio-studio-helpers.mjs";

export async function row1569(ctx) {
  const { model, submit, reply, check, report, workspace, home } = ctx;
  const page = () => ctx.pageRef();
  const python = requirePython();
  const media = await makeDialogue(join(home, "dub-assets"));
  model.script.push({ text: ["Dub task ready."] });
  await submit("Start the dubbing task.");
  await reply("Dub task ready.");
  await openAudioStudio(ctx, {
    routes: { python, models: { melRoformer: AUDIO_MODEL_FOLDERS.melRoformer, whisper: AUDIO_MODEL_FOLDERS.whisper }, expectAvailable: { "mlx-mel-roformer": 1, "engine-whisper-asr": 1 } },
  });
  await page().getByTestId("audio-studio-tab-dubs").click();
  const status = page().getByTestId("dub-diarization-status");
  await waitFor(async () => (await status.getAttribute("data-state")) !== "unknown", "diarization model state from the engine", 120_000);
  report.diarizationBefore = { state: await status.getAttribute("data-state"), text: await status.innerText() };
  if ((await status.getAttribute("data-state")) !== "installed") {
    await page().getByTestId("dub-diarization-install").click();
    await waitFor(async () => {
      if ((await status.getAttribute("data-state")) === "installed") return true;
      if (!(await page().getByTestId("audio-studio-busy").count())) await page().getByTestId("dub-diarization-refresh").click().catch(() => {});
      return false;
    }, "the diarization model to install", 900_000);
  }
  report.diarizationAfter = { state: await status.getAttribute("data-state"), text: await status.innerText() };
  check(`Dubbing: the engine reported the speaker diarization model as ${report.diarizationBefore.state}; Download diarization model installed it through the engine (${report.diarizationAfter.text.replace(/\s+/g, " ").slice(0, 160)})`);

  assert.equal(await page().getByTestId("dub-create").isDisabled(), true, "a dub needs a rights statement");
  await page().getByTestId("dub-new-title").fill("Harbour dialogue");
  await page().getByTestId("dub-new-rights").fill("Synthetic test dialogue made on this Mac with macOS system voices; no real person's voice.");
  await page().getByTestId("dub-new-language").fill("en");
  await chooseFile(ctx, media.mix);
  await page().getByTestId("dub-create").click();
  await page().getByTestId("dub-source").waitFor({ timeout: 60_000 });
  const [dubId] = await readdir(join(workspace, "audio-studio", "dubs"));
  const dubDir = join(workspace, "audio-studio", "dubs", dubId);
  const dub = async () => JSON.parse(await readFile(join(dubDir, "dub.json"), "utf8"));
  assert.match(await page().getByTestId("dub-source").innerText(), /dialogue\.wav, 12\.00 s, 44100 Hz/);
  check("New dub from WAV (button disabled until a rights statement was typed) copied the 12 s two-speaker dialogue into the dub with the rights statement");

  const started = Date.now();
  await page().getByTestId("dub-diarize").click();
  await page().getByTestId("dub-diarization").waitFor({ timeout: 600_000 });
  const diarizeSeconds = (Date.now() - started) / 1000;
  const diarized = (await dub()).project;
  report.diarized = { seconds: diarizeSeconds, text: await page().getByTestId("dub-diarization").innerText(), speakers: diarized.speakers, segments: diarized.segments };
  assert.ok(diarized.speakers.length >= 2, `diarization found ${diarized.speakers.length} speakers`);
  assert.ok(diarized.segments.length >= 2);
  // Each true line should fall in a segment of its own speaker, and Samantha's two lines share a speaker.
  const segmentAt = (ms) => diarized.segments.find((segment) => segment.startMs <= ms + 400 && segment.endMs >= ms + 600);
  const assigned = media.lines.map((line) => segmentAt(line.atMs)?.speakerId ?? null);
  report.diarized.assigned = assigned;
  const speakerSplitCorrect = assigned[0] !== null && assigned[0] === assigned[2] && assigned[1] !== null && assigned[1] !== assigned[0];
  report.diarized.speakerSplitCorrect = speakerSplitCorrect;
  const heardAll = diarized.segments.map((segment) => segment.sourceText ?? "").join(" ").toLowerCase();
  assert.match(heardAll, /harbour|harbor/);
  assert.match(heardAll, /quay|key|tide/);
  check(`Diarize and transcribe (engine speaker diarization + Whisper tiny) took ${diarizeSeconds.toFixed(1)} s: ${diarized.speakers.length} speakers, ${diarized.segments.length} timed segments with source text; the Samantha/Daniel/Samantha split was ${speakerSplitCorrect ? "correct" : "NOT correct"} (${assigned.join(", ")})`);

  await page().getByTestId("dub-separate").click();
  await page().getByTestId("dub-background").waitFor({ timeout: 600_000 });
  const separated = await dub();
  assert.equal(separated.stemFile, "background.wav");
  assert.equal(separated.project.background.mode, "stem");
  const background = wavInfo(await readFile(join(dubDir, "background.wav")));
  report.background = { text: await page().getByTestId("dub-background").innerText(), seconds: background.seconds };
  check(`Separate background ran Mel-Band RoFormer inside the dub and kept the instrumental residual as background.wav (${background.seconds.toFixed(2)} s); the background mode switched to Separated stem`);

  // Speakers to voices, and the dubbed lines. Only the voice route's controls are offered.
  const speakerRows = page().getByTestId("dub-speaker");
  assert.equal(await speakerRows.count(), diarized.speakers.length);
  assert.match(await speakerRows.first().innerText(), /speed and pitch only \(no emotion, no cloning\)/);
  const voiceOptions = await speakerRows.first().getByTestId("dub-speaker-voice").locator("option").allInnerTexts();
  report.voiceOptions = voiceOptions.length;
  assert.ok(voiceOptions.length >= 2, "the engine lists voices");
  const pick = async (index, pattern) => {
    const select = speakerRows.nth(index).getByTestId("dub-speaker-voice");
    const value = await select.locator("option").evaluateAll((options, source) => options.find((option) => new RegExp(source).test(option.textContent))?.value ?? "", pattern);
    if (value) await select.selectOption(value);
    return value;
  };
  const voiceA = await pick(0, "^Samantha");
  const voiceB = await pick(1, "^Daniel");
  await speakerRows.nth(0).getByTestId("dub-speaker-label").fill("Captain");
  await speakerRows.nth(1).getByTestId("dub-speaker-label").fill("Mate");
  const segments = page().getByTestId("dub-segment");
  const dubbedLines = [];
  for (let index = 0; index < (await segments.count()); index += 1) {
    const line = index === 0 ? "Good morning, the ferries leave the harbour early today." : (await segments.nth(index).getByTestId("dub-segment-text").inputValue());
    await segments.nth(index).getByTestId("dub-segment-text").fill(line);
    dubbedLines.push(line);
  }
  assert.equal(await page().locator('[data-testid="audio-dubs"] [aria-label*="emotion" i], [data-testid="audio-dubs"] [aria-label*="lip" i]').count(), 0, "no emotion or lip-sync control for system voices");
  await page().getByTestId("dub-save").click();
  await waitFor(async () => (await dub()).project.speakers[0].label === "Captain", "dub saved", 30_000);
  const saved = (await dub()).project;
  report.voices = { voiceA, voiceB, speakers: saved.speakers };
  check(`Speakers renamed Captain/Mate and mapped to the engine voices ${voiceA || "(no Samantha)"} and ${voiceB || "(no Daniel)"}; the first line was rewritten; only speed and pitch are offered for system voices (no emotion, cloning or lip-sync control); Save project wrote revision ${(await dub()).rev}`);

  assert.equal(await page().getByTestId("dub-check-asr").isChecked(), true);
  const renderStarted = Date.now();
  await page().getByTestId("dub-render").click();
  await page().getByTestId("dub-intelligibility").waitFor({ timeout: 600_000 });
  const renderSeconds = (Date.now() - renderStarted) / 1000;
  const rendered = (await dub()).lastRender;
  assert.equal(rendered.mix.mode, "stem");
  assert.ok(rendered.synthesisCalls >= saved.segments.length);
  const intelligibility = rendered.intelligibility;
  report.render = { seconds: renderSeconds, mix: rendered.mix, rendered: rendered.rendered, files: rendered.files, intelligibility, text: await page().getByTestId("dub-render-report").innerText() };
  for (const name of rendered.files) assert.ok((await stat(join(dubDir, name))).size > 0, `${name} written`);
  const mixFile = "export/dub.wav";
  assert.ok(rendered.files.includes(mixFile));
  const mixInfo = wavInfo(await readFile(join(dubDir, mixFile)));
  assert.ok(Math.abs(mixInfo.seconds - 12) < 0.05, `mix length ${mixInfo.seconds}`);
  assert.match(await page().getByTestId("dub-render-files").innerText(), /no lip synchronization/);
  const passed = intelligibility.segments.filter((entry) => entry.passed).length;
  check(`Render dub with the engine voices over the separated stem took ${renderSeconds.toFixed(1)} s: ${rendered.rendered.length} segments (${rendered.rendered.map((entry) => entry.fit).join(", ")}), ${rendered.synthesisCalls} synthesis calls, a 12.00 s mix; Whisper heard the final mix: ${passed}/${intelligibility.segments.length} lines within WER ${intelligibility.threshold}, mean WER ${intelligibility.meanWordErrorRate}`);

  await page().getByTestId("dub-render").click();
  await waitFor(async () => (await dub()).lastRender.at !== rendered.at, "second render", 600_000);
  const again = (await dub()).lastRender;
  report.rerender = { synthesisCalls: again.synthesisCalls, reused: again.reusedSegmentIds };
  assert.equal(again.synthesisCalls, 0, "an unchanged project reuses every synthesized line");
  check(`Rendering the unchanged dub again made ${again.synthesisCalls} synthesis calls and reused ${again.reusedSegmentIds.length} lines from the persisted cache`);
}
