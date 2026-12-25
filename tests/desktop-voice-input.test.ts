// Voice input in Electron Main and the shared contracts (specs/voice-input.md): IPC schemas,
// settings defaults, the session controller's ownership and stale-session rules with a fake
// helper, the helper client's line protocol, test-mode gating, and (when the helper is built and
// `say` exists) the real helper recognizing a generated audio file. The microphone is never used.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import {
  cleanDictationText,
  describeEngineVoiceId,
  removeFalseStarts,
  engineSpeechRequestSchema,
  getDefaultShortcutBindings,
  removeFillerWords,
  resolveVoicePreferences,
  VOICE_HELPER_PROTOCOL_VERSION,
  voiceEventSchema,
  voiceInstallLanguageRequestSchema,
  voiceLanguageTagSchema,
  voicePermissionKindSchema,
  voiceHelperEventSchema,
  voiceHelperStartResultSchema,
  voiceSessionRequestSchema,
  voiceStatusRequestSchema,
  type VoiceEvent,
  type VoiceHelperEvent,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import {
  createVoiceHelperClient,
  type VoiceHelperClient,
} from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import {
  createVoiceController,
  resolveVoiceTestMode,
  type VoiceSessionOwner,
} from "../packages/desktop/src/main/voice/voiceController.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  VOICE_HELPER_TEST_TIMEOUT_MS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
  withinMs,
} from "./support/voice-helper-harness.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const SESSION_2 = "22222222-2222-4222-8222-222222222222";
const FAKE_HELPER = join(import.meta.dirname, "fixtures", "fake-voice-helper.mjs");

// ── Contracts ──

test("voice IPC schemas accept valid payloads and reject the rest", () => {
  assert.equal(voiceSessionRequestSchema.safeParse({ sessionId: SESSION }).success, true);
  assert.equal(voiceSessionRequestSchema.safeParse({ sessionId: "abc" }).success, false);
  assert.equal(
    voiceSessionRequestSchema.safeParse({ sessionId: SESSION, extra: 1 }).success,
    false,
  );
  assert.equal(voicePermissionKindSchema.safeParse("microphone").success, true);
  assert.equal(voicePermissionKindSchema.safeParse("camera").success, false);
  assert.equal(voiceStatusRequestSchema.safeParse(undefined).success, true);
  assert.equal(voiceStatusRequestSchema.safeParse({ language: "en-US" }).success, true);
  assert.equal(voiceStatusRequestSchema.safeParse({ language: "en US" }).success, false);
  assert.equal(
    voiceInstallLanguageRequestSchema.safeParse({ language: "zh-Hans-CN" }).success,
    true,
  );
  assert.equal(voiceInstallLanguageRequestSchema.safeParse({ language: "../x" }).success, false);
  assert.equal(voiceLanguageTagSchema.safeParse("system").success, true);
  assert.equal(
    voiceEventSchema.safeParse({ sessionId: SESSION, type: "transcript", text: "hi", final: false })
      .success,
    true,
  );
  assert.equal(
    voiceEventSchema.safeParse({
      sessionId: SESSION,
      type: "transcript",
      text: "x".repeat(20_001),
      final: false,
    }).success,
    false,
  );
  assert.equal(
    voiceEventSchema.safeParse({ sessionId: SESSION, type: "ended", reason: "stopped", text: "" })
      .success,
    true,
  );
  assert.equal(
    voiceEventSchema.safeParse({ sessionId: SESSION, type: "ended", reason: "exploded", text: "" })
      .success,
    false,
  );
});

test("voice settings default to the system language with punctuation, and bad values fall back", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.voiceLanguage, "system");
  assert.equal(defaults.voiceInsertPunctuation, true);
  assert.equal(appSettingsSchema.parse({ voiceLanguage: "not a tag!" }).voiceLanguage, "system");
  assert.equal(appSettingsSchema.parse({ voiceLanguage: "de-DE" }).voiceLanguage, "de-DE");
});

test("voice preferences resolve language, punctuation, shortcuts, dictionary, and microphone choice", () => {
  const defaults = resolveVoicePreferences({});
  assert.deepEqual(defaults, {
    language: "system",
    punctuation: true,
    engine: "onDevice",
    toggleBindings: [...getDefaultShortcutBindings("toggleDictation")],
    pushToTalkBindings: [...getDefaultShortcutBindings("pushToTalkDictation")],
    conversationApprovals: false,
    wakeWord: false,
    customVocabulary: [],
    selectedMicrophone: undefined,
    removeFillerWords: true,
    voiceProcessingEnabled: false,
  });
  assert.equal(resolveVoicePreferences({ voiceRemoveFillerWords: false }).removeFillerWords, false);
  const custom = resolveVoicePreferences({
    voiceLanguage: "fr-FR",
    voiceInsertPunctuation: false,
    voiceCustomVocabulary: ["Orvlet", "Kubernetes"],
    selectedMicrophone: "usb-mic-1",
    shortcutBindings: { toggleDictation: ["CmdOrCtrl+Alt+d"], pushToTalkDictation: [] },
  });
  assert.equal(custom.language, "fr-FR");
  assert.equal(custom.punctuation, false);
  assert.deepEqual(custom.customVocabulary, ["Orvlet", "Kubernetes"]);
  assert.equal(custom.selectedMicrophone, "usb-mic-1");
  assert.deepEqual(custom.toggleBindings, ["CmdOrCtrl+Alt+d"]);
  assert.deepEqual(custom.pushToTalkBindings, []);
  assert.equal(
    resolveVoicePreferences({ voiceDictationEngine: "orvletEngine" }).engine,
    "orvletEngine",
  );
  assert.equal(resolveVoicePreferences({ voiceDictationEngine: "cloud" }).engine, "onDevice");
});

test("engine dictation and Read aloud settings drop unknown values", () => {
  assert.equal(appSettingsSchema.parse({}).voiceDictationEngine, undefined);
  assert.equal(
    appSettingsSchema.parse({ voiceDictationEngine: "orvletEngine" }).voiceDictationEngine,
    "orvletEngine",
  );
  assert.equal(
    appSettingsSchema.parse({ voiceDictationEngine: "cloud" }).voiceDictationEngine,
    undefined,
  );
  assert.equal(
    appSettingsSchema.parse({ readAloudEngineVoice: "" }).readAloudEngineVoice,
    undefined,
  );
  assert.equal(
    appSettingsSchema.parse({ readAloudEngineVoice: "com.apple.voice.compact.en-US.Samantha" })
      .readAloudEngineVoice,
    "com.apple.voice.compact.en-US.Samantha",
  );
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v" }).success, true);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: " ", voice: "v" }).success, false);
  assert.equal(
    engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", speed: 3 }).success,
    false,
  );
  assert.equal(
    engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", extra: 1 }).success,
    false,
  );
});

test("test mode is ignored by a packaged app and needs an absolute readable file", async () => {
  const readable = async () => true;
  assert.deepEqual(
    await resolveVoiceTestMode({
      isPackaged: true,
      env: { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/a.aiff", ORVLET_VOICE_TEST_MICROPHONE: "denied" },
      fileReadable: readable,
    }),
    { testAudioFile: null, testMicrophone: null, testTranscripts: null },
  );
  assert.deepEqual(
    await resolveVoiceTestMode({
      isPackaged: false,
      env: { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/a.aiff", ORVLET_VOICE_TEST_MICROPHONE: "denied" },
      fileReadable: readable,
    }),
    { testAudioFile: "/tmp/a.aiff", testMicrophone: "denied", testTranscripts: null },
  );
  assert.deepEqual(
    await resolveVoiceTestMode({
      isPackaged: false,
      env: {
        ORVLET_VOICE_TEST_AUDIO_FILE: "relative.aiff",
        ORVLET_VOICE_TEST_MICROPHONE: "granted",
      },
      fileReadable: readable,
    }),
    { testAudioFile: null, testMicrophone: null, testTranscripts: null },
  );
});

// ── Controller with a fake helper ──

interface FakeHelper extends VoiceHelperClient {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  emit(event: VoiceHelperEvent): void;
  exit(): void;
}

function fakeHelperFactory(
  respond: (method: string, params: Record<string, unknown>, helper: FakeHelper) => unknown,
) {
  let created: FakeHelper | null = null;
  const factory = (hooks: {
    onEvent(event: VoiceHelperEvent): void;
    onExit(): void;
  }): VoiceHelperClient => {
    const helper: FakeHelper = {
      calls: [],
      emit: (event) => hooks.onEvent(event),
      exit: () => hooks.onExit(),
      async request(method, params) {
        helper.calls.push({ method, params });
        const result = respond(method, params, helper);
        if (result instanceof Error) throw result;
        return await result;
      },
      engine: () => "speechAnalyzer",
      isRunning: () => true,
      async terminate() {},
    };
    created = helper;
    return helper;
  };
  return { factory, helper: () => created };
}

const statusResult = {
  engine: "speechAnalyzer",
  microphone: "granted",
  speechRecognition: "notRequired",
  language: { requested: "system", resolved: "en-US", availability: "installed" },
  punctuationSupported: true,
};

function owner(id: number): VoiceSessionOwner & { events: VoiceEvent[] } {
  const events: VoiceEvent[] = [];
  return { id, events, send: (event) => events.push(event) };
}

function controllerWith(
  respond: (method: string, params: Record<string, unknown>, helper: FakeHelper) => unknown,
  extra: Partial<Parameters<typeof createVoiceController>[0]> = {},
) {
  const ids = [SESSION, SESSION_2];
  const fake = fakeHelperFactory(respond);
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "system", punctuation: true }),
    createSessionId: () => ids.shift() ?? "33333333-3333-4333-8333-333333333333",
    idleShutdownMs: 60_000,
    logger: { info() {}, warn() {} },
    ...extra,
  });
  return { controller, helper: fake.helper };
}

test("the controller reports unsupported platforms without starting a helper", async () => {
  const fake = fakeHelperFactory(() => statusResult);
  const linux = createVoiceController({
    platform: "linux",
    darwinMajorVersion: 0,
    helperPath: null,
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "system", punctuation: true }),
    logger: { info() {}, warn() {} },
  });
  const status = await linux.getStatus();
  assert.equal(status.supported, false);
  assert.equal(status.unsupportedReason, "platform");
  assert.equal(fake.helper(), null);
  assert.equal((await linux.start(owner(1))).ok, false);

  const missing = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: null,
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "system", punctuation: true }),
    logger: { info() {}, warn() {} },
  });
  assert.equal((await missing.getStatus()).unsupportedReason, "helper-missing");
  const old = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 22,
    helperPath: "/x",
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "system", punctuation: true }),
    logger: { info() {}, warn() {} },
  });
  assert.equal((await old.getStatus()).unsupportedReason, "os-version");
});

test("a session belongs to the window that started it and routes only its events", async () => {
  const { controller, helper } = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : {},
  );
  const a = owner(1);
  const b = owner(2);
  const started = await controller.start(a);
  assert.deepEqual(started, { ok: true, sessionId: SESSION, resolvedLanguage: "en-US" });
  assert.deepEqual(helper()?.calls[0], {
    method: "start",
    params: { session: SESSION, language: "system", punctuation: true },
  });
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "hello",
    final: false,
  });
  helper()?.emit({
    type: "event",
    session: "other",
    event: "transcript",
    text: "stray",
    final: false,
  });
  assert.deepEqual(a.events, [
    { sessionId: SESSION, type: "transcript", text: "hello", final: false },
  ]);
  assert.equal(b.events.length, 0);

  // Another window cannot stop or cancel it, and a stale id is refused.
  assert.deepEqual((await controller.stop(b, SESSION)).ok, false);
  assert.deepEqual((await controller.cancel(a, SESSION_2)).ok, false);
  assert.equal(
    helper()?.calls.some((call) => call.method === "stop" || call.method === "cancel"),
    false,
  );

  const stopPromise = controller.stop(a, SESSION);
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "hello there",
    final: true,
  });
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "ended",
    reason: "stopped",
    text: "hello there",
  });
  assert.deepEqual(await stopPromise, { ok: true });
  assert.deepEqual(a.events.at(-1), {
    sessionId: SESSION,
    type: "ended",
    reason: "stopped",
    text: "hello there",
  });
  // Events after the end are dropped.
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "late",
    final: false,
  });
  assert.equal(
    a.events.filter((event) => event.type === "transcript" && event.text === "late").length,
    0,
  );
});

test("the owner receives source word ranges mapped to filler-cleaned transcript text", async () => {
  const { controller, helper } = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : {},
  );
  const first = owner(1);
  await controller.start(first);
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "Um, deploy now",
    words: [
      { text: "Um,", start: 0.1, end: 0.2 },
      { text: "deploy", start: 0.21, end: 0.55 },
      { text: "now", start: 0.56, end: 0.8 },
    ],
    final: true,
  });
  assert.deepEqual(first.events, [
    {
      sessionId: SESSION,
      type: "transcript",
      text: "Deploy now",
      final: true,
      words: [
        { text: "Deploy", start: 0.21, end: 0.55 },
        { text: "now", start: 0.56, end: 0.8 },
      ],
    },
  ]);
  await controller.dispose();
});

test("a fake helper child process carries nonempty word timing through Main", async (t) => {
  const fakeVoiceScript = JSON.stringify({
    sessions: [
      {
        partials: ["東京大学に行く"],
        partialWords: [[
          { text: "東京", start: 0.1, end: 0.3 },
          { text: "大学", start: 0.31, end: 0.5 },
          { text: "に", start: 0.51, end: 0.58 },
          { text: "行く", start: 0.59, end: 0.8 },
        ]],
        intervalMs: 5,
      },
    ],
  });
  const events: VoiceEvent[] = [];
  let resolveTranscript!: (event: VoiceEvent) => void;
  const transcriptReceived = new Promise<VoiceEvent>((resolve) => {
    resolveTranscript = resolve;
  });
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: FAKE_HELPER,
    createHelper: (hooks) =>
      createVoiceHelperClient({
        executablePath: process.execPath,
        spawnProcess: (executablePath, args) =>
          spawn(executablePath, [FAKE_HELPER, ...args], {
            env: { ...process.env, FAKE_VOICE_SCRIPT: fakeVoiceScript, FAKE_VOICE_LOG: "" },
          }),
        logger: { info() {}, warn() {} },
        onEvent: hooks.onEvent,
        onExit: hooks.onExit,
      }),
    readPreferences: async () => ({ language: "system", punctuation: true }),
    createSessionId: () => SESSION,
    idleShutdownMs: 60_000,
    logger: { info() {}, warn() {} },
  });
  t.after(() => controller.dispose());
  const dictationOwner: VoiceSessionOwner = {
    id: 41,
    send(event) {
      events.push(event);
      if (event.type === "transcript") resolveTranscript(event);
    },
  };

  assert.equal((await controller.start(dictationOwner)).ok, true);
  const transcript = await withinMs(transcriptReceived, 5_000, "fake helper transcript with word timing");
  assert.deepEqual(transcript, {
    sessionId: SESSION,
    type: "transcript",
    text: "東京大学に行く",
    final: false,
    words: [
      { text: "東京", start: 0.1, end: 0.3 },
      { text: "大学", start: 0.31, end: 0.5 },
      { text: "に", start: 0.51, end: 0.58 },
      { text: "行く", start: 0.59, end: 0.8 },
    ],
  });
  assert.equal(events.length, 1);
});

test("a new start supersedes the running session and tells its owner", async () => {
  const { controller, helper } = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : {},
  );
  const a = owner(1);
  const b = owner(2);
  await controller.start(a);
  const second = await controller.start(b);
  assert.equal(second.ok, true);
  assert.deepEqual(a.events.at(-1), {
    sessionId: SESSION,
    type: "ended",
    reason: "superseded",
    text: "",
  });
  assert.deepEqual(
    helper()?.calls.map((call) => call.method),
    ["start", "cancel", "start"],
  );
  // The superseded helper session's own `ended` is not forwarded to anyone.
  helper()?.emit({
    type: "event",
    session: SESSION,
    event: "ended",
    reason: "cancelled",
    text: "",
  });
  assert.equal(a.events.length, 1);
  assert.equal(b.events.length, 0);
});

test("a closed owner window cancels its session; a helper crash ends it with an error", async () => {
  const { controller, helper } = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : {},
  );
  const a = owner(7);
  await controller.start(a);
  controller.ownerGone(99);
  assert.equal(helper()?.calls.at(-1)?.method, "start");
  controller.ownerGone(7);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(helper()?.calls.at(-1), { method: "cancel", params: { session: SESSION } });

  const b = owner(8);
  await controller.start(b);
  helper()?.exit();
  const last = b.events.at(-1);
  assert.equal(last?.type, "ended");
  assert.equal(last?.type === "ended" ? last.reason : null, "error");
});

test("start failures are returned, and a helper error during stop ends the session", async () => {
  const { controller } = controllerWith((method) =>
    method === "start"
      ? Object.assign(new Error("no mic"), { code: "microphone_permission_missing" })
      : {},
  );
  const result = await controller.start(owner(1));
  assert.equal(result.ok, false);

  const failing = controllerWith((method) => {
    if (method === "start") return { resolvedLanguage: "en-US" };
    if (method === "stop") return new Error("boom");
    return {};
  });
  const a = owner(3);
  await failing.controller.start(a);
  const stopped = await failing.controller.stop(a, SESSION);
  assert.equal(stopped.ok, false);
  assert.equal(a.events.at(-1)?.type, "ended");
});

test("test mode feeds the audio file, never needs the microphone and never prompts", async () => {
  const { controller, helper } = controllerWith(
    (method) =>
      method === "start" ? { resolvedLanguage: "en-US" } : method === "status" ? statusResult : {},
    { testAudioFile: "/tmp/voice.aiff" },
  );
  const status = await controller.getStatus();
  assert.equal(status.inputSource, "testAudio");
  await controller.requestPermission("microphone");
  assert.equal(
    helper()?.calls.some((call) => call.method === "requestPermission"),
    false,
  );
  await controller.start(owner(1));
  assert.equal(helper()?.calls.at(-1)?.params.audioFile, "/tmp/voice.aiff");

  const denied = controllerWith(
    (method) => (method === "status" ? statusResult : { resolvedLanguage: "en-US" }),
    {
      testMicrophone: "denied",
    },
  );
  assert.equal((await denied.controller.getStatus()).microphone, "denied");
  const refused = await denied.controller.start(owner(1));
  assert.equal(refused.ok === false ? refused.code : null, "microphone_permission_missing");
  await denied.controller.requestPermission("microphone");
  assert.equal(
    denied
      .helper()
      ?.calls.some((call) => call.method === "requestPermission" || call.method === "start"),
    false,
  );
});

test("permission prompts go to the helper only on request, outside test mode", async () => {
  const { controller, helper } = controllerWith((method) =>
    method === "status"
      ? statusResult
      : method === "requestPermission"
        ? { status: "granted" }
        : {},
  );
  await controller.getStatus();
  assert.equal(
    helper()?.calls.some((call) => call.method === "requestPermission"),
    false,
  );
  await controller.requestPermission("microphone");
  assert.deepEqual(helper()?.calls.find((call) => call.method === "requestPermission")?.params, {
    kind: "microphone",
  });
});

// ── Helper client with a fake process ──

function fakeProcess() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill() {
      child.exitCode = 0;
      child.emit("exit", 0);
      return true;
    },
  });
  return child as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough;
    stdout: PassThrough;
  };
}

test("the helper client parses ready, responses and events, and refuses another protocol", async () => {
  const child = fakeProcess();
  const events: VoiceHelperEvent[] = [];
  const client = createVoiceHelperClient({
    executablePath: "/fake",
    logger: { info() {}, warn() {} },
    onEvent: (event) => events.push(event),
    spawnProcess: () => child,
  });
  const lines: string[] = [];
  child.stdin.on("data", (chunk: Buffer) =>
    lines.push(...chunk.toString("utf8").trim().split("\n")),
  );
  const pending = client.request("status", { language: "system" });
  child.stdout.write(
    `{"type":"ready","protocolVersion":${VOICE_HELPER_PROTOCOL_VERSION},"engine":"speechAnalyzer","testAudio":false}\n`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.engine(), "speechAnalyzer");
  const request = JSON.parse(lines[0] ?? "{}") as { id: number; method: string };
  assert.equal(request.method, "status");
  child.stdout.write(
    `{"type":"event","session":"s","event":"transcript","text":"hi","words":[{"text":"hi","start":0.1,"end":0.2}],"final":false}\n{"type":"response","id":${request.id},"ok":true,"result":{"x":1}}\n`,
  );
  assert.deepEqual(await pending, { x: 1 });
  assert.deepEqual(events, [
    {
      type: "event",
      session: "s",
      event: "transcript",
      text: "hi",
      words: [{ text: "hi", start: 0.1, end: 0.2 }],
      final: false,
    },
  ]);

  const failing = client.request("stop", { session: "s" });
  await new Promise((resolve) => setImmediate(resolve));
  const second = JSON.parse(lines[1] ?? "{}") as { id: number };
  child.stdout.write(
    `{"type":"response","id":${second.id},"ok":false,"error":{"code":"no_session","message":"none"}}\n`,
  );
  await assert.rejects(failing, (error: Error & { code?: string }) => error.code === "no_session");

  const other = fakeProcess();
  const mismatched = createVoiceHelperClient({
    executablePath: "/fake",
    logger: { info() {}, warn() {} },
    onEvent: () => undefined,
    spawnProcess: () => other,
  });
  const refused = mismatched.request("status", {});
  // A stale protocol-1 binary (it has no conversation mode, dictionary or device params) is refused.
  other.stdout.write('{"type":"ready","protocolVersion":1,"engine":"speechAnalyzer"}\n');
  await assert.rejects(
    refused,
    (error: Error & { code?: string }) => error.code === "helper_unavailable",
  );
});

// ── Engine mode: record, then transcribe with the Orvlet Engine (specs/voice-input.md) ──

const WAV_BASE64 = Buffer.from("RIFF fake wav").toString("base64");

function recordingController(
  transcribe: (
    audio: Uint8Array,
    language: string | undefined,
    signal: AbortSignal,
  ) => Promise<string>,
  stopEvent: (helper: FakeHelper, session: string) => void = (helper, session) =>
    helper.emit({
      type: "event",
      session,
      event: "ended",
      reason: "stopped",
      text: "",
      audio: WAV_BASE64,
    }),
) {
  return controllerWith(
    (method, params, helper) => {
      if (method === "start") return { resolvedLanguage: "en-US" };
      if (method === "stop") {
        stopEvent(helper, String(params.session));
        return { text: "" };
      }
      if (method === "cancel") {
        helper.emit({
          type: "event",
          session: String(params.session),
          event: "ended",
          reason: "cancelled",
          text: "",
        });
        return {};
      }
      return {};
    },
    {
      readPreferences: async () => ({
        language: "system",
        punctuation: true,
        engine: "orvletEngine",
      }),
      transcribe,
    },
  );
}

test("engine mode records, sends the recording to the engine and delivers its text to the owner only", async () => {
  const calls: Array<{ audio: string; language: string | undefined }> = [];
  const { controller, helper } = recordingController(async (audio, language) => {
    calls.push({ audio: Buffer.from(audio).toString("utf8"), language });
    return "hello from the engine";
  });
  const first = owner(1);
  const started = await controller.start(first);
  assert.equal(started.ok, true);
  const startCall = helper()!.calls.find((call) => call.method === "start")!;
  assert.equal(startCall.params.mode, "record");
  // Live transcript events from the helper are ignored in record mode.
  helper()!.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "partial",
    final: false,
  });
  assert.deepEqual(first.events, []);
  assert.deepEqual(await controller.stop(owner(2), SESSION), {
    ok: false,
    code: "no_session",
    message: "That dictation session is not running.",
  });
  assert.deepEqual(await controller.stop(first, SESSION), { ok: true });
  assert.deepEqual(calls, [{ audio: "RIFF fake wav", language: "en-US" }]);
  assert.deepEqual(first.events, [
    { sessionId: SESSION, type: "transcript", text: "hello from the engine", final: true },
    { sessionId: SESSION, type: "ended", reason: "stopped", text: "hello from the engine" },
  ]);
});

test("engine mode reports a failed transcription and a recording without audio as errors", async () => {
  const failing = recordingController(async () => {
    throw new Error("The on-device speech model for xx is not installed on this Mac.");
  });
  const first = owner(1);
  await failing.controller.start(first);
  await failing.controller.stop(first, SESSION);
  assert.deepEqual(first.events, [
    {
      sessionId: SESSION,
      type: "ended",
      reason: "error",
      text: "",
      error: {
        code: "transcription_failed",
        message: "The on-device speech model for xx is not installed on this Mac.",
      },
    },
  ]);

  const silent = recordingController(
    async () => "never",
    (helper, session) =>
      helper.emit({ type: "event", session, event: "ended", reason: "stopped", text: "" }),
  );
  const second = owner(2);
  await silent.controller.start(second);
  await silent.controller.stop(second, SESSION);
  assert.equal(second.events.at(-1)?.type, "ended");
  assert.deepEqual((second.events.at(-1) as { error?: unknown }).error, {
    code: "transcription_failed",
    message: "No audio was recorded.",
  });
});

test("cancel during engine transcription drops the result; a build without the engine refuses engine mode", async () => {
  let aborted = false;
  const { controller } = recordingController(
    (_audio, _language, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  );
  const first = owner(1);
  await controller.start(first);
  const stopping = controller.stop(first, SESSION);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await controller.cancel(first, SESSION), { ok: true });
  assert.deepEqual(await stopping, { ok: true });
  assert.equal(aborted, true);
  assert.deepEqual(first.events, [
    { sessionId: SESSION, type: "ended", reason: "cancelled", text: "" },
  ]);

  const { controller: noEngine } = controllerWith(() => ({ resolvedLanguage: "en-US" }), {
    readPreferences: async () => ({
      language: "system",
      punctuation: true,
      engine: "orvletEngine",
    }),
  });
  const refused = await noEngine.start(owner(3));
  assert.equal(refused.ok, false);
  assert.equal((refused as { code: string }).code, "not_supported");
});

test("a helper ended event carries a bounded base64 recording", () => {
  const base = { type: "event", session: "s", event: "ended", reason: "stopped", text: "" };
  assert.equal(voiceHelperEventSchema.safeParse({ ...base, audio: WAV_BASE64 }).success, true);
  assert.equal(voiceHelperEventSchema.safeParse({ ...base, audio: "not base64!" }).success, false);
});

// ── Dictionary, microphone, recent dictations and filler words (specs/voice-input.md) ──

test("filler words are removed as whole words only, and text without one is never changed", () => {
  const cases: Array<[string, string]> = [
    // Removed, with only their comma, their own trailing punctuation and one space.
    ["Um, so I went home.", "So I went home."],
    ["Um, I think so", "I think so"],
    ["call um the function", "call the function"],
    ["I think, um, we should go.", "I think, we should go."],
    ["ok, um, fine", "ok, fine"],
    ["I uh think so", "I think so"],
    ["It was uh.", "It was."],
    ["Wait, um. No.", "Wait. No."],
    ["wait... um... okay", "wait... okay"],
    ["what?  um", "what?"],
    ["Hmm, interesting. Um what now?", "Interesting. What now?"],
    ["Line one\nUm, line two", "Line one\nLine two"],
    ["Erm, Kubernetes is up", "Kubernetes is up"],
    ["uhhh okay", "okay"],
    ["uh 5 items", "5 items"],
    ["Uh.", ""],
    ["Hmm.", ""],
    ["um", ""],
    ["Um", ""],
    ["Hmm, hmm, hmm", ""],
    // Mixed-case and lower-case words after a filler are never recapitalized.
    ["Um, iPhone sales", "iPhone sales"],
    ["um, npm install", "npm install"],
    ["So. Uh, macOS is", "So. macOS is"],
    // Not fillers: parts of larger tokens, acronyms, and real words.
    ["open um.js please", "open um.js please"],
    ["set uh.length", "set uh.length"],
    ["rename foo_um to bar", "rename foo_um to bar"],
    ["path /usr/um/bin", "path /usr/um/bin"],
    ["uh-huh yes", "uh-huh yes"],
    ["UM is a university", "UM is a university"],
    ["umbrella and huh", "umbrella and huh"],
    ["umbrella huh uhuru", "umbrella huh uhuru"],
    ["5 mm of rain, like, so much", "5 mm of rain, like, so much"],
    // No filler: the text is returned exactly as it came.
    [".NET framework is great", ".NET framework is great"],
    ["...and then", "...and then"],
    ["a  b", "a  b"],
    ["x , y", "x , y"],
    ["?", "?"],
    ["the value is 3 :)", "the value is 3 :)"],
    ["use ::std", "use ::std"],
    ["ratio 1:, 2", "ratio 1:, 2"],
    ["enable --verbose", "enable --verbose"],
    ["line one\n  indented code", "line one\n  indented code"],
    ["e.g.: this", "e.g.: this"],
    ["items: , next", "items: , next"],
    ["fix bug\n\n  - item", "fix bug\n\n  - item"],
    ["  leading spaces", "  leading spaces"],
    ["Hello there", "Hello there"],
    ["", ""],
  ];
  for (const [input, expected] of cases)
    assert.equal(removeFillerWords(input), expected, JSON.stringify(input));
});

test("start sends the dictionary and the chosen microphone; a test audio file never gets a device", async () => {
  const vocabulary = Array.from({ length: 150 }, (_, index) => `term${index}`);
  const { controller, helper } = controllerWith(
    (method) =>
      method === "start"
        ? { resolvedLanguage: "en-US", input: "default", vocabularyTerms: 100 }
        : {},
    {
      readPreferences: async () => ({
        language: "en-US",
        punctuation: true,
        vocabulary,
        inputDevice: "AppleUSBAudioEngine:1",
      }),
    },
  );
  assert.equal((await controller.start(owner(1))).ok, true);
  const params = helper()!.calls.find((call) => call.method === "start")!.params;
  assert.equal(params.inputDevice, "AppleUSBAudioEngine:1");
  assert.deepEqual(params.vocabulary, vocabulary.slice(0, 100));
  assert.equal(params.audioFile, undefined);

  // Conversations and the wake word get the same dictionary.
  const conversation = controllerWith(
    (method) => (method === "start" ? { resolvedLanguage: "en-US" } : {}),
    {
      readPreferences: async () => ({
        language: "en-US",
        punctuation: true,
        vocabulary: ["Orvlet", "Kubernetes"],
      }),
    },
  );
  const talker = { ...owner(3), sendConversation: () => undefined };
  assert.equal((await conversation.controller.startConversation(talker)).ok, true);
  const conversationParams = conversation
    .helper()!
    .calls.find((call) => call.method === "start")!.params;
  assert.deepEqual(conversationParams.vocabulary, ["Orvlet", "Kubernetes"]);
  assert.equal(conversationParams.inputDevice, undefined);

  // No dictionary and no device: neither param is sent.
  const plain = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : {},
  );
  await plain.controller.start(owner(1));
  const plainParams = plain.helper()!.calls.find((call) => call.method === "start")!.params;
  assert.equal("vocabulary" in plainParams, false);
  assert.equal("inputDevice" in plainParams, false);

  // Test mode: the file is the input; the chosen device is not sent.
  const testMode = controllerWith(
    (method) => (method === "start" ? { resolvedLanguage: "en-US", input: "testAudio" } : {}),
    {
      readPreferences: async () => ({
        language: "en-US",
        punctuation: true,
        inputDevice: "AppleUSBAudioEngine:1",
      }),
      testAudioFile: "/tmp/test.wav",
    },
  );
  await testMode.controller.start(owner(1));
  const testParams = testMode.helper()!.calls.find((call) => call.method === "start")!.params;
  assert.equal(testParams.audioFile, "/tmp/test.wav");
  assert.equal("inputDevice" in testParams, false);
});

test("the microphone list comes from the helper and is never asked for in test mode", async () => {
  const devices = [
    { id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", isDefault: true },
    { id: "AppleUSBAudioEngine:1", name: "USB Mic", isDefault: false },
  ];
  const { controller, helper } = controllerWith((method) =>
    method === "inputDevices" ? { devices } : {},
  );
  assert.deepEqual(await controller.listInputDevices(), { ok: true, devices });
  assert.deepEqual(
    helper()!.calls.map((call) => call.method),
    ["inputDevices"],
  );

  // A malformed helper answer is refused, not passed on.
  const broken = controllerWith((method) =>
    method === "inputDevices" ? { devices: [{ id: 3 }] } : {},
  );
  assert.equal((await broken.controller.listInputDevices()).ok, false);

  const testMode = controllerWith(() => ({ devices }), { testAudioFile: "/tmp/test.wav" });
  const refused = await testMode.controller.listInputDevices();
  assert.equal(refused.ok, false);
  assert.equal(testMode.helper(), null, "no helper was started");

  // A simulated microphone state is test mode too: the real devices are never listed.
  for (const testMicrophone of ["denied", "restricted"] as const) {
    const simulated = controllerWith(() => ({ devices }), { testMicrophone });
    const result = await simulated.controller.listInputDevices();
    assert.deepEqual(result, { ok: false, message: "Microphones are not listed in voice test mode." });
    assert.equal(simulated.helper(), null, `no helper was started (${testMicrophone})`);
  }

  const linux = createVoiceController({
    platform: "linux",
    darwinMajorVersion: 0,
    helperPath: null,
    createHelper: () => {
      throw new Error("no helper off macOS");
    },
    readPreferences: async () => ({ language: "system", punctuation: true }),
    logger: { info() {}, warn() {} },
  });
  assert.equal((await linux.listInputDevices()).ok, false);
});

test("dictation text is cleaned of filler words when the setting is on, and left alone when off", async () => {
  const respond = (method: string) => (method === "start" ? { resolvedLanguage: "en-US" } : {});
  const on = controllerWith(respond, {
    readPreferences: async () => ({
      language: "en-US",
      punctuation: true,
      removeFillerWords: true,
    }),
  });
  const first = owner(1);
  await on.controller.start(first);
  on.helper()!.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "Um, deploy the",
    final: false,
  });
  const stopping = on.controller.stop(first, SESSION);
  on.helper()!.emit({
    type: "event",
    session: SESSION,
    event: "ended",
    reason: "stopped",
    text: "Um, deploy the uh service.",
  });
  await stopping;
  assert.deepEqual(first.events, [
    { sessionId: SESSION, type: "transcript", text: "Deploy the", final: false },
    { sessionId: SESSION, type: "ended", reason: "stopped", text: "Deploy the service." },
  ]);

  const off = controllerWith(respond, {
    readPreferences: async () => ({
      language: "en-US",
      punctuation: true,
      removeFillerWords: false,
    }),
  });
  const second = owner(2);
  await off.controller.start(second);
  off.helper()!.emit({
    type: "event",
    session: SESSION,
    event: "transcript",
    text: "Um, deploy",
    final: false,
  });
  assert.deepEqual(second.events, [
    { sessionId: SESSION, type: "transcript", text: "Um, deploy", final: false },
  ]);

  // Orvlet Engine transcriptions are cleaned the same way.
  const engine = recordingController(async () => "Uh, ship it.");
  const third = owner(3);
  await engine.controller.start(third);
  await engine.controller.stop(third, SESSION);
  assert.deepEqual(third.events.at(-1), {
    sessionId: SESSION,
    type: "ended",
    reason: "stopped",
    text: "Ship it.",
  });
});

test("recent dictations keep the final text of stopped dictations only, newest first, in memory", async () => {
  let clock = 1_000;
  let nextSession = 0;
  const sessions = Array.from(
    { length: 30 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );
  const { controller, helper } = controllerWith(
    (method) => (method === "start" ? { resolvedLanguage: "en-US" } : {}),
    {
      readPreferences: async () => ({ language: "en-US", punctuation: true }),
      createSessionId: () => sessions[nextSession++]!,
      now: () => clock,
    },
  );
  const window = owner(1);
  const dictate = async (text: string, reason: "stopped" | "cancelled" | "error") => {
    const started = await controller.start(window);
    assert.equal(started.ok, true);
    const id = started.ok ? started.sessionId : "";
    clock += 2_500;
    const finishing =
      reason === "stopped" ? controller.stop(window, id) : controller.cancel(window, id);
    helper()!.emit({ type: "event", session: id, event: "ended", reason, text });
    await finishing;
  };
  await dictate("First note.", "stopped");
  await dictate("Never mind.", "cancelled");
  await dictate("Um, second note.", "stopped");
  await dictate("Broken", "error");
  await dictate("", "stopped");
  const listed = controller.recentDictations();
  assert.deepEqual(
    listed.map((entry) => entry.text),
    ["Second note.", "First note."],
  );
  assert.equal(listed[0]!.durationSeconds, 2.5);
  assert.equal(listed[0]!.timestamp > listed[1]!.timestamp, true);
  // A copy: changing it does not change Main's list.
  listed[0]!.text = "changed";
  assert.equal(controller.recentDictations()[0]!.text, "Second note.");
  for (let index = 0; index < 22; index += 1) await dictate(`Note ${index}.`, "stopped");
  assert.equal(controller.recentDictations().length, 20);
  assert.equal(controller.recentDictations()[0]!.text, "Note 21.");
  controller.clearRecentDictations();
  assert.deepEqual(controller.recentDictations(), []);
});

// ── The real helper on a generated audio file (macOS with a built helper only) ──
// Every run goes through tests/support/voice-helper-harness.ts: test audio only, a hard lifetime,
// a protocol check first and a kill in `finally` (a stale helper once hung this file for minutes).

const canRunHelper = voiceHelperBuilt && existsSync("/usr/bin/say");
// Speech recognition can show a macOS permission prompt, so the real recognizer only runs on request
// (an owner check; agents never set this variable).
const runRecognitionTest = canRunHelper && process.env.ORVLET_VOICE_RECOGNITION_TESTS === "1";

after(() => killVoiceHelpers());

async function assertFreshHelper(): Promise<void> {
  const problem = await voiceHelperProblem();
  assert.equal(problem, null, problem ?? "");
}

function testHelperClient(events: VoiceHelperEvent[]): VoiceHelperClient {
  return createVoiceHelperClient({
    executablePath: voiceHelperPath,
    args: VOICE_HELPER_TEST_ARGS,
    logger: { info() {}, warn() {} },
    onEvent: (event) => events.push(event),
    spawnProcess: () => spawnTestVoiceHelper(),
    defaultTimeoutMs: 10_000,
  });
}

test(
  "the built helper recognizes a generated audio file through the dictation path",
  {
    skip: runRecognitionTest
      ? false
      : "set ORVLET_VOICE_RECOGNITION_TESTS=1 to run the real recognizer",
    timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
  },
  async () => {
    await assertFreshHelper();
    const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-"));
    const events: VoiceHelperEvent[] = [];
    const client = testHelperClient(events);
    try {
      const audio = join(dir, "hello.aiff");
      spawnSync("/usr/bin/say", ["-o", audio, "hello world"], { timeout: 20_000 });
      const status = (await client.request("status", { language: "en-US" })) as {
        language: { availability: string };
      };
      if (status.language.availability !== "installed") return; // No installed English model: nothing to recognize with.
      // Only ever with an audio file: the microphone is not touched by this test.
      const started = voiceHelperStartResultSchema.parse(
        await client.request("start", {
          session: SESSION,
          language: "en-US",
          punctuation: true,
          vocabulary: ["Orvlet"],
          audioFile: audio,
        }),
      );
      assert.equal(started.vocabularyTerms, 1);
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      const stopped = (await client.request("stop", { session: SESSION })) as { text: string };
      assert.match(stopped.text.toLowerCase(), /hello/u);
      assert.ok(events.some((event) => event.event === "transcript" && !event.final));
      const finalTranscript = events.filter((event) => event.event === "transcript").at(-1);
      assert.ok(finalTranscript?.final, "real recognition must return a final transcript event");
      const wordTimestamps = finalTranscript.words;
      assert.ok(wordTimestamps?.length, "real recognition must return words");
      assert.ok(
        wordTimestamps.every((word) => word.start !== null && word.end !== null),
        "real recognition must return source-audio timing for each word",
      );
      for (const word of wordTimestamps) {
        assert.ok(word.start! >= 0 && word.end! > word.start! && word.end! <= 600);
      }
      for (let index = 1; index < wordTimestamps.length; index += 1) {
        assert.ok(wordTimestamps[index]!.start! >= wordTimestamps[index - 1]!.start!);
        assert.ok(wordTimestamps[index]!.end! >= wordTimestamps[index - 1]!.end!);
      }
      assert.ok(events.some((event) => event.event === "ended" && event.reason === "stopped"));
    } finally {
      await client.terminate().catch(() => undefined);
      killVoiceHelpers();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "the built helper records a generated audio file in record mode (no recognizer, no microphone)",
  {
    skip: canRunHelper
      ? false
      : "needs macOS, say and the built voice helper (pnpm --dir packages/desktop prepare:voice)",
    timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
  },
  async () => {
    await assertFreshHelper();
    const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-record-"));
    const events: VoiceHelperEvent[] = [];
    const client = testHelperClient(events);
    try {
      const audio = join(dir, "hello.aiff");
      const said = spawnSync("/usr/bin/say", ["-o", audio, "hello world"], { timeout: 20_000 });
      assert.equal(said.status, 0, String(said.stderr));
      // Record mode never touches the speech recognizer; only ever with an audio file here.
      const started = voiceHelperStartResultSchema.parse(
        await client.request("start", {
          session: SESSION,
          language: "en-US",
          punctuation: true,
          mode: "record",
          vocabulary: ["Kubernetes"],
          inputDevice: "BuiltInMicrophoneDevice",
          audioFile: audio,
        }),
      );
      // The test file is the input whatever device is named; the engine, not a recognizer, gets the audio.
      assert.deepEqual(started, {
        resolvedLanguage: "en-US",
        input: "testAudio",
        vocabularyTerms: 0,
        voiceProcessing: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await client.request("stop", { session: SESSION });
      const ended = events.find((event) => event.event === "ended");
      assert.ok(ended && ended.event === "ended" && ended.reason === "stopped");
      assert.equal(
        events.some((event) => event.event === "transcript"),
        false,
      );
      const wav = Buffer.from(ended.audio ?? "", "base64");
      assert.equal(wav.subarray(0, 4).toString("latin1"), "RIFF");
      assert.equal(wav.readUInt32LE(24), 16_000);
      assert.ok(wav.length > 16_000, `recording has ${wav.length} bytes`);
    } finally {
      await client.terminate().catch(() => undefined);
      killVoiceHelpers();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "the built helper exits by itself at its --exit-after limit",
  {
    skip: canRunHelper ? false : "needs macOS and the built voice helper",
    timeout: 20_000,
  },
  async () => {
    await assertFreshHelper();
    const child = spawnTestVoiceHelper(["--allow-test-audio", "--exit-after", "1"]);
    try {
      const startedAt = Date.now();
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", (exitCode) => resolve(exitCode)),
      );
      const code = await withinMs(exited, 5_000, "the helper's exit");
      assert.equal(code, 3);
      assert.ok(Date.now() - startedAt < 5_000);
    } finally {
      killVoiceHelpers();
    }
  },
);

test(
  "the built helper refuses an invalid --exit-after and reads no microphone permission in test mode",
  {
    skip: canRunHelper ? false : "needs macOS and the built voice helper",
    timeout: 20_000,
  },
  async () => {
    await assertFreshHelper();
    try {
      for (const value of ["0", "soon", "86400"]) {
        const child = spawnTestVoiceHelper(["--allow-test-audio", "--exit-after", value]);
        const exited = new Promise<number | null>((resolve) =>
          child.once("exit", (exitCode) => resolve(exitCode)),
        );
        assert.equal(await withinMs(exited, 5_000, `exit for --exit-after ${value}`), 2, value);
      }
      const client = testHelperClient([]);
      try {
        const status = (await client.request("status", { language: "en-US" })) as {
          microphone: string;
        };
        // A test-audio helper never asks macOS for the microphone permission state.
        assert.equal(status.microphone, "notRequired");
      } finally {
        await client.terminate().catch(() => undefined);
      }
    } finally {
      killVoiceHelpers();
    }
  },
);

test("a saved engine voice reads as a name and language before the voice list is loaded", () => {
  assert.equal(
    describeEngineVoiceId("com.apple.voice.super-compact.en-GB.Daniel"),
    "Daniel (en-GB)",
  );
  assert.equal(describeEngineVoiceId("com.apple.eloquence.en-US.Eddy"), "Eddy (en-US)");
  assert.equal(describeEngineVoiceId("com.apple.voice.compact.ar-001.Maged"), "Maged (ar-001)");
  // Ids without a language segment, and non-Apple ids, are shown unchanged.
  assert.equal(
    describeEngineVoiceId("com.apple.speech.synthesis.voice.Albert"),
    "com.apple.speech.synthesis.voice.Albert",
  );
  assert.equal(describeEngineVoiceId("custom-voice"), "custom-voice");
});

test("dictation cleanup removes false starts as well as filler words and keeps deliberate repeats", () => {
  const cases: Array<[string, string]> = [
    ["I I want to go", "I want to go"],
    ["we should we should ship it", "we should ship it"],
    ["um the the build is is broken", "the build is broken"],
    ["Please open open the file", "Please open the file"],
    ["it had had an effect", "it had had an effect"],
    ["no, no, stop", "no, no, stop"],
    ["first line\nline line two", "first line\nline two"],
    ["plain text stays", "plain text stays"],
    ["use foo_bar foo_bar", "use foo_bar foo_bar"],
    ["", ""],
  ];
  for (const [input, expected] of cases) assert.equal(cleanDictationText(input), expected, JSON.stringify(input));
  assert.equal(removeFalseStarts("a b c d a b c d e"), "a b c d e");
});
