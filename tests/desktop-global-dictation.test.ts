// Run with: pnpm exec tsx --test tests/desktop-global-dictation.test.ts
// Dictate into any app (specs/global-transcription-hotkey.md): Main's global dictation with the real
// voice controller and a fake voice helper process (protocol version 2, scripted audio, never a
// device), and the delivery with a fake Computer Use helper client (preflight only, never a prompt).
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createVoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import { createVoiceController } from "../packages/desktop/src/main/voice/voiceController.ts";
import {
  createFrontmostDelivery,
  createGlobalDictation,
  createGlobalDictationShortcut,
  DEFAULT_GLOBAL_DICTATION_SHORTCUT,
} from "../packages/desktop/src/main/voice/globalDictation.ts";
import { typeIntoFrontmostWith } from "../packages/desktop/src/main/computerUse/computerUseFrontmostTyping.ts";
import { ComputerUseHelperError } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { isGlobalDictationTypingSuppressed, isVoiceTestAudioRequested } from "../packages/desktop/src/main/voice/voiceTestMode.ts";

const FAKE_HELPER = resolve(import.meta.dirname, "fixtures", "fake-voice-helper.mjs");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function voiceSetup(t: test.TestContext, script: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-global-dictation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const helper = join(dir, "orvlet-voice");
  await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HELPER}" "$@"\n`);
  await chmod(helper, 0o755);
  const log = join(dir, "helper.log");
  process.env.FAKE_VOICE_SCRIPT = JSON.stringify(script);
  process.env.FAKE_VOICE_LOG = log;
  t.after(() => {
    delete process.env.FAKE_VOICE_SCRIPT;
    delete process.env.FAKE_VOICE_LOG;
  });
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: helper,
    createHelper: (hooks) =>
      createVoiceHelperClient({ executablePath: helper, logger: { info() {}, warn() {} }, onEvent: hooks.onEvent, onExit: hooks.onExit }),
    readPreferences: async () => ({ language: "system", punctuation: true }),
    idleShutdownMs: 60_000,
    logger: { info() {}, warn() {} },
  });
  t.after(() => controller.dispose());
  const methods = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { method?: string }).method)
      .filter(Boolean);
  return { controller, methods };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out");
    await sleep(20);
  }
}

test("press, speak, press: the final text is delivered once; nothing heard delivers nothing", async (t) => {
  const { controller, methods } = await voiceSetup(t, {
    sessions: [
      { partials: ["meet at", "meet at noon"], final: "Meet at noon.", intervalMs: 20 },
      { partials: [], intervalMs: 20 },
    ],
  });
  const delivered: string[] = [];
  const notes: string[] = [];
  const dictation = createGlobalDictation({
    controller: async () => controller,
    deliver: async (text) => {
      delivered.push(text);
      return { typed: true, app: "TextEdit" };
    },
    notify: (body) => notes.push(body),
    logger: { info() {}, warn() {} },
  });
  await dictation.toggle();
  assert.equal(dictation.active(), true);
  await sleep(120);
  await dictation.toggle();
  await waitFor(() => delivered.length === 1);
  await dictation.settled();
  assert.deepEqual(delivered, ["Meet at noon."]);
  assert.deepEqual(notes, [], "typed text needs no notification");
  assert.equal(dictation.active(), false);

  await dictation.toggle();
  await sleep(60);
  await dictation.toggle();
  await waitFor(() => notes.length === 1);
  assert.deepEqual(notes, ["Nothing was heard."]);
  assert.equal(delivered.length, 1);
  const calls = await methods();
  assert.ok(!calls.includes("requestPermission"), "no permission is requested");
  assert.equal(calls.filter((method) => method === "start").length, 2);
});

test("a shortcut press during controller startup cannot start a second session", async () => {
  let starts = 0;
  let finishController: (() => void) | null = null;
  const controller = {
    async start() {
      starts += 1;
      return { ok: true, sessionId: "global-dictation-session" };
    },
    async stop() {
      return { ok: true };
    },
  } as never;
  const pendingController = new Promise<never>((resolve) => {
    finishController = () => resolve(controller);
  });
  const dictation = createGlobalDictation({
    controller: () => pendingController,
    deliver: async () => ({ typed: true, app: "TextEdit" }),
    notify() {},
    logger: { info() {}, warn() {} },
  });

  const firstPress = dictation.toggle();
  const secondPress = dictation.toggle();
  assert.equal(starts, 0, "the first press is still resolving the voice controller");
  const finish = finishController;
  assert.ok(finish);
  finish();
  await Promise.all([firstPress, secondPress]);

  assert.equal(starts, 1);
  assert.equal(dictation.active(), true);
});

test("a shortcut press is ignored until transcript delivery settles", async (t) => {
  const { controller, methods } = await voiceSetup(t, {
    sessions: [
      { partials: ["first"], final: "First.", intervalMs: 10 },
      { partials: ["second"], final: "Second.", intervalMs: 10 },
    ],
  });
  const delivered: string[] = [];
  let finishFirstDelivery: ((result: { typed: true; app: string }) => void) | null = null;
  const dictation = createGlobalDictation({
    controller: async () => controller,
    deliver: async (text) => {
      delivered.push(text);
      if (text === "First.") {
        return new Promise<{ typed: true; app: string }>((resolve) => {
          finishFirstDelivery = resolve;
        });
      }
      return { typed: true, app: "TextEdit" };
    },
    notify() {},
    logger: { info() {}, warn() {} },
  });

  await dictation.toggle();
  await sleep(80);
  await dictation.toggle();
  await waitFor(() => delivered.length === 1);

  await dictation.toggle();
  await sleep(40);
  assert.equal(dictation.active(), false);
  assert.equal((await methods()).filter((method) => method === "start").length, 1);

  const finish = finishFirstDelivery;
  assert.ok(finish, "the first transcript is waiting for delivery");
  finish({ typed: true, app: "TextEdit" });
  await dictation.settled();

  await dictation.toggle();
  assert.equal(dictation.active(), true);
  await sleep(80);
  await dictation.toggle();
  await waitFor(() => delivered.length === 2);
  await dictation.settled();
  assert.deepEqual(delivered, ["First.", "Second."]);
  assert.equal((await methods()).filter((method) => method === "start").length, 2);
});

test("without microphone access the shortcut only notifies; it never asks macOS", async (t) => {
  const { controller, methods } = await voiceSetup(t, { microphone: "notDetermined", sessions: [{ partials: ["x"] }] });
  const notes: string[] = [];
  const dictation = createGlobalDictation({
    controller: async () => controller,
    deliver: async () => assert.fail("nothing to deliver"),
    notify: (body) => notes.push(body),
    logger: { info() {}, warn() {} },
  });
  await dictation.toggle();
  assert.equal(dictation.active(), false);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /microphone/iu);
  const calls = await methods();
  assert.ok(!calls.includes("requestPermission"), "the macOS prompt is never requested from the shortcut");
  // The helper itself refuses to open audio without permission (specs/voice-input.md); no session ran.
  assert.ok(!calls.includes("stop"));
});

function fakeComputerUseHelper(state: {
  accessibility: boolean;
  front: { name: string; bundleId?: string; pid?: number };
  typeFails?: boolean;
  focus?: "editable" | "secure" | "none";
  revokeWhileTyping?: boolean;
  /** How `insertFocusedText` answers; `legacy` is a helper without the method. */
  insert?: "accessibility" | "keystrokes" | "unverified" | "secure_field" | "no_text_field" | "legacy";
}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      async request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        if (method === "permissions") return { accessibility: state.accessibility, screenRecording: false };
        if (method === "frontmostWindow") return { app: state.front, window: { windowId: 1 } };
        if (method === "focusedTextInput") return { state: state.focus ?? "editable", role: "AXTextArea" };
        if (method === "insertFocusedText") {
          const insert = state.insert ?? "accessibility";
          if (insert === "legacy") throw new ComputerUseHelperError("unknown_method", "Unknown method 'insertFocusedText'.");
          if (state.typeFails) throw new Error("Typing stopped because another app came to the front.");
          if (state.revokeWhileTyping) state.accessibility = false;
          if (insert === "accessibility" || insert === "keystrokes") return { inserted: true, method: insert, reason: null };
          return { inserted: false, method: "keystrokes", reason: insert };
        }
        if (method === "typeText") {
          if (state.typeFails) throw new Error("Typing stopped because another app came to the front.");
          if (state.revokeWhileTyping) state.accessibility = false;
          return { performed: "typeText" };
        }
        throw new Error(`unexpected ${method}`);
      },
      engine: () => null,
      isRunning: () => true,
      terminate: async () => {},
    } as never,
  };
}

test("delivery types into the app in front with Accessibility, and copies otherwise", async () => {
  const policy = {
    isOrvlet: (app: { bundleId?: string }) => app.bundleId === "dev.orvlet.app",
    isForbidden: (app: { bundleId?: string }) => app.bundleId === "com.1password.1password",
    logger: { warn() {} },
  };
  const copied: string[] = [];
  const deliver = (helper: ReturnType<typeof fakeComputerUseHelper>) =>
    createFrontmostDelivery({ type: (text, target) => typeIntoFrontmostWith(helper.client, text, policy, target), copy: (text) => copied.push(text) });

  const allowed = fakeComputerUseHelper({ accessibility: true, front: { name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 42 } });
  assert.deepEqual(await deliver(allowed)("Hello there.", null), { typed: true, app: "TextEdit" });
  assert.deepEqual(
    allowed.calls.map((call) => call.method),
    ["permissions", "frontmostWindow", "focusedTextInput", "insertFocusedText", "permissions"],
  );
  assert.deepEqual(allowed.calls.find((call) => call.method === "insertFocusedText"), {
    method: "insertFocusedText",
    params: { app: "pid:42", text: "Hello there." },
  });
  assert.ok(!allowed.calls.some((call) => call.method === "requestPermission"), "Accessibility is only preflighted");
  assert.deepEqual(copied, []);

  const noAccess = fakeComputerUseHelper({ accessibility: false, front: { name: "TextEdit", pid: 42 } });
  const result = await deliver(noAccess)("Copied instead.", null);
  assert.equal(result.typed, false);
  assert.equal((result as { code: string }).code, "accessibility_missing");
  assert.match((result as { reason: string }).reason, /copied\. Press ⌘V/u);
  assert.deepEqual(noAccess.calls.map((call) => call.method), ["permissions"]);

  const orvlet = fakeComputerUseHelper({ accessibility: true, front: { name: "Orvlet", bundleId: "dev.orvlet.app", pid: 7 } });
  assert.match(((await deliver(orvlet)("x", null)) as { reason: string }).reason, /Orvlet was in front/u);
  const secret = fakeComputerUseHelper({ accessibility: true, front: { name: "1Password", bundleId: "com.1password.1password", pid: 9 } });
  assert.match(((await deliver(secret)("x", null)) as { reason: string }).reason, /does not type into 1Password/u);
  assert.ok(!secret.calls.some((call) => call.method === "typeText" || call.method === "insertFocusedText"));
  const failing = fakeComputerUseHelper({ accessibility: true, front: { name: "Notes", pid: 5 }, typeFails: true });
  assert.equal((await deliver(failing)("y", null)).typed, false);
  assert.deepEqual(copied, ["Copied instead.", "x", "x", "y"]);

  const noHelper = createFrontmostDelivery({ type: null, copy: (text) => copied.push(text) });
  assert.equal((await noHelper("z", null)).typed, false);
});

test("nothing is typed without a focused text field, into a password field, or into another app than the one at the start", async () => {
  const policy = { isOrvlet: () => false, isForbidden: () => false, logger: { warn() {} } };
  const copied: string[] = [];
  const deliver = (helper: ReturnType<typeof fakeComputerUseHelper>) =>
    createFrontmostDelivery({ type: (text, target) => typeIntoFrontmostWith(helper.client, text, policy, target), copy: (text) => copied.push(text) });
  const front = { name: "Notes", bundleId: "com.apple.Notes", pid: 51 };

  // No text field selected (a list, a canvas): typed characters would act as shortcuts.
  const noField = fakeComputerUseHelper({ accessibility: true, front, focus: "none" });
  const none = await deliver(noField)("Delete the draft.", { pid: 51, name: "Notes" });
  assert.deepEqual(none, { typed: false, code: "no_text_field", reason: "Dictated text copied. Press ⌘V to paste. (No text field was selected in Notes.)" });
  assert.ok(!noField.calls.some((call) => call.method === "typeText" || call.method === "insertFocusedText"));

  // A password field is never typed into.
  const password = fakeComputerUseHelper({ accessibility: true, front, focus: "secure" });
  assert.deepEqual(await deliver(password)("hunter two", null), {
    typed: false,
    code: "secure_field",
    reason: "Dictated text copied. Orvlet does not type into password fields.",
  });
  assert.ok(!password.calls.some((call) => call.method === "typeText" || call.method === "insertFocusedText"));

  // The user switched apps while speaking: the text is not typed into the new one.
  const switched = fakeComputerUseHelper({ accessibility: true, front: { name: "Terminal", pid: 77 } });
  assert.deepEqual(await deliver(switched)("rm the build folder", { pid: 51, name: "Notes" }), {
    typed: false,
    code: "app_changed",
    reason: "Dictated text copied. Press ⌘V to paste. (Notes is no longer in front.)",
  });
  assert.ok(!switched.calls.some((call) => ["focusedTextInput", "insertFocusedText", "typeText"].includes(call.method)));

  // Accessibility turned off while typing: the keystrokes may have been dropped, so it is copied.
  const revoked = fakeComputerUseHelper({ accessibility: true, front, revokeWhileTyping: true });
  assert.deepEqual(await deliver(revoked)("Meet at noon.", { pid: 51, name: "Notes" }), {
    typed: false,
    code: "accessibility_revoked",
    reason: "Dictated text copied. Press ⌘V to paste. (Accessibility was turned off while typing, so the text may not have arrived.)",
  });

  // Line breaks never press Return in the app in front.
  const lines = fakeComputerUseHelper({ accessibility: true, front });
  assert.deepEqual(await deliver(lines)("First line.\nSecond line.\r\n", { pid: 51, name: "Notes" }), { typed: true, app: "Notes" });
  assert.equal(lines.calls.find((call) => call.method === "insertFocusedText")?.params.text, "First line. Second line.");

  assert.deepEqual(copied, ["Delete the draft.", "hunter two", "rm the build folder", "Meet at noon."]);
});

test("a partial delivery (Notes dropping the first typed chunk) is copied, and an older helper still types", async () => {
  const policy = { isOrvlet: () => false, isForbidden: () => false, logger: { warn() {} } };
  const copied: string[] = [];
  const deliver = (helper: ReturnType<typeof fakeComputerUseHelper>) =>
    createFrontmostDelivery({ type: (text, target) => typeIntoFrontmostWith(helper.client, text, policy, target), copy: (text) => copied.push(text) });
  const front = { name: "Notes", bundleId: "com.apple.Notes", pid: 51 };
  const target = { pid: 51, name: "Notes" };

  // The helper measured the note: not exactly the dictated text arrived. Never typed again on top.
  const partial = fakeComputerUseHelper({ accessibility: true, front, insert: "unverified" });
  assert.deepEqual(await deliver(partial)("Dictation into Notes works too.", target), {
    typed: false,
    code: "typing_unverified",
    reason: "Dictated text copied. Press ⌘V to paste if any of it is missing. (Orvlet could not confirm that all of it arrived in Notes.)",
  });
  assert.equal(partial.calls.filter((call) => call.method === "insertFocusedText").length, 1);
  assert.ok(!partial.calls.some((call) => call.method === "typeText"));

  // Keystrokes that the measurement confirmed count as typed.
  const keystrokes = fakeComputerUseHelper({ accessibility: true, front, insert: "keystrokes" });
  assert.deepEqual(await deliver(keystrokes)("Typed.", target), { typed: true, app: "Notes" });

  // The focus moved to a password field between the check and the insertion.
  const secure = fakeComputerUseHelper({ accessibility: true, front, insert: "secure_field" });
  assert.equal(((await deliver(secure)("hunter two", target)) as { code: string }).code, "secure_field");

  // A helper without insertFocusedText types as before.
  const legacy = fakeComputerUseHelper({ accessibility: true, front, insert: "legacy" });
  assert.deepEqual(await deliver(legacy)("Older helper.", target), { typed: true, app: "Notes" });
  assert.deepEqual(
    legacy.calls.map((call) => call.method),
    ["permissions", "frontmostWindow", "focusedTextInput", "insertFocusedText", "typeText", "permissions"],
  );

  assert.deepEqual(copied, ["Dictation into Notes works too.", "hunter two"]);
});

test("the app in front at the first press is the delivery target; Esc cancels only while listening", async (t) => {
  const { controller, methods } = await voiceSetup(t, {
    sessions: [
      { partials: ["send the report"], final: "Send the report.", intervalMs: 20 },
      { partials: ["never mind"], final: "Never mind.", intervalMs: 20 },
    ],
  });
  const deliveries: Array<{ text: string; target: unknown }> = [];
  const shortcut = { registered: 0, unregistered: 0, onCancel: null as null | (() => void) };
  const dictation = createGlobalDictation({
    controller: async () => controller,
    frontmostTarget: async () => ({ pid: 314, name: "Mail" }),
    deliver: async (text, target) => {
      deliveries.push({ text, target });
      return { typed: true, app: "Mail" };
    },
    cancelShortcut: {
      register(onCancel) {
        shortcut.registered += 1;
        shortcut.onCancel = onCancel;
        return true;
      },
      unregister() {
        shortcut.unregistered += 1;
        shortcut.onCancel = null;
      },
    },
    notify: () => assert.fail("nothing to report"),
    logger: { info() {}, warn() {} },
  });
  assert.equal(shortcut.registered, 0, "Esc is not taken until a dictation listens");
  await dictation.toggle();
  assert.equal(shortcut.registered, 1);
  await sleep(80);
  await dictation.toggle();
  await waitFor(() => deliveries.length === 1);
  await dictation.settled();
  assert.deepEqual(deliveries, [{ text: "Send the report.", target: { pid: 314, name: "Mail" } }]);
  assert.equal(shortcut.unregistered, 1, "Esc is released when the dictation stops");

  // Esc while listening: the recording is dropped and nothing is delivered.
  await dictation.toggle();
  assert.equal(dictation.active(), true);
  await sleep(60);
  shortcut.onCancel!();
  await waitFor(() => !dictation.active());
  await sleep(100);
  assert.equal(deliveries.length, 1);
  assert.equal(shortcut.unregistered, 2);
  assert.ok((await methods()).includes("cancel"), "the helper's session was cancelled");
});

test("a lost microphone ends the dictation with its message and delivers nothing", async (t) => {
  const { controller } = await voiceSetup(t, {
    sessions: [
      {
        partials: ["transfer the funds"],
        intervalMs: 20,
        ended: {
          reason: "error",
          afterMs: 120,
          error: { code: "audio_device_lost", message: "The microphone was disconnected or changed, so voice input stopped." },
        },
      },
    ],
  });
  const notes: string[] = [];
  const dictation = createGlobalDictation({
    controller: async () => controller,
    deliver: async () => assert.fail("a partial transcript is never delivered"),
    notify: (body) => notes.push(body),
    logger: { info() {}, warn() {} },
  });
  await dictation.toggle();
  await waitFor(() => notes.length === 1);
  assert.deepEqual(notes, ["The microphone was disconnected or changed, so voice input stopped."]);
  assert.equal(dictation.active(), false);
});

test("the shortcut registers only on macOS and only when turned on", () => {
  const registered: string[] = [];
  const globalShortcut = {
    register: (accelerator: string) => {
      registered.push(accelerator);
      return true;
    },
    unregister: () => {},
    isRegistered: () => false,
  };
  const dictation = { toggle: async () => {}, active: () => false, settled: async () => {} };
  const mac = createGlobalDictationShortcut({ platform: "darwin", globalShortcut: globalShortcut as never, dictation, logger: { info() {}, warn() {} } });
  mac.applySettings({ enabled: false });
  assert.deepEqual(registered, []);
  mac.applySettings({ enabled: true });
  assert.deepEqual(registered, [DEFAULT_GLOBAL_DICTATION_SHORTCUT]);
  const linux = createGlobalDictationShortcut({ platform: "linux", globalShortcut: globalShortcut as never, dictation, logger: { info() {}, warn() {} } });
  linux.applySettings({ enabled: true });
  assert.equal(registered.length, 1);
  assert.equal(linux.status().supported, false);
});

test("the shortcut status reports a registration conflict and is hidden while recording", () => {
  const globalShortcut = {
    register: () => false,
    unregister: () => {},
    isRegistered: () => false,
  };
  const dictation = { toggle: async () => {}, active: () => false, settled: async () => {} };
  const mac = createGlobalDictationShortcut({
    platform: "darwin",
    globalShortcut: globalShortcut as never,
    dictation,
    logger: { info() {}, warn() {} },
  });

  mac.applySettings({ enabled: true, shortcut: "CmdOrCtrl+Alt+Y" });
  assert.deepEqual(mac.status(), {
    supported: true,
    enabled: true,
    shortcut: "CmdOrCtrl+Alt+Y",
    registered: false,
    error: "in-use",
  });

  mac.setSuspended(true);
  assert.deepEqual(mac.status(), {
    supported: true,
    enabled: true,
    shortcut: "CmdOrCtrl+Alt+Y",
    registered: false,
    error: null,
  });
});

test("the voice test mode only copies, unless an unpackaged acceptance run opts into typing", () => {
  const audio = { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/dictation.wav" };
  // Without test audio there is no test mode: typing follows the normal delivery policy.
  assert.equal(isVoiceTestAudioRequested({ isPackaged: false, env: {} }), false);
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: false, env: {} }), false);
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: false, env: { ORVLET_VOICE_TEST_DICTATION_TYPING: "1" } }), false);
  // Test audio: copy only, until the run says it wants to prove typing.
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: false, env: audio }), true);
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: false, env: { ...audio, ORVLET_VOICE_TEST_DICTATION_TYPING: "yes" } }), true);
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: false, env: { ...audio, ORVLET_VOICE_TEST_DICTATION_TYPING: "1" } }), false);
  // A packaged app ignores both switches: no test audio, so nothing to suppress.
  assert.equal(isVoiceTestAudioRequested({ isPackaged: true, env: { ...audio, ORVLET_VOICE_TEST_DICTATION_TYPING: "1" } }), false);
  assert.equal(isGlobalDictationTypingSuppressed({ isPackaged: true, env: audio }), false);
});
