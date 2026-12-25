// Opt-in row 1143 native playback evidence. Physical audibility is a separate, unfilled gate.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { release } from "node:os";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";
import {
  activePane,
  submit,
  verifyCandidateBuild,
  waitForIdle,
} from "./wave20-agent-feedback-helpers.mjs";
import {
  chooseEngineVoice,
  runSpeechEvidenceSelfTest,
  installSpeechObservers,
  INVALID_VOICE,
  REPLACEMENT_TEXT,
  setSpeechPhase,
  SPEECH_MARKDOWN,
  SPEECH_SOURCE_PATHS,
  speechSnapshot,
  validateCadenceObservation,
} from "./wave20-speech-cadence-helpers.mjs";

if (process.argv.includes("--self-test")) {
  runSpeechEvidenceSelfTest();
  process.exit(0);
}

assert.equal(
  process.env.ORVLET_WAVE20_ALLOW_AUDIO,
  "1",
  "Root execution must explicitly set ORVLET_WAVE20_ALLOW_AUDIO=1; this fixture plays audible speech.",
);
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Use a fresh explicit private output directory");
const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"),
);
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: false, mode: 0o700 });
const model = await startFakeModel([], {
  respond(body) {
    const requestText = JSON.stringify(body.messages ?? []);
    return {
      text: [requestText.includes("REPLACEMENT_TURN") ? REPLACEMENT_TEXT : SPEECH_MARKDOWN],
    };
  },
});
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    voiceModeGlobalShortcutEnabled: false,
    globalDictationShortcutEnabled: false,
    readAloudEngineVoice: "",
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  row: 1143,
  scope:
    "Deterministic Read aloud cadence in a disposable unpackaged macOS Electron task using genuine installed system voices and the bundled Apple Engine speech path.",
  osRelease: release(),
  sourceRoot,
  desktopPath,
  output,
  phase: "prepared",
  checks: [],
  observations: {},
  pageErrorCount: 0,
  cleanupErrors: [],
  automatedPassed: false,
  passed: false,
  physicalPlaybackReview: {
    status: "required",
    reviewer: null,
    audibleOutput: null,
    cadenceDifference: null,
    codeOmission: null,
    pauseResumeAndStop: null,
  },
  limitations: [
    "A scripted loopback model supplies fixed Markdown through the normal task flow. This does not test model quality.",
    "Native speech events and advancing unmuted media establish playback activity, not sound reaching a speaker or a listener's perception of cadence.",
    "Physical listening must confirm heading/callout versus prose/list pace, two code omission announcements, no spoken raw code, and pause/resume/stop.",
    "Engine exposes speed only; pitch is checked only on the system Web Speech path. Emotion inference is outside the accepted row scope.",
    "There is no separate Stop reading button. Replacement, task navigation, and window shutdown exercise the existing stop paths.",
    "Only installed Apple voices are used. No microphone, model download, personal voice, remote speech service, or user profile is used.",
    "Error handling uses an intentionally stale saved voice ID in the disposable profile, then the real Engine refusal and UI toast. No response or playback event is synthesized.",
    "This is source-build evidence, not signed/notarized/installed/released package acceptance. Full acceptance remains false pending physical review.",
  ],
};
let app, page, pid, sessionId;
function killOwnedApp() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") report.cleanupErrors.push("process-group cleanup failed");
    try {
      process.kill(pid, "SIGKILL");
    } catch (fallback) {
      if (fallback.code !== "ESRCH") report.cleanupErrors.push("process cleanup failed");
    }
  }
}
process.once("exit", killOwnedApp);
const watchdog = setTimeout(() => {
  killOwnedApp();
  process.exit(124);
}, 720_000);
async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
  console.log(`Row 1143: ${phase}`);
}
async function screenshot(name) {
  const path = join(output, `${name}.png`);
  await page.screenshot({ path, fullPage: false });
  await chmod(path, 0o600);
}
async function launch() {
  app = await launchWave20Desktop({
    fixture,
    sourceRoot,
    desktopPath,
    name: "Wave 20 speech cadence",
  });
  pid = app.process().pid;
  page = await waitFor(
    async () => {
      for (const candidate of app.windows())
        if (await candidate.getByTestId("v4-composer-input").count()) return candidate;
      return false;
    },
    "actual task composer",
    60_000,
  );
  page.setDefaultTimeout(30_000);
  page.on("pageerror", () => {
    report.pageErrorCount += 1;
  });
  await installSpeechObservers(app, page);
}
async function quit() {
  if (!app) return;
  const child = app.process();
  void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "owned Electron shutdown",
    20_000,
  );
  assert.equal(child.exitCode, 0);
  await app.close().catch(() => {});
  app = undefined;
  page = undefined;
  pid = undefined;
}
const buttons = () => page.locator('[data-testid^="v4-read-aloud-"]');
async function firstButton() {
  return buttons().first();
}
async function nativeStarted(backend, phase) {
  return waitFor(
    async () => {
      const state = await speechSnapshot(app, page, phase);
      return backend === "system"
        ? state.utterances.some((item) => item.events.start > 0)
        : state.media.some((item) => item.events.playing > 0 && item.maxTime > 0);
    },
    `${backend} native playback started`,
    60_000,
  );
}
async function returnToTask() {
  await page.locator(`[data-task-item-key*="${sessionId}"]`).first().click();
  await waitFor(
    async () => (await (await activePane(page)).getAttribute("data-session-id")) === sessionId,
    "original disposable task",
  );
  await waitFor(
    () =>
      buttons()
        .count()
        .then((count) => count === 2),
    "two finished reading actions",
  );
}
async function navigateAway() {
  const input = page.getByTestId("v4-composer-input");
  await input.fill("/new");
  await input.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await waitFor(
    async () => (await (await activePane(page)).getAttribute("data-session-id")) === "draft",
    "new-task navigation",
  );
}
async function fullPlayback(backend) {
  const phase = `${backend}-complete`;
  await setSpeechPhase(app, page, phase);
  await checkpoint(`${phase}: listen to heading, prose, callouts, list and two omissions`);
  const button = await firstButton();
  assert.equal(await button.isEnabled(), true, "a genuine local speech voice is available");
  await button.click();
  await nativeStarted(backend, phase);
  await button.click();
  await waitFor(
    async () => (await button.getAttribute("data-read-aloud-status")) === "paused",
    "visible pause state",
  );
  const paused = await speechSnapshot(app, page, phase);
  if (backend === "system") assert.equal(paused.native.paused, true);
  else
    assert.ok(
      paused.activeMedia.some((item) => item.paused),
      "actual audio element paused",
    );
  await new Promise((done) => setTimeout(done, 700));
  const held = await speechSnapshot(app, page, phase);
  if (backend === "engine")
    assert.ok(
      held.activeMedia.every(
        (item, index) => Math.abs(item.time - paused.activeMedia[index].time) < 0.05,
      ),
    );
  await screenshot(`${backend}-paused`);
  await button.click();
  await waitFor(
    async () => (await button.getAttribute("data-read-aloud-status")) === "speaking",
    "visible resume state",
  );
  await waitFor(
    async () => (await button.getAttribute("data-read-aloud-status")) === "idle",
    "complete real speech queue",
    150_000,
  );
  const observed = await speechSnapshot(app, page, phase);
  report.checks.push(validateCadenceObservation(backend, observed));
  report.observations[phase] = observed;
  await screenshot(`${backend}-completed`);
  await checkpoint(
    `${phase}: native playback evidence recorded; physical listening still required`,
  );
}
async function replacementAndNavigation(backend) {
  const phase = `${backend}-stop`;
  await setSpeechPhase(app, page, phase);
  const first = buttons().first(),
    second = buttons().last();
  await first.click();
  await nativeStarted(backend, phase);
  await second.click();
  await waitFor(
    async () =>
      (await first.getAttribute("data-read-aloud-status")) === "idle" &&
      (await second.getAttribute("data-read-aloud-status")) === "speaking",
    "replacement owns the only speaking turn",
  );
  await waitFor(
    async () => {
      const state = await speechSnapshot(app, page, phase);
      return backend === "system"
        ? state.utterances.filter((item) => item.events.start > 0).length >= 2
        : state.media.filter((item) => item.events.playing > 0).length >= 2;
    },
    "replacement turn begins genuine playback",
    60_000,
  );
  await navigateAway();
  await waitFor(async () => {
    const state = await speechSnapshot(app, page, phase);
    return !state.native.speaking && !state.native.pending && state.activeMedia.length === 0;
  }, "native speech stops on task navigation");
  report.observations[phase] = await speechSnapshot(app, page, phase);
  report.checks.push({ backend, replacementStopsPriorTurn: true, navigationStopsPlayback: true });
  await screenshot(`${backend}-navigation-stopped`);
  await returnToTask();
}
try {
  report.provenance = await verifyCandidateBuild({
    sourceRoot,
    desktopPath,
    buildSourcePaths: SPEECH_SOURCE_PATHS,
    reviewSourcePaths: [
      "specs/expressive-read-aloud-row-1143.md",
      "specs/task-quick-actions.md",
      "specs/orvlet-engine.md",
      "packages/ui/test/expressiveReadAloud.v153-row1143.test.ts",
      "tests/fixtures/wave20-speech-cadence-acceptance.mjs",
      "tests/fixtures/wave20-speech-cadence-helpers.mjs",
    ],
  });
  await checkpoint("build provenance verified");
  await launch();
  await submit(page, "CADENCE_TURN: show the fixed Markdown reading sample.");
  await waitForIdle(await activePane(page));
  await submit(page, "REPLACEMENT_TURN: show the fixed replacement reading.");
  await waitForIdle(await activePane(page));
  sessionId = await (await activePane(page)).getAttribute("data-session-id");
  assert.ok(sessionId && sessionId !== "draft");
  await waitFor(
    () =>
      buttons()
        .count()
        .then((count) => count === 2),
    "finished assistant Read aloud actions",
  );
  await fullPlayback("system");
  await replacementAndNavigation("system");
  report.engineVoiceLabel = await chooseEngineVoice(page);
  await waitFor(
    async () => Boolean(JSON.parse(await readFile(settingsPath, "utf8")).readAloudEngineVoice),
    "normal Settings voice persistence",
  );
  await fullPlayback("engine");
  await replacementAndNavigation("engine");
  await setSpeechPhase(app, page, "engine-window-close");
  await (await firstButton()).click();
  await nativeStarted("engine", "engine-window-close");
  report.observations["engine-window-close"] = await speechSnapshot(
    app,
    page,
    "engine-window-close",
  );
  await quit();
  report.checks.push({ windowClosedWhilePlaying: true, ownedAppExitedCleanly: true });
  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  saved.readAloudEngineVoice = INVALID_VOICE;
  await writeFile(settingsPath, JSON.stringify(saved));
  await checkpoint("genuine Engine error: reopening disposable profile with stale saved voice");
  await launch();
  await returnToTask();
  await setSpeechPhase(app, page, "engine-error");
  await (await firstButton()).click();
  await page
    .getByText(/^Read aloud stopped:/u)
    .first()
    .waitFor({ timeout: 60_000 });
  await waitFor(
    async () => (await (await firstButton()).getAttribute("data-read-aloud-status")) === "idle",
    "error restores idle control",
  );
  const refused = await speechSnapshot(app, page, "engine-error");
  assert.ok(
    refused.serialized.length > 0 &&
      refused.serialized.every((item) => item.voice === INVALID_VOICE),
  );
  assert.ok(refused.transport.some((item) => item.loopback && item.status >= 400));
  assert.equal(refused.utterances.length, 0);
  assert.equal(refused.media.length, 0);
  report.observations["engine-error"] = refused;
  report.checks.push({ engineRefusalToast: true, idleRestored: true, noVoiceFallback: true });
  await screenshot("engine-error");
  assert.equal(report.pageErrorCount, 0);
  report.automatedPassed = true;
  await checkpoint("automated evidence complete; physical listening gate remains open");
} catch (error) {
  report.failure = { name: error.name, message: String(error.message).slice(0, 1500) };
  await screenshot("private-failure").catch(() => {});
  await checkpoint("failed");
  process.exitCode = 1;
} finally {
  await quit().catch(() => {
    report.cleanupErrors.push("clean shutdown failed");
    killOwnedApp();
  });
  clearTimeout(watchdog);
  await model.close();
  if (report.cleanupErrors.length) {
    report.automatedPassed = false;
    process.exitCode = 1;
  }
  await checkpoint(report.phase);
}
