// Opt-in Electron acceptance for local Whisper with Silero VAD in voice mode
// (specs/voice-silero-whisper-v153-row1124.md): the source-built desktop app on a disposable home,
// Settings → Voice choosing "Local Whisper with Silero VAD", then voice mode fed a `say` recording
// through the voice helper's hermetic test-audio input (never the microphone). Main streams the PCM to
// the bundled Orvlet Engine (debug build copied into resources/orvlet-engine), whose Silero VAD ends
// each turn and whose Whisper checkpoint transcribes it; each utterance is sent to a disposable local
// model. Models are files already on this Mac; nothing is downloaded.
// Run: ORVLET_TEST_WHISPER_CT2=<faster-whisper folder> ORVLET_TEST_SILERO_VAD=<.mlmodelc>
//      ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/voice-local-whisper-ui.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { clickComposerVoiceMode } from "./composer-voice-mode-helpers.mjs";

const whisper = process.env.ORVLET_TEST_WHISPER_CT2;
const vad = process.env.ORVLET_TEST_SILERO_VAD;
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(whisper && vad && output, "set ORVLET_TEST_WHISPER_CT2, ORVLET_TEST_SILERO_VAD and ORVLET_FIXTURE_OUTPUT");
await mkdir(output, { recursive: true });

const model = await startFakeModel([{ text: ["Voice test ready."] }, { text: ["The kitchen lights are on."] }, { text: ["The settings window is open."] }]);
const fixture = await createAcpHome(model.port);
const audio = join(fixture.home, "voice-turns.wav");
const said = spawnSync("/usr/bin/say", [
  "--data-format=LEI16@16000",
  "-o",
  audio,
  "[[slnc 2500]] Turn on the kitchen lights please. [[slnc 9000]] Then open the settings window. [[slnc 3000]]",
]);
assert.equal(said.status, 0, String(said.stderr));
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
    // The model folders are chosen with the platform folder picker in the UI; a fixture cannot drive
    // the native dialog, so their paths are stored up front. The engine choice is made in the UI below.
    voiceWhisperModelPath: whisper,
    voiceSileroVadModelPath: vad,
  }),
);
fixture.env = { ...fixture.env, ORVLET_VOICE_TEST_AUDIO_FILE: audio, ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" };

const report = { home: fixture.home, checks: [], timeline: [], errors: [] };
const started = Date.now();
const mark = (name, detail = "") => {
  report.timeline.push({ at: Date.now() - started, name, detail });
  console.log(`[${((Date.now() - started) / 1000).toFixed(2)} s] ${name} ${detail}`);
};
let app;
try {
  let page;
  ({ app, page } = await launchDesktop(fixture, "Orvlet local Whisper acceptance"));
  const logs = [];
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  page.on("pageerror", (error) => report.errors.push(error.message));

  // Settings → Voice: choose the local Whisper engine; the stored model folders are shown.
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Voice", exact: true }).click();
  await page.getByTestId("settings-voice-dictation-engine").click();
  await page.getByRole("option", { name: "Local Whisper with Silero VAD (Orvlet Engine)" }).click();
  await page.getByTestId("settings-voice-whisper-model-path").waitFor();
  assert.equal((await page.getByTestId("settings-voice-whisper-model-path").innerText()).trim(), whisper);
  assert.equal((await page.getByTestId("settings-voice-vad-model-path").innerText()).trim(), vad);
  await page.screenshot({ path: join(output, "settings-voice-local-whisper.png"), fullPage: true });
  report.checks.push({ name: "Settings → Voice selects Local Whisper and shows both model folders" });
  mark("settings saved");
  await page.getByText("Back to workspace", { exact: true }).click();

  // Voice mode belongs to an existing task: create one with a typed message first.
  await page.getByTestId("v4-composer-input").fill("Start the voice test.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Voice test ready.", { exact: true }).waitFor({ timeout: 60_000 });
  mark("task created");

  // Voice mode: the helper streams the recording; the engine's VAD and Whisper make the turns.
  await clickComposerVoiceMode(page);
  mark("voice mode started");
  const panel = page.getByTestId("voice-conversation-panel");
  await panel.waitFor({ timeout: 60_000 });
  const seen = new Set();
  const watch = setInterval(async () => {
    try {
      const phase = await panel.getAttribute("data-voice-phase");
      const speaking = await panel.getAttribute("data-voice-user-speaking");
      const caption = (await page.getByTestId("voice-conversation-caption").innerText().catch(() => "")).trim();
      const key = `${phase}|${speaking}|${caption}`;
      if (!seen.has(key)) {
        seen.add(key);
        mark("panel", `phase=${phase} speaking=${speaking} caption=${JSON.stringify(caption)}`);
      }
    } catch {
      // The panel may re-render between reads.
    }
  }, 100);
  await waitFor(() => model.turnRequests.length >= 2, "the first spoken turn reaches the model", 90_000);
  mark("first turn sent", textOf(model.turnRequests[1].messages.at(-1)?.content));
  await page.getByText("The kitchen lights are on.", { exact: true }).waitFor({ timeout: 60_000 });
  await waitFor(() => model.turnRequests.length >= 3, "the second spoken turn reaches the model", 90_000);
  mark("second turn sent", textOf(model.turnRequests[2].messages.at(-1)?.content));
  clearInterval(watch);
  const turns = model.turnRequests.slice(1).map((body) => {
    const users = (body.messages ?? []).filter((message) => message.role === "user");
    return textOf(users.at(-1)?.content).toLowerCase();
  });
  report.turns = turns;
  assert.match(turns[0], /kitchen/u);
  assert.match(turns[0], /lights?/u);
  assert.match(turns[1], /settings/u);
  assert.match(turns[1], /window/u);
  report.checks.push({ name: "two spoken turns became two messages through Silero VAD and Whisper" });
  await page.screenshot({ path: join(output, "voice-mode-turns.png"), fullPage: true });
  assert.ok(
    report.timeline.some((entry) => entry.name === "panel" && entry.detail.includes("speaking=true")),
    "the panel showed the user speaking (engine VAD)",
  );
  report.checks.push({ name: "the voice panel followed the engine's speech start and stop" });
  await page.getByTestId("voice-conversation-stop").click().catch(() => undefined);
  report.mainLog = logs.join("").split("\n").filter((line) => line.includes("[voice]") || line.includes("orvlet-engine")).slice(-60);
  report.exitCode = await quitDesktop(app);
  app = undefined;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  throw error;
} finally {
  if (app) {
    try {
      process.kill(-app.process().pid, "SIGKILL");
    } catch {
      app.process().kill("SIGKILL");
    }
  }
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await model.close();
  console.log(JSON.stringify({ checks: report.checks, errors: report.errors, turns: report.turns }, null, 2));
}
