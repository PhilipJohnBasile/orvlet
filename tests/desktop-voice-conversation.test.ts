// Voice conversation mode and the wake word in Electron Main (specs/voice-conversation.md): the
// contracts, voice activity detection on `say`-generated audio files, the controller's conversation
// commits and routing with a fake helper, wake-word matching, gating and the listener manager, and
// the built helper in conversation mode on a generated file. The microphone is never opened and no
// macOS permission prompt is ever shown: every helper run here uses a test audio file, and the
// recognizing path runs only when explicitly requested.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT,
  validateQuickEntryShortcut,
  VOICE_HELPER_PROTOCOL_VERSION,
  voiceModeToggleEventSchema,
  voiceConversationEventSchema,
  voiceHelperCommitResultSchema,
  voiceHelperEventSchema,
  voiceHelperStartResultSchema,
  voiceMicStateSchema,
  type VoiceConversationEvent,
  type VoiceEvent,
  type VoiceHelperEvent,
  type VoiceMicPurpose,
  type VoiceStatus,
  type VoiceWakeWordState,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import {
  createVoiceActivityDetector,
  voicedThreshold,
  type VoiceActivityEvent,
} from "../packages/desktop/src/main/voice/voiceActivity.ts";
import {
  createVoiceController,
  resolveVoiceTestMode,
  type VoiceSessionOwner,
} from "../packages/desktop/src/main/voice/voiceController.ts";
import { createVoiceHelperClient, type VoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import { createVoiceModeShortcut } from "../packages/desktop/src/main/voice/voiceModeShortcut.ts";
import { createWakeWordManager, WAKE_WORD_ERROR_BACKOFF_MS } from "../packages/desktop/src/main/voice/voiceWakeManager.ts";
import {
  matchesWakePhrase,
  shouldListenForWakeWord,
  WAKE_WORD_COOLDOWN_MS,
  type WakeWordGateInput,
} from "../packages/desktop/src/main/voice/voiceWakeWord.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  VOICE_HELPER_TEST_TIMEOUT_MS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const SESSION_2 = "22222222-2222-4222-8222-222222222222";
const SESSION_3 = "33333333-3333-4333-8333-333333333333";
const SAY = "/usr/bin/say";
const canSay = process.platform === "darwin" && existsSync(SAY);

// ── Contracts ──

test("conversation, mic state and helper wire schemas accept valid payloads and reject the rest", () => {
  const ok = (event: unknown) => voiceConversationEventSchema.safeParse(event).success;
  assert.equal(ok({ sessionId: SESSION, type: "activity", speaking: true, at: 1 }), true);
  assert.equal(ok({ sessionId: SESSION, type: "transcript", text: "hi" }), true);
  assert.equal(ok({ sessionId: SESSION, type: "utterance", text: "hi", startedAt: 1, endedAt: 2 }), true);
  assert.equal(ok({ sessionId: SESSION, type: "notice", code: "transcription_failed", message: "x" }), true);
  assert.equal(ok({ sessionId: SESSION, type: "ended", reason: "cancelled" }), true);
  assert.equal(ok({ sessionId: "abc", type: "ended", reason: "cancelled" }), false);
  assert.equal(ok({ sessionId: SESSION, type: "utterance", text: "x".repeat(20_001), startedAt: 1, endedAt: 2 }), false);
  assert.equal(ok({ sessionId: SESSION, type: "ended", reason: "cancelled", text: "" }), false);
  assert.equal(voiceMicStateSchema.safeParse({ live: true, purpose: "wakeWord", wakeWord: "listening" }).success, true);
  assert.equal(voiceMicStateSchema.safeParse({ live: true, purpose: "camera", wakeWord: "off" }).success, false);
  assert.equal(voiceHelperEventSchema.safeParse({ type: "event", session: "s", event: "level", db: -42.5 }).success, true);
  assert.equal(voiceHelperEventSchema.safeParse({ type: "event", session: "s", event: "level", db: 3 }).success, false);
  assert.equal(voiceHelperCommitResultSchema.safeParse({ text: "hello" }).success, true);
  assert.equal(voiceHelperCommitResultSchema.safeParse({ text: "", audio: "UklGRg==" }).success, true);
  assert.equal(voiceHelperCommitResultSchema.safeParse({ text: "", audio: "not base64!" }).success, false);
});

test("approvals by voice and the wake word are off by default", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.voiceConversationApprovals, false);
  assert.equal(defaults.voiceWakeWordEnabled, false);
  assert.equal(appSettingsSchema.parse({ voiceWakeWordEnabled: "yes" }).voiceWakeWordEnabled, false);
  assert.equal(appSettingsSchema.parse({ voiceConversationApprovals: true }).voiceConversationApprovals, true);
});

test("scripted transcripts are a test-mode switch of unpackaged builds with a test audio file only", async () => {
  const readable = async () => true;
  const env = { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/a.wav", ORVLET_VOICE_TEST_TRANSCRIPTS: "hello | approve |" };
  assert.deepEqual((await resolveVoiceTestMode({ isPackaged: false, env, fileReadable: readable })).testTranscripts, [
    "hello",
    "approve",
  ]);
  assert.equal((await resolveVoiceTestMode({ isPackaged: true, env, fileReadable: readable })).testTranscripts, null);
  assert.equal(
    (await resolveVoiceTestMode({ isPackaged: false, env: { ORVLET_VOICE_TEST_TRANSCRIPTS: "hello" }, fileReadable: readable }))
      .testTranscripts,
    null,
  );
});

// ── Voice activity detection ──

/** 16-bit mono PCM of a WAV file (any chunk layout `say` writes). */
function readWav(path: string): { rate: number; samples: Int16Array } {
  const data = readFileSync(path);
  assert.equal(data.subarray(0, 4).toString("latin1"), "RIFF");
  let offset = 12;
  let rate = 0;
  while (offset + 8 <= data.length) {
    const id = data.subarray(offset, offset + 4).toString("latin1");
    const size = data.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      assert.equal(data.readUInt16LE(offset + 8), 1, "PCM");
      assert.equal(data.readUInt16LE(offset + 10), 1, "mono");
      rate = data.readUInt32LE(offset + 12);
    }
    if (id === "data") {
      const bytes = data.subarray(offset + 8, offset + 8 + size);
      return { rate, samples: new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)) };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

/** The same 100 ms dBFS frames the helper reports (LevelAccumulator in Protocol.swift). */
function levelFrames(samples: Int16Array, rate: number, noiseDb?: number): number[] {
  const frame = Math.floor(rate / 10);
  const noise = noiseDb === undefined ? 0 : 10 ** (noiseDb / 20) * Math.sqrt(3);
  let seed = 7;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31) * 2 - 1;
  const levels: number[] = [];
  for (let start = 0; start + frame <= samples.length; start += frame) {
    let sum = 0;
    for (let index = start; index < start + frame; index += 1) {
      const value = samples[index]! / 32_767 + (noise ? random() * noise : 0);
      sum += value * value;
    }
    const meanSquare = sum / frame;
    levels.push(meanSquare > 0 ? Math.max(-100, Math.min(0, 10 * Math.log10(meanSquare))) : -100);
  }
  return levels;
}

function runDetector(levels: number[], trailingSilenceFrames = 20): VoiceActivityEvent[] {
  const detector = createVoiceActivityDetector();
  const events: VoiceActivityEvent[] = [];
  [...levels, ...Array<number>(trailingSilenceFrames).fill(-100)].forEach((db, index) => {
    events.push(...detector.push(db, index * 100));
  });
  return events;
}

function sayWav(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  const result = spawnSync(SAY, ["--data-format=LEI16@16000", "-o", path, text]);
  assert.equal(result.status, 0, String(result.stderr));
  return path;
}

test("the detector finds each utterance of a generated audio file and ends it at the pause", { skip: !canSay }, () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-vad-"));
  try {
    const two = readWav(sayWav(dir, "two.wav", "Turn on the lights [[slnc 1500]] and play some music"));
    assert.equal(two.rate, 16_000);
    const events = runDetector(levelFrames(two.samples, two.rate));
    const starts = events.filter((event) => event.type === "speechStart");
    const ends = events.filter((event): event is Extract<VoiceActivityEvent, { type: "speechEnd" }> => event.type === "speechEnd");
    assert.equal(starts.length, 2, JSON.stringify(events));
    assert.equal(ends.length, 2, JSON.stringify(events));
    // The 1.5 s pause separates the utterances: the first ends before the second starts.
    assert.ok(ends[0]!.endedAt < ends[1]!.startedAt);
    assert.ok(ends[1]!.startedAt - ends[0]!.endedAt >= 1_000, JSON.stringify(ends));
    // Each utterance ends 800 ms of silence after its last voiced frame, not at the first quiet frame.
    for (const end of ends) assert.ok(end.endedAt - end.startedAt >= 500, JSON.stringify(end));

    // A short breath between words (300 ms) does not end the utterance.
    const one = readWav(sayWav(dir, "one.wav", "Turn on the lights [[slnc 300]] and play some music"));
    const single = runDetector(levelFrames(one.samples, one.rate));
    assert.equal(single.filter((event) => event.type === "speechEnd").length, 1, JSON.stringify(single));

    // The same speech over steady background noise (about -50 dBFS) is still found; the noise alone is not speech.
    const noisy = runDetector(levelFrames(two.samples, two.rate, -50));
    assert.equal(noisy.filter((event) => event.type === "speechEnd").length, 2, JSON.stringify(noisy));
    const noiseOnly = runDetector(levelFrames(new Int16Array(16_000 * 3), 16_000, -50));
    assert.deepEqual(noiseOnly, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the detector ignores clicks, adapts its floor and caps an endless utterance", () => {
  const detector = createVoiceActivityDetector();
  // A single loud frame (a click) never starts speech.
  assert.deepEqual([-100, -20, -100, -100].flatMap((db, index) => detector.push(db, index * 100)), []);
  assert.equal(detector.speaking, false);
  assert.equal(voicedThreshold(-100), -60);
  assert.equal(voicedThreshold(-50), -35);
  assert.equal(voicedThreshold(-20), -30);
  // Continuous speech ends at the utterance limit.
  const capped = createVoiceActivityDetector({ maxUtteranceMs: 1_000 });
  const events = Array.from({ length: 12 }, (_, index) => capped.push(-20, index * 100)).flat();
  assert.deepEqual(events.map((event) => event.type), ["speechStart", "speechEnd"]);
  assert.equal(events[0]!.type === "speechStart" && events[0]!.at, 0);
  // Non-finite levels count as silence.
  assert.deepEqual(createVoiceActivityDetector().push(Number.NaN, 0), []);
});

// ── Controller with a fake helper ──

interface FakeHelper extends VoiceHelperClient {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  emit(event: VoiceHelperEvent): void;
  exit(): void;
}

function fakeHelperFactory(respond: (method: string, params: Record<string, unknown>) => unknown) {
  let created: FakeHelper | null = null;
  const factory = (hooks: { onEvent(event: VoiceHelperEvent): void; onExit(): void }): VoiceHelperClient => {
    const helper: FakeHelper = {
      calls: [],
      emit: (event) => hooks.onEvent(event),
      exit: () => hooks.onExit(),
      async request(method, params) {
        helper.calls.push({ method, params });
        const result = respond(method, params);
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

type RecordingOwner = VoiceSessionOwner & { events: VoiceEvent[]; conversation: VoiceConversationEvent[] };

function owner(id: number): RecordingOwner {
  const events: VoiceEvent[] = [];
  const conversation: VoiceConversationEvent[] = [];
  return {
    id,
    events,
    conversation,
    send: (event) => events.push(event),
    sendConversation: (event) => conversation.push(event),
  };
}

function controllerWith(
  respond: (method: string, params: Record<string, unknown>) => unknown,
  extra: Partial<Parameters<typeof createVoiceController>[0]> = {},
) {
  const ids = [SESSION, SESSION_2, SESSION_3];
  const fake = fakeHelperFactory(respond);
  const clock = { now: 1_000_000 };
  const purposes: Array<VoiceMicPurpose | null> = [];
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "system", punctuation: true }),
    createSessionId: () => ids.shift() ?? "44444444-4444-4444-8444-444444444444",
    idleShutdownMs: 60_000,
    now: () => clock.now,
    onMicStateChange: (purpose) => purposes.push(purpose),
    logger: { info() {}, warn() {} },
    ...extra,
  });
  return { controller, helper: fake.helper, clock, purposes };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Feeds level frames 100 ms apart. */
function speak(helper: FakeHelper, clock: { now: number }, session: string, levels: number[]) {
  for (const db of levels) {
    clock.now += 100;
    helper.emit({ type: "event", session, event: "level", db });
  }
}

const SPEECH = [-20, -22, -18, -21, -19];
const PAUSE = Array<number>(9).fill(-90);

test("screen capture ownership requires the exact active conversation owner and session", async () => {
  let releaseStart: (() => void) | null = null;
  let releaseStop: (() => void) | null = null;
  let delayStart = true;
  let delayStop = false;
  const { controller } = controllerWith((method) => {
    if (method === "start" && delayStart) {
      return new Promise((resolve) => {
        releaseStart = () => resolve({ resolvedLanguage: "en-US" });
      });
    }
    if (method === "cancel" && delayStop) {
      return new Promise((resolve) => {
        releaseStop = () => resolve({});
      });
    }
    if (method === "start") return { resolvedLanguage: "en-US" };
    return {};
  });
  const first = owner(101);
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), false, "no session");

  const starting = controller.startConversation(first);
  await flush();
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), false, "starting session");
  assert.ok(releaseStart);
  releaseStart();
  assert.equal((await starting).ok, true);
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), true);
  assert.equal(controller.ownsActiveConversation(202, SESSION), false, "wrong owner");
  assert.equal(controller.ownsActiveConversation(first.id, SESSION_2), false, "stale session");

  delayStop = true;
  const stopping = controller.stop(first, SESSION);
  await flush();
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), false, "stopping session");
  assert.ok(releaseStop);
  releaseStop();
  assert.equal((await stopping).ok, true);
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), false, "ended session");

  delayStart = false;
  delayStop = false;
  const dictation = await controller.start(first);
  assert.equal(dictation.ok, true);
  assert.equal(controller.ownsActiveConversation(first.id, dictation.ok ? dictation.sessionId : ""), false, "dictation");
  if (dictation.ok) await controller.stop(first, dictation.sessionId);

  assert.equal(await controller.startWakeListening({ onDetected() {}, onEnded() {} }), true);
  assert.equal(controller.ownsActiveConversation(first.id, SESSION_3), false, "wake listener");
  await controller.stopWakeListening();
  assert.equal(controller.ownsActiveConversation(first.id, SESSION_3), false, "no session after wake stop");
  await controller.dispose();
});

test("a conversation streams activity and live text, and commits one utterance per pause to its owner only", async () => {
  let commits = 0;
  const { controller, helper, clock, purposes } = controllerWith((method) => {
    if (method === "start") return { resolvedLanguage: "en-US" };
    if (method === "commit") return { text: ++commits === 1 ? " Turn on the lights. " : "" };
    return {};
  });
  const first = owner(1);
  const other = owner(2);
  const started = await controller.startConversation(first);
  // The result also names the route that hears and what is captured (the panel's route line).
  assert.deepEqual(started, {
    ok: true,
    sessionId: SESSION,
    resolvedLanguage: "en-US",
    liveTranscripts: true,
    hearing: { engine: "onDevice" },
    input: "microphone",
  });
  assert.deepEqual(helper()?.calls.at(-1), {
    method: "start",
    params: { session: SESSION, language: "system", punctuation: true, mode: "conversation", recognize: true },
  });
  assert.equal(controller.micPurpose(), "conversation");
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), true);
  assert.equal(controller.ownsActiveConversation(other.id, SESSION), false);
  assert.equal(controller.ownsActiveConversation(first.id, SESSION_2), false);

  speak(helper()!, clock, SESSION, SPEECH);
  helper()!.emit({ type: "event", session: SESSION, event: "transcript", text: "Turn on the", final: false });
  helper()!.emit({ type: "event", session: "stale", event: "transcript", text: "stray", final: false });
  speak(helper()!, clock, SESSION, PAUSE);
  await flush();
  await flush();
  const types = first.conversation.map((event) => event.type);
  assert.deepEqual(types, ["activity", "transcript", "activity", "utterance"]);
  const [speechOn, , speechOff, utterance] = first.conversation;
  assert.deepEqual(speechOn, { sessionId: SESSION, type: "activity", speaking: true, at: 1_000_100 });
  assert.equal(speechOff?.type === "activity" && speechOff.speaking, false);
  assert.deepEqual(utterance, {
    sessionId: SESSION,
    type: "utterance",
    text: "Turn on the lights.",
    startedAt: 1_000_100,
    endedAt: 1_000_500,
  });
  assert.equal(helper()?.calls.filter((call) => call.method === "commit").length, 1);

  // A pause after silence-only noise commits nothing; an empty commit sends no utterance.
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  await flush();
  await flush();
  assert.equal(first.conversation.filter((event) => event.type === "utterance").length, 1);
  assert.deepEqual(other.conversation, []);
  assert.deepEqual(first.events, [], "conversation events never use the dictation channel");

  // Only the owner can stop it; stopping cancels the helper session and closes the mic.
  assert.equal((await controller.stop(other, SESSION)).ok, false);
  assert.deepEqual(await controller.stop(first, SESSION), { ok: true });
  assert.equal(controller.ownsActiveConversation(first.id, SESSION), false);
  assert.equal(helper()?.calls.at(-1)?.method, "cancel");
  assert.deepEqual(first.conversation.at(-1), { sessionId: SESSION, type: "ended", reason: "cancelled" });
  assert.deepEqual(purposes, ["conversation", null]);
  // Late events of the ended session are dropped.
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  await flush();
  assert.equal(first.conversation.at(-1)?.type, "ended");
});

test("with the Orvlet Engine a conversation records and transcribes each committed utterance", async () => {
  const transcribed: Array<{ bytes: number; language: string | undefined }> = [];
  let fail = false;
  const { controller, helper, clock } = controllerWith(
    (method) => {
      if (method === "start") return { resolvedLanguage: "en-US" };
      if (method === "commit") return { text: "", audio: "UklGRgAAAAA=" };
      return {};
    },
    {
      readPreferences: async () => ({ language: "en-US", punctuation: true, engine: "orvletEngine" }),
      transcribe: async (audio, language) => {
        transcribed.push({ bytes: audio.length, language });
        if (fail) throw new Error("The engine is not running.");
        return "What time is it?";
      },
    },
  );
  const first = owner(1);
  const started = await controller.startConversation(first);
  assert.equal(started.ok && started.liveTranscripts, false);
  assert.equal(helper()?.calls.at(-1)?.params.recognize, false);
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  for (let index = 0; index < 5; index += 1) await flush();
  assert.deepEqual(transcribed, [{ bytes: 8, language: "en-US" }]);
  assert.equal(first.conversation.find((event) => event.type === "utterance")?.type === "utterance", true);
  const utterance = first.conversation.find((event) => event.type === "utterance");
  assert.equal(utterance?.type === "utterance" && utterance.text, "What time is it?");

  // A failed transcription is a notice; the conversation keeps listening.
  fail = true;
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  for (let index = 0; index < 5; index += 1) await flush();
  const notice = first.conversation.at(-1);
  assert.equal(notice?.type, "notice");
  assert.equal(controller.micPurpose(), "conversation");

  const { controller: noEngine } = controllerWith(() => ({ resolvedLanguage: "en-US" }), {
    readPreferences: async () => ({ language: "en-US", punctuation: true, engine: "orvletEngine" }),
  });
  const refused = await noEngine.startConversation(owner(3));
  assert.equal(refused.ok, false);
});

test("dictation and conversation supersede each other; a closed window ends its conversation", async () => {
  const { controller, helper, purposes } = controllerWith((method) => (method === "start" ? { resolvedLanguage: "en-US" } : {}));
  const talker = owner(1);
  const dictator = owner(2);
  await controller.startConversation(talker);
  const dictation = await controller.start(dictator);
  assert.equal(dictation.ok, true);
  assert.deepEqual(talker.conversation.at(-1), { sessionId: SESSION, type: "ended", reason: "superseded" });
  assert.deepEqual(
    helper()?.calls.map((call) => call.method),
    ["start", "cancel", "start"],
  );
  assert.equal(controller.micPurpose(), "dictation");
  await controller.startConversation(talker);
  assert.deepEqual(dictator.events.at(-1), { sessionId: SESSION_2, type: "ended", reason: "superseded", text: "" });
  controller.ownerGone(1);
  assert.equal(controller.micPurpose(), null);
  assert.deepEqual(purposes, ["conversation", "dictation", "conversation", null]);
});

// ── Wake word ──

test("the wake phrase is a greeting directly followed by the name", () => {
  for (const text of [
    "Hey Orvlet",
    "hey, orvlet!",
    "Okay Orvlet, what's next?",
    "so hi orvelet",
    "Hey Orv let",
    "hey orb let open the task",
    "HEY OR LET",
    "Hey Orvlette.",
    // Local Whisper's spelling of a system voice saying the name (row 248 real-engine run).
    "Hey Orblet.",
  ]) {
    assert.equal(matchesWakePhrase(text), true, text);
  }
  for (const text of [
    "",
    "Orvlet",
    "hey there orvlet",
    "they orvlet",
    "hey or",
    "hey order lettuce",
    "I let it go, hey",
    "hey orville",
    "hey orbit",
  ]) {
    assert.equal(matchesWakePhrase(text), false, text);
  }
});

const gate = (overrides: Partial<WakeWordGateInput> = {}): VoiceWakeWordState =>
  shouldListenForWakeWord({
    enabled: true,
    supported: true,
    microphone: "granted",
    language: "installed",
    testInput: false,
    windowCount: 1,
    screenLocked: false,
    suspended: false,
    sessionActive: false,
    now: 10_000,
    lastDetectionAt: null,
    ...overrides,
  });

test("the wake word listens only when every condition holds, and never needs a prompt", () => {
  assert.equal(gate(), "listening");
  assert.equal(gate({ enabled: false }), "off");
  assert.equal(gate({ supported: false }), "unavailable");
  for (const microphone of ["notDetermined", "denied", "restricted", null] as const) {
    assert.equal(gate({ microphone }), "needsMicrophone", String(microphone));
  }
  assert.equal(gate({ language: "downloadable" }), "needsLanguage");
  assert.equal(gate({ language: null }), "needsLanguage");
  assert.equal(gate({ windowCount: 0 }), "paused");
  assert.equal(gate({ screenLocked: true }), "paused");
  assert.equal(gate({ suspended: true }), "paused");
  assert.equal(gate({ sessionActive: true }), "paused");
  assert.equal(gate({ lastDetectionAt: 10_000 - WAKE_WORD_COOLDOWN_MS + 1 }), "paused");
  assert.equal(gate({ lastDetectionAt: 10_000 - WAKE_WORD_COOLDOWN_MS }), "listening");
  // Test input (audio file and scripted transcripts) needs neither the microphone nor a model.
  assert.equal(gate({ testInput: true, microphone: "notDetermined", language: null }), "listening");
  assert.equal(gate({ testInput: true, windowCount: 0 }), "paused");
});

test("the wake listener is a Main-owned session: a phrase or an explicit start ends it", async () => {
  const { controller, helper, clock, purposes } = controllerWith((method) =>
    method === "start" ? { resolvedLanguage: "en-US" } : method === "commit" ? { text: "what time is it" } : {},
  );
  const detections: string[] = [];
  const ends: boolean[] = [];
  const handlers = { onDetected: () => detections.push("wake"), onEnded: (error: boolean) => ends.push(error) };
  assert.equal(await controller.startWakeListening(handlers), true);
  assert.equal(controller.micPurpose(), "wakeWord");
  assert.deepEqual(helper()?.calls.at(-1)?.params, {
    session: SESSION,
    language: "system",
    punctuation: true,
    mode: "conversation",
    recognize: true,
  });
  // A window cannot stop Main's listener.
  assert.equal((await controller.stop(owner(-1), SESSION)).ok, false);
  // An utterance without the phrase is committed and dropped.
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  await flush();
  await flush();
  assert.deepEqual(detections, []);
  assert.equal(helper()?.calls.at(-1)?.method, "commit");
  // The phrase in a live transcript ends the listener at once.
  helper()!.emit({ type: "event", session: SESSION, event: "transcript", text: "Hey Orvlet", final: false });
  assert.deepEqual(detections, ["wake"]);
  assert.equal(controller.micPurpose(), null);
  await flush();
  assert.equal(helper()?.calls.at(-1)?.method, "cancel");
  assert.deepEqual(ends, []);

  // An explicit conversation replaces the listener; the listener cannot start while it runs.
  assert.equal(await controller.startWakeListening(handlers), true);
  const talker = owner(1);
  await controller.startConversation(talker);
  assert.deepEqual(ends, [false]);
  assert.equal(await controller.startWakeListening(handlers), false);
  assert.equal(controller.micPurpose(), "conversation");
  assert.deepEqual(purposes, ["wakeWord", null, "wakeWord", "conversation"]);
});

test("the wake listener can use scripted transcripts in test mode", async () => {
  const { controller, helper, clock } = controllerWith(
    (method) => (method === "start" ? { resolvedLanguage: "en-US" } : method === "commit" ? { text: "", audio: "UklGRg==" } : {}),
    { testAudioFile: "/tmp/test.wav", testTranscripts: ["good morning", "hey orvlet"] },
  );
  const detections: number[] = [];
  await controller.startWakeListening({ onDetected: () => detections.push(1), onEnded() {} });
  assert.equal(helper()?.calls.at(-1)?.params.recognize, false);
  assert.equal(helper()?.calls.at(-1)?.params.audioFile, "/tmp/test.wav");
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  for (let index = 0; index < 4; index += 1) await flush();
  assert.deepEqual(detections, []);
  speak(helper()!, clock, SESSION, [...SPEECH, ...PAUSE]);
  for (let index = 0; index < 4; index += 1) await flush();
  assert.deepEqual(detections, [1]);
});

function fakeWakeController(status: Partial<VoiceStatus> = {}) {
  let purpose: VoiceMicPurpose | null = null;
  let handlers: { onDetected(): void; onEnded(error: boolean): void } | null = null;
  const calls: string[] = [];
  return {
    calls,
    handlers: () => handlers,
    setPurpose: (next: VoiceMicPurpose | null) => (purpose = next),
    controller: {
      micPurpose: () => purpose,
      async getStatus(): Promise<VoiceStatus> {
        return {
          supported: true,
          microphone: "granted",
          speechRecognition: "notRequired",
          language: { requested: "system", resolved: "en-US", availability: "installed" },
          inputSource: "microphone",
          ...status,
        };
      },
      async startWakeListening(next: { onDetected(): void; onEnded(error: boolean): void }) {
        calls.push("start");
        if (purpose !== null) return false;
        handlers = next;
        purpose = "wakeWord";
        return true;
      },
      async stopWakeListening() {
        calls.push("stop");
        if (purpose === "wakeWord") purpose = null;
      },
    },
  };
}

test("the wake word manager follows the setting, windows, lock, sessions, detections and errors", async () => {
  const fake = fakeWakeController();
  const clock = { now: 50_000 };
  let enabled = false;
  let windows = 1;
  const states: VoiceWakeWordState[] = [];
  const detected: number[] = [];
  const manager = createWakeWordManager({
    controller: fake.controller,
    readEnabled: async () => enabled,
    windowCount: () => windows,
    testInput: false,
    onDetected: () => detected.push(clock.now),
    onStateChange: (state) => states.push(state),
    now: () => clock.now,
    logger: { info() {}, warn() {} },
  });
  await manager.refresh();
  assert.equal(manager.state(), "off");
  assert.deepEqual(fake.calls, []);

  enabled = true;
  await manager.refresh();
  assert.equal(manager.state(), "listening");
  assert.deepEqual(fake.calls, ["start"]);

  manager.setScreenLocked(true);
  await manager.refresh();
  assert.equal(manager.state(), "paused");
  assert.equal(fake.calls.at(-1), "stop");
  manager.setScreenLocked(false);
  await manager.refresh();
  assert.equal(manager.state(), "listening");

  windows = 0;
  await manager.refresh();
  assert.equal(manager.state(), "paused");
  windows = 1;
  await manager.refresh();
  assert.equal(manager.state(), "listening");

  // A detection: the controller already ended the listener; the manager waits out the cooldown.
  fake.setPurpose(null);
  fake.handlers()!.onDetected();
  assert.deepEqual(detected, [50_000]);
  await manager.refresh();
  assert.equal(manager.state(), "paused");
  clock.now += WAKE_WORD_COOLDOWN_MS;
  await manager.refresh();
  assert.equal(manager.state(), "listening");

  // An explicit session pauses it; the listener returns when the session ends.
  fake.setPurpose("conversation");
  manager.micPurposeChanged("conversation");
  assert.equal(manager.state(), "paused");
  await manager.refresh();
  assert.equal(manager.state(), "paused");
  fake.setPurpose(null);
  await manager.refresh();
  assert.equal(manager.state(), "listening");

  // A failing listener backs off instead of restarting in a loop.
  fake.setPurpose(null);
  fake.handlers()!.onEnded(true);
  await manager.refresh();
  assert.equal(manager.state(), "paused");
  clock.now += WAKE_WORD_ERROR_BACKOFF_MS;
  await manager.refresh();
  assert.equal(manager.state(), "listening");

  enabled = false;
  await manager.refresh();
  assert.equal(manager.state(), "off");
  assert.equal(fake.calls.at(-1), "stop");
  await manager.dispose();
  assert.equal(states[0], "listening");

  // Without microphone access or a model it reports why and never starts (and never prompts).
  const denied = fakeWakeController({ microphone: "notDetermined" });
  const blocked = createWakeWordManager({
    controller: denied.controller,
    readEnabled: async () => true,
    windowCount: () => 1,
    testInput: false,
    onDetected() {},
    onStateChange() {},
    logger: { info() {}, warn() {} },
  });
  await blocked.refresh();
  assert.equal(blocked.state(), "needsMicrophone");
  assert.deepEqual(denied.calls, []);
  await blocked.dispose();
});

// ── The system-wide voice mode shortcut (specs/voice-conversation.md, "Entry points") ──

test("the system-wide voice mode shortcut registers only when on, and a press toggles voice mode in the front window", () => {
  const registered = new Map<string, () => void>();
  const taken = new Set<string>();
  const globalShortcut = {
    register(accelerator: string, callback: () => void) {
      if (taken.has(accelerator)) return false;
      registered.set(accelerator, callback);
      return true;
    },
    unregister(accelerator: string) {
      registered.delete(accelerator);
    },
  };
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const steps: string[] = [];
  let destroyed = false;
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => true,
    restore: () => steps.push("restore"),
    show: () => steps.push("show"),
    focus: () => steps.push("focus"),
    webContents: { isDestroyed: () => destroyed, send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
  };
  const shortcut = createVoiceModeShortcut({
    platform: "darwin",
    globalShortcut,
    targetWindow: () => window,
    channel: "orvlet:voice-mode-toggle",
    logger: { info() {}, warn() {} },
    now: () => 42,
  });
  // Off by default: nothing registered.
  shortcut.applySettings({ enabled: false });
  assert.equal(registered.size, 0);
  assert.deepEqual(shortcut.status(), { supported: true, enabled: false, shortcut: DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT, registered: false, error: null });

  shortcut.applySettings({ enabled: true });
  assert.deepEqual([...registered.keys()], [DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT]);
  registered.get(DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT)!();
  assert.deepEqual(steps, ["restore", "show", "focus"]);
  assert.deepEqual(sent, [{ channel: "orvlet:voice-mode-toggle", payload: { at: 42 } }]);
  assert.equal(voiceModeToggleEventSchema.safeParse(sent[0]!.payload).success, true);

  // Recording a shortcut suspends it; a custom accelerator replaces the default.
  shortcut.setSuspended(true);
  assert.equal(registered.size, 0);
  shortcut.setSuspended(false);
  shortcut.applySettings({ enabled: true, shortcut: "CmdOrCtrl+Alt+V" });
  assert.deepEqual([...registered.keys()], ["CmdOrCtrl+Alt+V"]);

  // Taken by another app: reported, not registered. Invalid: reported.
  taken.add("CmdOrCtrl+Alt+K");
  shortcut.applySettings({ enabled: true, shortcut: "CmdOrCtrl+Alt+K" });
  assert.equal(shortcut.status().error, "in-use");
  shortcut.applySettings({ enabled: true, shortcut: "k" });
  assert.equal(shortcut.status().error, "invalid");

  // No window: a press does nothing.
  destroyed = true;
  assert.equal(shortcut.trigger(), false);
  shortcut.dispose();
  assert.equal(registered.size, 0);

  // Voice input is macOS only: elsewhere it never registers.
  const linux = createVoiceModeShortcut({
    platform: "linux",
    globalShortcut,
    targetWindow: () => null,
    channel: "orvlet:voice-mode-toggle",
    logger: { info() {}, warn() {} },
  });
  linux.applySettings({ enabled: true });
  assert.equal(registered.size, 0);
  assert.equal(linux.status().supported, false);
});

test("voice mode shortcut settings are off by default and the default accelerator is valid", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.voiceModeGlobalShortcutEnabled, false);
  assert.equal(defaults.voiceModeGlobalShortcut, undefined);
  assert.equal(defaults.voiceRemoveFillerWords, true);
  assert.equal(appSettingsSchema.parse({ voiceModeGlobalShortcutEnabled: "yes" }).voiceModeGlobalShortcutEnabled, false);
  assert.deepEqual(validateQuickEntryShortcut(DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT), { ok: true, accelerator: DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT });
});

// ── The built helper in conversation mode on a generated audio file ──


// Every run goes through tests/support/voice-helper-harness.ts: test audio only, a hard lifetime,
// a protocol check before the test and a kill in `finally`, so a stale or failing helper makes the
// test fail within seconds instead of leaving a live child that keeps this file from exiting.
const canRunHelper = canSay && voiceHelperBuilt;
const helperSkip = canRunHelper ? false : "needs macOS, say and the built voice helper (pnpm --dir packages/desktop prepare:voice)";

after(() => killVoiceHelpers());

async function assertFreshHelper(): Promise<void> {
  const problem = await voiceHelperProblem();
  assert.equal(problem, null, problem ?? "");
}

test("the built helper streams levels and commits recordings in conversation mode (no recognizer, no microphone)", {
  skip: helperSkip,
  timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
}, async () => {
  await assertFreshHelper();
  const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-conversation-"));
  let client: VoiceHelperClient | null = null;
  try {
    const audio = sayWav(dir, "two.wav", "Turn on the lights [[slnc 1500]] and play some music");
    // Only ever with an audio file: the microphone is not touched by this test.
    const events: VoiceHelperEvent[] = [];
    client = createVoiceHelperClient({
      executablePath: voiceHelperPath,
      args: VOICE_HELPER_TEST_ARGS,
      logger: { info() {}, warn() {} },
      onEvent: (event) => events.push(event),
      spawnProcess: () => spawnTestVoiceHelper(),
      defaultTimeoutMs: 10_000,
    });
    const started = voiceHelperStartResultSchema.parse(
      await client.request("start", {
        session: SESSION,
        language: "en-US",
        punctuation: true,
        mode: "conversation",
        recognize: false,
        vocabulary: ["Kubernetes"],
        audioFile: audio,
      }),
    );
    // Test audio is the input, and a recording conversation hands the dictionary to no recognizer.
    assert.equal(started.input, "testAudio");
    assert.equal(started.vocabularyTerms, 0);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const first = voiceHelperCommitResultSchema.parse(await client.request("commit", { session: SESSION }));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const second = voiceHelperCommitResultSchema.parse(await client.request("commit", { session: SESSION }));
    await assert.rejects(client.request("commit", { session: SESSION_2 }), /no_session|No dictation session/u);
    await client.request("stop", { session: SESSION });
    await client.terminate();

    const levels = events.filter((event) => event.event === "level").map((event) => (event.event === "level" ? event.db : 0));
    assert.ok(levels.length >= 35, `${levels.length} level events`);
    assert.ok(Math.max(...levels) > -40, "speech is loud");
    assert.ok(Math.min(...levels) <= -90, "the pause and the trailing silence are quiet");
    assert.equal(events.some((event) => event.event === "transcript"), false);
    const ended = events.find((event) => event.event === "ended");
    assert.ok(ended && ended.event === "ended" && ended.reason === "stopped" && ended.audio === undefined);
    for (const commit of [first, second]) {
      assert.equal(commit.text, "");
      const wav = Buffer.from(commit.audio ?? "", "base64");
      assert.equal(wav.subarray(0, 4).toString("latin1"), "RIFF");
      assert.equal(wav.readUInt32LE(24), 16_000);
    }
    // Each commit hands over only the audio since the previous one (about 2 s, then about 2.5 s).
    const seconds = (commit: { audio?: string }) => (Buffer.from(commit.audio ?? "", "base64").length - 44) / 32_000;
    assert.ok(seconds(first) > 1.5 && seconds(first) < 3, `first ${seconds(first)} s`);
    assert.ok(seconds(second) > 2 && seconds(second) < 3.5, `second ${seconds(second)} s`);
  } finally {
    await client?.terminate().catch(() => undefined);
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a test-audio helper refuses the microphone, device listing, permission prompts and downloads", {
  skip: canRunHelper ? false : "needs macOS and the built voice helper",
  timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
}, async () => {
  await assertFreshHelper();
  const client = createVoiceHelperClient({
    executablePath: voiceHelperPath,
    args: VOICE_HELPER_TEST_ARGS,
    logger: { info() {}, warn() {} },
    onEvent: () => undefined,
    spawnProcess: () => spawnTestVoiceHelper(),
    defaultTimeoutMs: 10_000,
  });
  try {
    // No audioFile: a test-audio helper refuses instead of opening the microphone.
    await assert.rejects(
      client.request("start", { session: SESSION, language: "en-US", punctuation: true, mode: "record" }),
      (error: Error & { code?: string }) => error.code === "invalid_request" && /test audio only/u.test(error.message),
    );
    await assert.rejects(client.request("inputDevices", {}), /test audio only/u);
    await assert.rejects(client.request("requestPermission", { kind: "microphone" }), /test audio only/u);
    await assert.rejects(client.request("installLanguage", { language: "en-US" }), /test audio only/u);
    // Malformed dictionary and device params are refused before anything starts.
    await assert.rejects(
      client.request("start", { session: SESSION, language: "en-US", mode: "record", vocabulary: "Kubernetes", audioFile: "/nonexistent.wav" }),
      /vocabulary must be an array/u,
    );
    await assert.rejects(
      client.request("start", { session: SESSION, language: "en-US", mode: "record", inputDevice: 7, audioFile: "/nonexistent.wav" }),
      /inputDevice must be a string/u,
    );
    // The helper stays responsive after the refusals.
    assert.deepEqual(await client.request("ping", {}), { pong: true });
  } finally {
    await client.terminate().catch(() => undefined);
    killVoiceHelpers();
  }
});

test("a helper that never answers is killed by the request timeout, and one that exits fails its requests", {
  skip: process.platform === "win32" ? "needs a POSIX shell" : false,
  timeout: 20_000,
}, async () => {
  // A stand-in helper that says ready and then ignores every request (the shape of a wedged helper).
  const silent = spawn("/bin/sh", ["-c", `printf '%s\\n' '{"type":"ready","protocolVersion":${VOICE_HELPER_PROTOCOL_VERSION},"engine":"speechAnalyzer"}'; exec cat >/dev/null`], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const client = createVoiceHelperClient({
    executablePath: "/bin/sh",
    logger: { info() {}, warn() {} },
    onEvent: () => undefined,
    spawnProcess: () => silent,
  });
  const startedAt = Date.now();
  await assert.rejects(client.request("start", { session: SESSION }, { timeoutMs: 500 }), /timed out/u);
  assert.ok(Date.now() - startedAt < 5_000);
  // The timeout killed the process: nothing is left running.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(silent.exitCode !== null || silent.signalCode !== null, "the wedged helper was killed");

  // A binary that speaks an older protocol is refused at ready, before any request is sent.
  const stale = spawn("/bin/sh", ["-c", `printf '%s\\n' '{"type":"ready","protocolVersion":1,"engine":"speechAnalyzer"}'; exec cat >/dev/null`], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const staleClient = createVoiceHelperClient({
    executablePath: "/bin/sh",
    logger: { info() {}, warn() {} },
    onEvent: () => undefined,
    spawnProcess: () => stale,
  });
  await assert.rejects(staleClient.request("start", { session: SESSION }), new RegExp(`protocol 1, expected ${VOICE_HELPER_PROTOCOL_VERSION}`, "u"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(stale.exitCode !== null || stale.signalCode !== null, "the stale helper was killed");
});

test("the controller turns the built helper's real levels into one utterance per pause (scripted text)", {
  skip: helperSkip,
  timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
}, async () => {
  await assertFreshHelper();
  const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-turns-"));
  let controller: ReturnType<typeof createVoiceController> | null = null;
  try {
    const audio = sayWav(dir, "two.wav", "Turn on the lights [[slnc 1500]] and play some music");
    controller = createVoiceController({
      platform: "darwin",
      darwinMajorVersion: 27,
      helperPath: voiceHelperPath,
      createHelper: (hooks) =>
        createVoiceHelperClient({
          executablePath: voiceHelperPath,
          args: VOICE_HELPER_TEST_ARGS,
          logger: { info() {}, warn() {} },
          onEvent: hooks.onEvent,
          onExit: hooks.onExit,
          spawnProcess: () => spawnTestVoiceHelper(),
        }),
      readPreferences: async () => ({ language: "en-US", punctuation: true }),
      testAudioFile: audio,
      testTranscripts: ["Turn on the lights", "and play some music"],
      logger: { info() {}, warn() {} },
    });
    const talker = owner(1);
    const started = await controller.startConversation(talker);
    assert.equal(started.ok, true, JSON.stringify(started));
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    await controller.cancel(talker, started.ok ? started.sessionId : "");
    await controller.dispose();
    const utterances = talker.conversation.filter((event) => event.type === "utterance");
    assert.deepEqual(
      utterances.map((event) => (event.type === "utterance" ? event.text : "")),
      ["Turn on the lights", "and play some music"],
      JSON.stringify(talker.conversation),
    );
    const activity = talker.conversation.filter((event) => event.type === "activity");
    assert.deepEqual(
      activity.map((event) => (event.type === "activity" ? event.speaking : null)),
      [true, false, true, false],
    );
    for (const event of utterances) {
      if (event.type === "utterance") assert.ok(event.endedAt > event.startedAt);
    }
  } finally {
    await controller?.dispose().catch(() => undefined);
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The recognizing path uses Apple's on-device recognizer. Speech recognition can show a macOS
// permission prompt, so it runs only on request, when the authorization is already granted. It is
// an owner check (specs/voice-input.md, "Verification"); agents never set this variable.
test("the built helper recognizes a conversation utterance on device", {
  skip:
    canRunHelper && process.env.ORVLET_VOICE_RECOGNITION_TESTS === "1"
      ? false
      : "set ORVLET_VOICE_RECOGNITION_TESTS=1 (with speech recognition already authorized) to run the real recognizer",
  timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
}, async (t) => {
  await assertFreshHelper();
  const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-recognize-"));
  const events: VoiceHelperEvent[] = [];
  const client = createVoiceHelperClient({
    executablePath: voiceHelperPath,
    args: VOICE_HELPER_TEST_ARGS,
    logger: { info() {}, warn() {} },
    onEvent: (event) => events.push(event),
    spawnProcess: () => spawnTestVoiceHelper(),
  });
  try {
    const audio = sayWav(dir, "hello.wav", "Hello there");
    const status = (await client.request("status", { language: "en-US" })) as { language: { availability: string } };
    if (status.language.availability !== "installed") {
      // Never a vacuous pass: without the language model the recognizer was not exercised.
      t.skip(`on-device recognition for en-US is ${status.language.availability}, not installed; the recognizer was not run`);
      return;
    }
    await client.request("start", { session: SESSION, language: "en-US", punctuation: true, mode: "conversation", audioFile: audio });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const committed = voiceHelperCommitResultSchema.parse(await client.request("commit", { session: SESSION }));
    await client.request("cancel", { session: SESSION });
    assert.match(committed.text.toLowerCase(), /hello/u);
    assert.ok(events.some((event) => event.event === "level"));
  } finally {
    await client.terminate().catch(() => undefined);
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conversation retains the native AEC result and reports fallback only for requested hardware processing", async () => {
  for (const [requested, active] of [[true, false], [false, false], [true, true]]) {
    const fixture = controllerWith((method) => {
      return method === "start" ? { resolvedLanguage: "en-US", voiceProcessing: active } : {};
    }, { readPreferences: async () => ({ language: "en-US", punctuation: true, voiceProcessing: requested }) });
    try {
      const result = await fixture.controller.startConversation(owner(1));
      assert.equal(result.ok, true);
      assert.equal(result.voiceProcessingActive, active);
      assert.equal(result.voiceProcessingFallback ?? false, requested && !active);
    } finally {
      await fixture.controller.dispose();
    }
  }
});

test("wake capture refresh replaces the wake listener and leaves an explicit conversation alone", async () => {
  const fake = fakeWakeController();
  const manager = createWakeWordManager({
    controller: fake.controller,
    readEnabled: async () => true,
    windowCount: () => 1,
    testInput: false,
    onDetected() {},
    onStateChange() {},
    logger: { info() {}, warn() {} },
  });
  try {
    await manager.refresh();
    await manager.refresh();
    assert.deepEqual(fake.calls, ["start"]);
    await manager.refresh(true);
    assert.deepEqual(fake.calls, ["start", "stop", "start"]);
    fake.setPurpose("conversation");
    await manager.refresh(true);
    assert.deepEqual(fake.calls, ["start", "stop", "start"]);
    assert.equal(manager.state(), "paused");
  } finally {
    await manager.dispose();
  }
});
