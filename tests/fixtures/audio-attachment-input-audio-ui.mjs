// Opt-in Electron acceptance for audio attachments (specs/orvlet-engine-audio-input.md, "Desktop chat
// attachments"): the source-built desktop app on a disposable home attaches a generated WAV in the
// real composer and sends it to a scripted loopback OpenAI-compatible model configured with audio
// input; the model records the request, which must carry the WAV as `input_audio`. (A model without
// audio input is covered by apps/orvlet-cli/packages/bootstrap/test/audio-attachments-input-audio.test.ts.)
// No microphone, no network beyond loopback.
// Run: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/audio-attachment-input-audio-ui.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "set ORVLET_FIXTURE_OUTPUT");
await mkdir(output, { recursive: true });

function toneWav() {
  const samples = 8_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    wav.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * index) / 16_000)), 44 + index * 2);
  }
  return wav;
}

const model = await startFakeModel([{ text: ["I heard a tone."] }]);
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { inputFormat: { supportsAudio: true } } });
const wav = toneWav();
const wavPath = join(fixture.home, "question.wav");
await writeFile(wavPath, wav);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = { home: fixture.home, checks: [], errors: [] };
const userContent = (body) => (body.messages ?? []).filter((message) => message.role === "user").at(-1)?.content;
let app;
try {
  let page;
  ({ app, page } = await launchDesktop(fixture, "Orvlet audio attachment acceptance"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const editor = page.getByTestId("v4-composer-input");
  await page.locator('input[type="file"]').first().setInputFiles(wavPath);
  await waitFor(() => page.getByText("question.wav", { exact: true }).count(), "attachment chip");
  await editor.fill("What is in this recording?");
  await editor.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("I heard a tone.", { exact: true }).waitFor({ timeout: 60_000 });
  const first = userContent(model.turnRequests[0]);
  const audio = Array.isArray(first) ? first.find((part) => part.type === "input_audio") : undefined;
  assert.ok(audio, `input_audio part in ${JSON.stringify(first).slice(0, 500)}`);
  assert.equal(audio.input_audio.format, "wav");
  assert.ok(Buffer.from(audio.input_audio.data, "base64").equals(wav), "the exact WAV bytes reached the model");
  report.checks.push({ name: "an attached WAV reached the audio-capable model as input_audio", bytes: wav.length });
  await page.screenshot({ path: join(output, "audio-attachment-sent.png"), fullPage: true });
  report.turn1 = JSON.stringify(first).replace(/"data":"[^"]+"/u, '"data":"<base64 WAV>"').slice(0, 800);
  report.firstRequestModel = model.turnRequests[0].model;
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
  console.log(JSON.stringify(report, null, 2));
}
