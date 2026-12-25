// Opt-in Electron acceptance for the neural voice (specs/neural-voice-synthesis.md) without its
// model: the source-built desktop app on a disposable home, Settings → Voice → Voice type → Neural
// voice showing the engine's real model state with a Download button (never pressed: pressing it would
// download about 2.2 GB, which only the owner may start), Read aloud failing with the engine's
// "not installed" message instead of switching voices, then a stub install (files that validate but
// are not a Core ML model) shown as installed, Read aloud failing with the load error, and Remove.
// The bundled Orvlet Engine is the debug build copied into resources/orvlet-engine. Nothing is
// downloaded; no audio is played.
// Run: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/neural-speech-ui.mjs
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "set ORVLET_FIXTURE_OUTPUT");
await mkdir(output, { recursive: true });

const model = await startFakeModel([{ text: ["The neural voice test reply."] }]);
const fixture = await createAcpHome(model.port);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const modelRoot = join(fixture.home, ".orvlet", "engine", "neural-speech", "qwen3-tts-1.7b");

/** Files that pass the engine's offline validation but are not a Core ML model. */
async function writeStubInstall() {
  const installed = join(modelRoot, "installed");
  const components = [
    ["text_projector", "W8A16"],
    ["code_embedder", "W16A16"],
    ["multi_code_embedder", "W16A16"],
    ["code_decoder", "W8A16-stateful"],
    ["multi_code_decoder", "W8A16-multifunction"],
    ["speech_decoder", "W8A16-multifunction"],
  ];
  const files = [];
  for (const [component, variant] of components) {
    const path = `model/qwen3_tts/${component}/12hz-1.7b-customvoice/${variant}/Stub.mlmodelc/coremldata.bin`;
    await mkdir(join(installed, path, ".."), { recursive: true });
    await writeFile(join(installed, path), "not a model");
    files.push({ path, size: 11 });
  }
  await mkdir(join(installed, "tokenizer"), { recursive: true });
  await writeFile(join(installed, "tokenizer", "tokenizer.json"), "{}");
  files.push({ path: "tokenizer/tokenizer.json", size: 2 });
  await writeFile(
    join(installed, "manifest.json"),
    JSON.stringify({
      model: "qwen3-tts-1.7b",
      repository: "argmaxinc/ttskit-coreml",
      revision: "a".repeat(40),
      tokenizerRepository: "Qwen/Qwen3-0.6B",
      tokenizerRevision: "b".repeat(40),
      installedAt: 1,
      files,
    }),
  );
}

const report = { home: fixture.home, checks: [], errors: [], toasts: [] };
let app;
try {
  let page;
  ({ app, page } = await launchDesktop(fixture, "Orvlet neural speech acceptance"));
  page.on("pageerror", (error) => report.errors.push(error.message));

  const openVoiceSettings = async () => {
    await page.getByTestId("task-settings-button").click();
    await page.getByRole("button", { name: "Voice", exact: true }).click();
  };
  const modelState = () => page.getByTestId("settings-voice-neural-model").getAttribute("data-state");
  const backToWorkspace = () => page.getByText("Back to workspace", { exact: true }).click();

  // A task with one reply to read aloud.
  await page.getByTestId("v4-composer-input").fill("Say something to read aloud.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("The neural voice test reply.", { exact: true }).waitFor({ timeout: 60_000 });

  // Settings → Voice: system voices by default; choosing the neural voice reads the model state.
  await openVoiceSettings();
  await page.getByTestId("settings-voice-read-aloud-source").click();
  await page.getByRole("option", { name: "Neural voice (Qwen3-TTS, on this Mac)" }).click();
  await waitFor(async () => (await modelState()) === "not_installed", "the engine reports the model as not installed", 90_000);
  await page.getByTestId("settings-voice-neural-download").waitFor();
  const description = await page.getByText(/Nothing is downloaded until you press Download/u).innerText();
  assert.match(description, /2\.2 GB/u);
  assert.equal(existsSync(join(modelRoot, "staging")), false, "nothing was downloaded");
  await page.screenshot({ path: join(output, "settings-neural-not-installed.png"), fullPage: true });
  report.checks.push({ name: "Settings → Voice shows the neural model as not installed with a Download button (not pressed)" });

  await page.getByTestId("settings-voice-neural-voice").click();
  await page.getByRole("option", { name: "Serena (Chinese)" }).click();
  await page.getByTestId("settings-voice-neural-emotion").click();
  await page.getByRole("option", { name: "Calm" }).click();
  report.checks.push({ name: "neural voice Serena and style Calm chosen" });
  await backToWorkspace();

  // Read aloud with the neural voice and no model: the engine's message, no other voice.
  const readAloud = page.locator('[data-testid^="v4-read-aloud-"]').last();
  await readAloud.click();
  const missing = page.getByText(/Read aloud stopped: The neural speech model is not installed/u);
  await missing.waitFor({ timeout: 90_000 });
  report.toasts.push(await missing.first().innerText());
  await page.screenshot({ path: join(output, "read-aloud-not-installed.png"), fullPage: true });
  report.checks.push({ name: "Read aloud fails with the not-installed message instead of switching voices" });

  // A stub install validates offline; loading it fails closed.
  await writeStubInstall();
  await openVoiceSettings();
  await waitFor(async () => (await modelState()) === "installed", "the stub install is shown as installed", 60_000);
  await page.screenshot({ path: join(output, "settings-neural-stub-installed.png"), fullPage: true });
  report.checks.push({ name: "an install on disk is shown as installed with Remove" });
  await backToWorkspace();
  await readAloud.click();
  const broken = page.getByText(/Read aloud stopped: The neural speech model could not be loaded/u);
  await broken.waitFor({ timeout: 120_000 });
  report.toasts.push(await broken.first().innerText());
  await page.screenshot({ path: join(output, "read-aloud-load-failure.png"), fullPage: true });
  report.checks.push({ name: "Read aloud with a broken model fails closed with the load error" });

  // Remove deletes only the model's own installed folder.
  await openVoiceSettings();
  await page.getByTestId("settings-voice-neural-remove").click();
  await waitFor(async () => (await modelState()) === "not_installed", "Remove leaves the model not installed", 30_000);
  assert.equal(existsSync(join(modelRoot, "installed")), false);
  assert.equal(existsSync(join(fixture.home, ".orvlet", "engine")), true, "the engine's other state stays");
  report.checks.push({ name: "Remove deletes the installed folder only" });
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
  console.log(JSON.stringify({ checks: report.checks, errors: report.errors, toasts: report.toasts }, null, 2));
}
