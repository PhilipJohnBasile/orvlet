// Row 248: the "Hey Orvlet" wake word heard through the Orvlet Engine (specs/voice-conversation.md,
// "Wake word"). The fake-helper tests check routing and gating; the real test drives the built voice
// helper on `say`-generated audio files (never the microphone, no speech-recognition permission)
// and transcribes each committed utterance with the real engine's local Whisper. It runs only when
// ORVLET_ENGINE_TEST_BINARY (a built engine) and ORVLET_VOICE_TEST_WHISPER_CT2 (a CTranslate2
// Whisper folder already on this Mac) are set.
// Run with: node --import tsx --test tests/voice-wake-engine.row248.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { VoiceHelperEvent, VoiceMicPurpose, VoiceStatus } from "../packages/shared/src/index.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createVoiceController } from "../packages/desktop/src/main/voice/voiceController.ts";
import { conversationHearing, wakeWordRecognizer, wakeWordRoute } from "../packages/desktop/src/main/voice/voiceHearingRoute.ts";
import { createVoiceHelperClient, type VoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import { createWakeWordManager } from "../packages/desktop/src/main/voice/voiceWakeManager.ts";
import { shouldListenForWakeWord, type WakeWordGateInput } from "../packages/desktop/src/main/voice/voiceWakeWord.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const SAY = "/usr/bin/say";
after(() => killVoiceHelpers());

// ── Routing and gating (pure) ──

test("the wake word follows the transcription engine; only on-device recognition needs the language model", () => {
  assert.deepEqual(wakeWordRoute({ language: "en-US", punctuation: true }, false), { kind: "onDevice" });
  assert.deepEqual(wakeWordRoute({ language: "en-US", punctuation: true, engine: "orvletEngine" }, true), { kind: "engine" });
  assert.deepEqual(wakeWordRoute({ language: "en-US", punctuation: true, engine: "orvletEngine" }, false), { kind: "refused", code: "not_supported" });
  assert.deepEqual(
    wakeWordRoute({ language: "en-US", punctuation: true, engine: "localWhisper", whisperModelPath: "/m/whisper" }, true),
    { kind: "engine", whisperModelPath: "/m/whisper" },
  );
  // Local Whisper needs only the checkpoint: Main's level detection makes the turns, not Silero.
  assert.deepEqual(wakeWordRoute({ language: "en-US", punctuation: true, engine: "localWhisper" }, true), { kind: "refused", code: "model_missing" });
  assert.equal(wakeWordRecognizer("localWhisper"), "engine");
  assert.equal(wakeWordRecognizer("orvletEngine"), "engine");
  assert.equal(wakeWordRecognizer("onDevice"), "onDevice");
  assert.equal(wakeWordRecognizer(undefined), "onDevice");

  const base: WakeWordGateInput = {
    enabled: true, supported: true, microphone: "granted", language: "downloadable", testInput: false,
    windowCount: 1, screenLocked: false, suspended: false, sessionActive: false, now: 10_000, lastDetectionAt: null,
  };
  assert.equal(shouldListenForWakeWord(base), "needsLanguage");
  assert.equal(shouldListenForWakeWord({ ...base, recognizer: "onDevice" }), "needsLanguage");
  assert.equal(shouldListenForWakeWord({ ...base, recognizer: "engine" }), "listening");
  // The microphone permission is still required, and never prompted for.
  assert.equal(shouldListenForWakeWord({ ...base, recognizer: "engine", microphone: "notDetermined" }), "needsMicrophone");

  assert.deepEqual(conversationHearing({ testTranscripts: true, streams: false, recognizes: false, preferences: { language: "en", punctuation: true } }), { engine: "testScript" });
  assert.deepEqual(
    conversationHearing({ testTranscripts: false, streams: true, recognizes: false, preferences: { language: "en", punctuation: true, whisperModelPath: "/models/faster-whisper-base" } }),
    { engine: "localWhisper", model: "faster-whisper-base" },
  );
  assert.deepEqual(conversationHearing({ testTranscripts: false, streams: false, recognizes: true, preferences: { language: "en", punctuation: true } }), { engine: "onDevice" });
  assert.deepEqual(conversationHearing({ testTranscripts: false, streams: false, recognizes: false, preferences: { language: "en", punctuation: true } }), { engine: "orvletEngine" });
});

test("the wake manager asks for the language model only when the on-device recognizer hears", async () => {
  const states: string[] = [];
  let starts = 0;
  let purpose: VoiceMicPurpose | null = null;
  const status: VoiceStatus = {
    supported: true, microphone: "granted", speechRecognition: "notRequired", inputSource: "microphone",
    language: { requested: "en-US", resolved: "en-US", availability: "downloadable" },
  };
  let recognizer: "onDevice" | "engine" = "onDevice";
  const manager = createWakeWordManager({
    controller: {
      micPurpose: () => purpose,
      getStatus: async () => status,
      startWakeListening: async () => { starts += 1; purpose = "wakeWord"; return true; },
      stopWakeListening: async () => { purpose = null; },
    },
    readEnabled: async () => true,
    readRecognizer: async () => recognizer,
    windowCount: () => 1,
    testInput: false,
    onDetected() {},
    onStateChange: (state) => states.push(state),
    logger: { info() {}, warn() {} },
  });
  await manager.refresh();
  assert.deepEqual(states, ["needsLanguage"]);
  assert.equal(starts, 0);
  recognizer = "engine";
  await manager.refresh();
  assert.deepEqual(states, ["needsLanguage", "listening"]);
  assert.equal(starts, 1);
  await manager.dispose();
});

// ── Controller with a fake helper ──

function fakeHelper(respond: (method: string) => unknown) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let emit: (event: VoiceHelperEvent) => void = () => undefined;
  const factory = (hooks: { onEvent(event: VoiceHelperEvent): void; onExit(): void }): VoiceHelperClient => {
    emit = hooks.onEvent;
    return {
      async request(method, params) {
        calls.push({ method, params });
        return respond(method);
      },
      engine: () => "speechAnalyzer",
      isRunning: () => true,
      async terminate() {},
    };
  };
  return { factory, calls, emit: (event: VoiceHelperEvent) => emit(event) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const SPEECH = [-20, -22, -18, -21, -19];
const PAUSE = Array<number>(9).fill(-90);

test("with local Whisper the wake listener records and has the engine transcribe each utterance with the checkpoint", async () => {
  const fake = fakeHelper((method) => (method === "start" ? { resolvedLanguage: "en-US" } : method === "commit" ? { text: "", audio: "UklGRgAAAAA=" } : {}));
  const heard = ["good morning", "Hey, Orvlet."];
  const transcribed: Array<{ language: string | undefined; model: string | undefined }> = [];
  const clock = { now: 1_000_000 };
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: fake.factory,
    readPreferences: async () => ({ language: "en-US", punctuation: true, engine: "localWhisper", whisperModelPath: "/models/whisper" }),
    transcribe: async (_audio, language, _signal, model) => {
      transcribed.push({ language, model });
      return heard.shift() ?? "";
    },
    createSessionId: () => SESSION,
    now: () => clock.now,
    logger: { info() {}, warn() {} },
  });
  const detections: number[] = [];
  assert.equal(await controller.startWakeListening({ onDetected: () => detections.push(1), onEnded() {} }), true);
  assert.equal(fake.calls.at(-1)?.params.recognize, false, "no on-device recognizer, so no speech-recognition permission");
  const utterance = () => {
    for (const db of [...SPEECH, ...PAUSE]) {
      clock.now += 100;
      fake.emit({ type: "event", session: SESSION, event: "level", db });
    }
  };
  utterance();
  for (let index = 0; index < 5; index += 1) await flush();
  assert.deepEqual(detections, []);
  utterance();
  for (let index = 0; index < 5; index += 1) await flush();
  assert.deepEqual(detections, [1]);
  assert.deepEqual(transcribed, [
    { language: "en-US", model: "/models/whisper" },
    { language: "en-US", model: "/models/whisper" },
  ]);
  assert.equal(controller.micPurpose(), null, "the detection ended the listener");

  // Local Whisper without a checkpoint never starts the helper.
  const missing = fakeHelper(() => ({ resolvedLanguage: "en-US" }));
  const refused = createVoiceController({
    platform: "darwin", darwinMajorVersion: 27, helperPath: "/fake/orvlet-voice", createHelper: missing.factory,
    readPreferences: async () => ({ language: "en-US", punctuation: true, engine: "localWhisper" }),
    transcribe: async () => "",
    logger: { info() {}, warn() {} },
  });
  assert.equal(await refused.startWakeListening({ onDetected() {}, onEnded() {} }), false);
  assert.deepEqual(missing.calls, []);
  await controller.dispose();
  await refused.dispose();
});

// ── Built helper + real engine Whisper on generated audio ──

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY;
const WHISPER = process.env.ORVLET_VOICE_TEST_WHISPER_CT2;
const realSkip =
  process.platform === "darwin" && existsSync(SAY) && voiceHelperBuilt && ENGINE && existsSync(ENGINE) && WHISPER && existsSync(join(WHISPER, "model.bin"))
    ? false
    : "set ORVLET_ENGINE_TEST_BINARY and ORVLET_VOICE_TEST_WHISPER_CT2 (and build the voice helper) to run the real engine";

function sayWav(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  const result = spawnSync(SAY, ["--data-format=LEI16@16000", "-o", path, text]);
  assert.equal(result.status, 0, String(result.stderr));
  return path;
}

async function listenToFile(audioFile: string, transcribe: (audio: Uint8Array, language: string | undefined, signal: AbortSignal, model?: string) => Promise<string>, waitMs: number) {
  const heard: string[] = [];
  const controller = createVoiceController({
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
    readPreferences: async () => ({ language: "en", punctuation: true, engine: "localWhisper", whisperModelPath: WHISPER! }),
    transcribe: async (audio, language, signal, model) => {
      const text = await transcribe(audio, language, signal, model);
      heard.push(text);
      return text;
    },
    // Only ever an audio file: the microphone is not touched.
    testAudioFile: audioFile,
    logger: { info() {}, warn() {} },
  });
  let detectedAt: number | null = null;
  const startedAt = Date.now();
  try {
    assert.equal(await controller.startWakeListening({ onDetected: () => (detectedAt = Date.now() - startedAt), onEnded() {} }), true);
    const deadline = Date.now() + waitMs;
    while (detectedAt === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    return { detectedAt: detectedAt as number | null, heard, purposeAfter: controller.micPurpose() };
  } finally {
    await controller.dispose();
    killVoiceHelpers();
  }
}

test("the built helper and the engine's local Whisper wake Orvlet from a recorded phrase, and not from another name", { skip: realSkip, timeout: 240_000 }, async (t) => {
  assert.equal(await voiceHelperProblem(), null);
  const dir = mkdtempSync(join(tmpdir(), "orvlet-wake-engine-"));
  const home = mkdtempSync(join(tmpdir(), "orvlet-wake-engine-home-"));
  const token = "a".repeat(64);
  const engine = await startOrvletEngineProcess({
    executablePath: ENGINE!,
    token,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 60_000,
  });
  try {
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token, generation: 1 }),
    });
    // The production dictation transcriber's request: the WAV, its language and the checkpoint.
    const transcribe = async (audio: Uint8Array, language: string | undefined, signal: AbortSignal, whisperModelPath?: string) =>
      (await media.transcribe({ audio, fileName: "dictation.wav", ...(language ? { language } : {}), ...(whisperModelPath ? { whisperModelPath } : {}), signal })).text;

    const wake = sayWav(dir, "wake.wav", "Good morning. [[slnc 1500]] Hey Orvlet! [[slnc 2000]]");
    const woke = await listenToFile(wake, transcribe, 30_000);
    t.diagnostic(`wake file heard: ${JSON.stringify(woke.heard)}, detected after ${String(woke.detectedAt)} ms`);
    assert.ok(woke.detectedAt !== null, `the phrase woke Orvlet (heard ${JSON.stringify(woke.heard)})`);
    assert.ok(woke.heard.length >= 2, "the first utterance was heard and dropped before the phrase");
    assert.equal(woke.purposeAfter, null, "the listener released the helper session on detection");

    const other = sayWav(dir, "other.wav", "Hey Arthur, good morning. [[slnc 2000]]");
    const stayed = await listenToFile(other, transcribe, 12_000);
    t.diagnostic(`other file heard: ${JSON.stringify(stayed.heard)}`);
    assert.ok(stayed.heard.length >= 1, "the utterance was transcribed");
    assert.equal(stayed.detectedAt, null, "another name does not wake Orvlet");
  } finally {
    await engine.stop();
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
