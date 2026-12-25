// Row 968 acceptance: the voice mode shortcut pressed as a keyboard would, in the real unpackaged
// Electron app (specs/voice-conversation.md, "Entry points").
//
// Real: the Electron app and its Local Host (isolated HOME/profile, --use-mock-keychain), macOS's
// global hotkey dispatch (Electron globalShortcut), key events posted at the HID event tap, the
// built voice helper with its voice activity detection on a `say` recording, the task's agent turn.
// Fixtures (labelled): the loopback scripted OpenAI-compatible model, the scripted transcripts that
// stand in for the recognizer (ORVLET_VOICE_TEST_TRANSCRIPTS) and the disposable "other app"
// (tests/fixtures/voice-hotkey-other-app.swift). The microphone is never opened: the helper runs with
// --allow-test-audio, which refuses the microphone.
//
// Safety: a key is posted only while the expected app (Orvlet or the fixture) is frontmost; the
// presser checks this itself and never requests a permission (CGPreflightPostEventAccess only).
// Replies are held until voice mode is off, so nothing is spoken aloud.
//
// Run (after building the CLI packages, the agent CLI, the voice helper and the desktop app):
//   ORVLET_ROW968_OUTPUT=<dir> lane.sh run <worker> -- timeout 900 node tests/voice-mode-hotkey-row968.electron.mjs
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { launchDesktop, root, startScriptedModel } from "./fixtures/desktop-session.mjs";

const run = promisify(execFile);
// Smoke mode (lane.sh app): the same app path with renderer-level key events (Playwright), no key
// posted to macOS and no change of the frontmost app; the other-app phases are skipped.
const SMOKE = process.env.ORVLET_ROW968_SMOKE === "1";
const output = resolve(process.env.ORVLET_ROW968_OUTPUT || "/tmp/orvlet-row968-voice-hotkey");
await mkdir(output, { recursive: true });

/** ⌥⌘; — kVK_ANSI_Semicolon is 41 on the ANSI (US) layout the accelerator resolves to. */
const SEMICOLON = "41";
const MODIFIERS = "cmd,alt";
const TRANSCRIPTS = [
  "Hotkey turn one pressed inside Orvlet",
  "Hotkey turn two pressed in another app",
  "Hotkey turn three pressed with Orvlet in front",
  "Spare turn four",
  "Spare turn five",
  "Spare turn six",
];

const report = {
  row: 968,
  scope:
    "Real unpackaged Electron + Local Host, isolated profile, mock keychain; key events posted at the macOS HID event tap; " +
    "built voice helper on a say recording (voice test mode, no microphone); loopback scripted model and scripted transcripts (fixtures); " +
    "disposable AppKit fixture as the other app",
  checks: [],
  presses: [],
  failures: [],
};

// ── Fixtures: the other app and presser, the recording, the model ────────────────────────────────
const fixtureBinary = join(output, "voice-hotkey-fixture");
await run("/usr/bin/swiftc", [
  "-O",
  "-target",
  `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`,
  join(root, "tests/fixtures/voice-hotkey-other-app.swift"),
  "-o",
  fixtureBinary,
]);
const frontPid = () => Number(execFileSync(fixtureBinary, ["front"]).toString().trim());
report.frontAppBefore = frontPid();

const audio = join(output, "speech.wav");
const said = spawnSync("/usr/bin/say", ["--data-format=LEI16@16000", "-o", audio, "Hello Orvlet, this is a voice mode shortcut check"]);
assert.equal(said.status, 0, `say: ${said.stderr}`);

const held = [];
const voiceTurns = [];
const lastUserText = (body) => {
  const user = (body.messages ?? []).filter((m) => m.role === "user").at(-1);
  if (!user) return "";
  return typeof user.content === "string" ? user.content : (user.content ?? []).map((part) => part.text ?? "").join("\n");
};
const model = await startScriptedModel((text, body, offersTools) => {
  if (!offersTools) return { text: "Voice hotkey task" };
  const last = lastUserText(body);
  const turn = TRANSCRIPTS.find((transcript) => last.includes(transcript));
  if (!turn) return { text: "Ready for voice." };
  // A voice utterance reached the agent: hold the reply until voice mode is off again.
  voiceTurns.push({ transcript: turn, at: Date.now() });
  return new Promise((resolveReply) => held.push(() => resolveReply({ text: "Noted." })));
});
const releaseReplies = () => {
  for (const release of held.splice(0)) release();
};

/** Settings → Voice in the section list (`settings-section-nav-voice`). */
const voiceNav = (navs) => navs.find((name) => name === "settings-section-nav-voice") ?? navs.find((name) => /voice/i.test(name));

async function until(read, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let other;
let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row968",
    launchTimeoutMs: 180_000,
    watchdogMs: 840_000,
    extraEnv: {
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_VOICE_TEST_AUDIO_FILE: audio,
      ORVLET_VOICE_TEST_TRANSCRIPTS: TRANSCRIPTS.join("|"),
    },
  });
  const { app, page, home } = desktop;
  report.profile = home;
  const electronPid = app.process().pid;
  report.electronPid = electronPid;

  const phase = async () => {
    const panel = page.getByTestId("voice-conversation-panel");
    return (await panel.count()) ? await panel.getAttribute("data-voice-phase") : "off";
  };
  const micPill = async () => {
    const pill = page.getByTestId("voice-mic-indicator");
    return (await pill.count()) ? (await pill.innerText()).trim() : null;
  };
  const focusedWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null);
  const shortcutStatus = () => page.evaluate(() => window.orvlet.getVoiceModeShortcutStatus());
  const keysSince = (since) =>
    (other?.events ?? []).filter((event) => (event.event === "keyDown" || event.event === "keyUp") && event.at >= since);

  /** One ⌥⌘; press, posted only while `expectedFront` is the frontmost app. */
  async function press(expectedFront, label) {
    if (SMOKE) {
      await page.keyboard.press("Meta+Alt+Semicolon");
      report.presses.push({ label, smoke: "renderer-level key event" });
      return Date.now();
    }
    const front = frontPid();
    assert.equal(front, expectedFront, `${label}: the expected app is not in front (front ${front})`);
    const started = Date.now();
    const result = spawnSync(fixtureBinary, ["press", String(expectedFront), SEMICOLON, MODIFIERS]);
    const line = result.stdout.toString().trim();
    report.presses.push({ label, exit: result.status, result: line ? JSON.parse(line) : null });
    assert.equal(result.status, 0, `${label}: press refused (${line || result.stderr})`);
    return started;
  }

  async function bringOrvletForward() {
    if (SMOKE) return;
    await app.evaluate(({ app: electronApp, BrowserWindow }) => {
      electronApp.focus({ steal: true });
      BrowserWindow.getAllWindows()[0]?.focus();
    });
    await until(() => frontPid() === electronPid, "Orvlet in front", 15_000);
  }

  // ── A task with a reply, so a task pane can run voice mode ─────────────────────────────────────
  const input = page.getByTestId("v4-composer-input");
  await input.fill("Row 968 voice hotkey acceptance task.");
  await input.press("Enter");
  await page.getByText("Ready for voice.").first().waitFor({ timeout: 60_000 });
  assert.equal(await phase(), "off");
  assert.equal((await shortcutStatus())?.registered, false, "the system-wide shortcut is off by default");
  report.checks.push("A task is open with a reply; voice mode is off; the system-wide shortcut is not registered by default");

  // ── A. In-app shortcut: ⌥⌘; posted as a real key event while Orvlet is in front ───────────────
  await bringOrvletForward();
  await press(electronPid, "in-app start");
  await until(async () => (await phase()) === "listening" || (await phase()) === "thinking", "voice mode started by the in-app shortcut");
  report.inAppPill = await micPill();
  await until(() => voiceTurns.length >= 1, "the first utterance reached the agent", 45_000);
  assert.equal(voiceTurns[0].transcript, TRANSCRIPTS[0]);
  await until(async () => (await phase()) === "thinking", "thinking while the reply is held");
  await page.screenshot({ path: join(output, "a-in-app-thinking.png") });
  await press(electronPid, "in-app stop");
  await until(async () => (await phase()) === "off", "voice mode stopped by the in-app shortcut");
  await until(async () => (await micPill()) === null, "the microphone pill is gone");
  releaseReplies();
  report.checks.push(
    `In-app ⌥⌘; (OS-level key, Orvlet in front, system-wide shortcut off) started voice mode (pill "${report.inAppPill}"), ` +
      `the recorded utterance reached the agent as "${TRANSCRIPTS[0]}", and a second press stopped it and closed the input`,
  );

  // ── B. Turn on "Voice mode from any app" in Settings → Voice ───────────────────────────────────
  await page.getByTestId("task-settings-button").click();
  const navs = await page
    .locator("[data-testid^='settings-section-nav-']")
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid")));
  await page.getByTestId(voiceNav(navs)).click();
  const globalSwitch = page.getByTestId("settings-voice-mode-global-shortcut");
  await globalSwitch.waitFor();
  assert.equal(await globalSwitch.getAttribute("aria-checked"), "false");
  await globalSwitch.click();
  await until(async () => (await shortcutStatus())?.registered === true, "the system-wide shortcut registered");
  report.statusOn = await shortcutStatus();
  await page.screenshot({ path: join(output, "b-settings-on.png") });
  await page.getByTestId("settings-back-button").click();
  await page.getByText("Ready for voice.").first().waitFor();
  report.checks.push(`Settings → Voice → "Voice mode from any app" turned on through the UI; Main reports ${JSON.stringify(report.statusOn)}`);

  if (SMOKE) {
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId(voiceNav(navs)).click();
    await globalSwitch.click();
    await until(async () => (await shortcutStatus())?.registered === false, "the system-wide shortcut unregistered");
    report.checks.push("Smoke: turned off again, Main reports it unregistered; other-app phases skipped");
    throw Object.assign(new Error("smoke-done"), { smokeDone: true });
  }

  // ── C. Pressed in another app ──────────────────────────────────────────────────────────────────
  other = { events: [] };
  other.child = spawn(fixtureBinary, ["other-app"], { stdio: ["pipe", "pipe", "pipe"] });
  let pending = "";
  other.child.stdout.on("data", (chunk) => {
    pending += chunk;
    let index;
    while ((index = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      try {
        other.events.push(JSON.parse(line));
      } catch {}
    }
  });
  const otherPid = other.child.pid;
  report.otherAppPid = otherPid;
  const bringOtherForward = async () => {
    await until(
      () => {
        if (frontPid() === otherPid) return true;
        other.child.stdin.write("activate\n");
        return false;
      },
      "the other app in front",
      15_000,
    );
  };
  await until(() => other.events.some((event) => event.event === "ready"), "the other app started");
  await bringOtherForward();
  assert.equal(await focusedWindow(), null, "no Orvlet window is focused while the other app is in front");
  const startedFromOther = await press(otherPid, "global start from another app");
  await until(() => frontPid() === electronPid, "Orvlet came to the front", 10_000);
  await until(async () => (await focusedWindow()) !== null, "an Orvlet window is focused");
  await until(async () => (await phase()) === "listening" || (await phase()) === "thinking", "voice mode started from another app");
  report.globalPill = await micPill();
  await until(() => voiceTurns.length >= 2, "the second utterance reached the agent", 45_000);
  assert.equal(voiceTurns[1].transcript, TRANSCRIPTS[1]);
  await until(async () => (await phase()) === "thinking", "thinking while the reply is held");
  await page.screenshot({ path: join(output, "c-global-thinking.png") });
  assert.deepEqual(keysSince(startedFromOther), [], "the other app never received the shortcut's key");
  report.checks.push(
    `With the fixture app in front (Orvlet not focused), ⌥⌘; at the HID tap brought Orvlet to the front and focused it, started voice mode ` +
      `(pill "${report.globalPill}"), the utterance reached the agent as "${TRANSCRIPTS[1]}"; the other app received no key event`,
  );

  await bringOtherForward();
  const stoppedFromOther = await press(otherPid, "global stop from another app");
  await until(async () => (await phase()) === "off", "voice mode stopped from another app");
  await until(async () => (await micPill()) === null, "the microphone pill is gone");
  await until(() => frontPid() === electronPid, "Orvlet came to the front again", 10_000);
  assert.deepEqual(keysSince(stoppedFromOther), [], "the other app never received the shortcut's key");
  releaseReplies();
  report.checks.push("Pressed again from the other app, it stopped voice mode (input closed) and brought Orvlet forward; the other app received no key");

  // ── D. System-wide shortcut on and Orvlet in front: one press toggles once ─────────────────────
  await bringOrvletForward();
  await press(electronPid, "global on, Orvlet in front: start");
  await until(async () => (await phase()) === "listening" || (await phase()) === "thinking", "voice mode started with Orvlet in front");
  await new Promise((r) => setTimeout(r, 1_500));
  assert.notEqual(await phase(), "off", "the press was not handled twice (in-app and system-wide)");
  await until(() => voiceTurns.length >= 3, "the third utterance reached the agent", 45_000);
  assert.equal(voiceTurns[2].transcript, TRANSCRIPTS[2]);
  await press(electronPid, "global on, Orvlet in front: stop");
  await until(async () => (await phase()) === "off", "voice mode stopped with Orvlet in front");
  releaseReplies();
  report.checks.push("With the system-wide shortcut on and Orvlet in front, each press toggled voice mode exactly once (no double handling)");

  // ── E. Turned off: the key goes back to the app in front ───────────────────────────────────────
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId(voiceNav(navs)).click();
  await globalSwitch.waitFor();
  await globalSwitch.click();
  await until(async () => (await shortcutStatus())?.registered === false, "the system-wide shortcut unregistered");
  report.statusOff = await shortcutStatus();
  await page.getByTestId("settings-back-button").click();
  await bringOtherForward();
  const afterOff = await press(otherPid, "after turning it off");
  const delivered = await until(
    () => keysSince(afterOff).find((event) => event.event === "keyDown" && event.keyCode === 41),
    "the other app received ⌥⌘;",
    5_000,
  );
  assert.deepEqual(delivered.modifiers, ["cmd", "alt"]);
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(frontPid(), otherPid, "Orvlet did not come forward");
  assert.equal(await phase(), "off", "voice mode did not start");
  assert.equal(voiceTurns.length, 3);
  report.checks.push(
    `Turned off in Settings, Main reports ${JSON.stringify(report.statusOff)}; ⌥⌘; in the other app reached that app (keyDown ; with cmd+alt), Orvlet stayed in the background and voice mode stayed off`,
  );

  // ── Nothing was spoken, no microphone, no renderer errors ──────────────────────────────────────
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(await page.evaluate(() => window.speechSynthesis?.speaking ?? false), false, "nothing is being spoken");
  assert.deepEqual(desktop.pageErrors, []);
  const logDir = join(home, ".orvlet", "v2", "logs");
  report.voiceLog = [];
  for (const name of (await readdir(logDir).catch(() => [])).sort()) {
    for (const line of (await readFile(join(logDir, name), "utf8")).split("\n")) {
      if (line.includes("[voice]") || line.includes("[voice-mode]")) report.voiceLog.push(line.trim().slice(0, 300));
    }
  }
  const allLogs = [...report.voiceLog, ...desktop.logs.join("").split("\n")];
  assert.ok(allLogs.some((line) => line.includes("test mode: conversations use scripted transcripts")), "Main logged the voice test mode");
  // The helper logs each session's source as "[voice] session <id> conversation (recording, test audio)" and
  // "[voice] conversation session <id> started …, input testAudio" (a microphone session says
  // "microphone" / "input default" or "input selected microphone").
  const sessionSources = allLogs.filter((line) => /\[voice\] session \S+ conversation \(/.test(line));
  const sessionStarts = allLogs.filter((line) => /\[voice\] conversation session \S+ started/.test(line));
  const startedIds = new Set(sessionStarts.map((line) => /conversation session (\S+) started/.exec(line)[1]));
  report.conversationSessions = startedIds.size;
  assert.equal(startedIds.size, voiceTurns.length, "one conversation session per voice mode start");
  assert.ok(sessionSources.length >= voiceTurns.length, "every session logged its source");
  assert.ok(
    sessionSources.every((line) => line.includes(", test audio)")),
    "sessions recorded the test file",
  );
  assert.ok(sessionStarts.every((line) => line.endsWith("input testAudio")), "every session read the test input");
  assert.equal(
    allLogs.some((line) => /microphone\)|input default|input selected microphone/.test(line)),
    false,
    "no session used the microphone",
  );
  report.checks.push("Replies were held until voice mode was off (nothing spoken); every session read the test recording and none used the microphone; no renderer errors");
  report.voiceTurns = voiceTurns;
} catch (error) {
  if (!error?.smokeDone) report.failures.push(error.stack || String(error));
  if (desktop && !error?.smokeDone) {
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.visibleText = (await desktop.page.locator("body").innerText().catch(() => "")).slice(0, 4_000);
  }
} finally {
  releaseReplies();
  if (other?.child) {
    other.child.stdin.write("quit\n");
    setTimeout(() => other.child.kill("SIGKILL"), 1_000).unref();
  }
  if (desktop) await desktop.close();
  model.close();
  report.otherAppEvents = other?.events ?? [];
  report.frontAppAfter = frontPid();
  report.voiceTurns ??= voiceTurns;
  report.smoke = SMOKE;
  report.passed = report.failures.length === 0;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks, failures: report.failures }, null, 2));
}
if (!report.passed) process.exitCode = 1;
