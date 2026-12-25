// Run with: node --import tsx --test tests/desktop-local-speech-voice.row414.test.ts
// specs/local-speech-routes.md, "Desktop": SenseVoice as a dictation engine (row 414) and voice
// profile recordings (row 1271) in Main's real voice controller with a fake helper (no microphone),
// plus the shared settings and event contracts. The recording reaches SenseVoice or the profile clip
// store, never the Orvlet Engine, and a clip recording is never transcribed or listed as a dictation.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  localSpeechRequestSchema,
  senseVoiceLanguage,
  voiceEventSchema,
  voiceProfileCreateRequestSchema,
  VOICE_PROFILE_CONSENT_STATEMENT,
  type VoiceEvent,
  type VoiceHelperEvent,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createVoiceController, type VoiceSessionOwner } from "../packages/desktop/src/main/voice/voiceController.ts";
import { wakeWordRoute } from "../packages/desktop/src/main/voice/voiceHearingRoute.ts";
import type { VoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const CLIP = "44444444-4444-4444-8444-444444444444";
const WAV_BASE64 = Buffer.from("RIFF fake wav").toString("base64");

function owner(id: number): VoiceSessionOwner & { events: VoiceEvent[] } {
  const events: VoiceEvent[] = [];
  return { id, events, send: (event) => events.push(event) };
}

function controllerFor(
  engine: "senseVoice" | "granite-speech5" | "phonon2" | "ming3-asr" | "onDevice",
  extra: Partial<Parameters<typeof createVoiceController>[0]> = {},
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let hooks: { onEvent(event: VoiceHelperEvent): void } | null = null;
  const helper: VoiceHelperClient = {
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "start") return { resolvedLanguage: "en-US" };
      if (method === "stop") {
        hooks?.onEvent({ type: "event", session: String(params.session), event: "ended", reason: "stopped", text: "", audio: WAV_BASE64 } as VoiceHelperEvent);
        return { text: "" };
      }
      return {};
    },
    engine: () => "speechAnalyzer",
    isRunning: () => true,
    async terminate() {},
  } as unknown as VoiceHelperClient;
  const engineCalls: string[] = [];
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: (h) => {
      hooks = h;
      return helper;
    },
    readPreferences: async () => ({ language: "en-US", punctuation: true, engine }),
    createSessionId: () => SESSION,
    idleShutdownMs: 60_000,
    transcribe: async () => {
      engineCalls.push("engine");
      return "engine text";
    },
    logger: { info() {}, warn() {} },
    ...extra,
  });
  return { controller, calls, engineCalls };
}

test("SenseVoice dictation records, then orvlet speech transcribes; the engine is not used", async () => {
  const heard: Array<{ audio: string; language: string | undefined }> = [];
  const { controller, calls, engineCalls } = controllerFor("senseVoice", {
    transcribeSenseVoice: async (audio, language) => {
      heard.push({ audio: Buffer.from(audio).toString("utf8"), language });
      return "Please summarize the open pull requests.";
    },
  });
  const window = owner(1);
  assert.equal((await controller.start(window)).ok, true);
  assert.equal(calls.find((call) => call.method === "start")?.params.mode, "record");
  assert.deepEqual(await controller.stop(window, SESSION), { ok: true });
  assert.deepEqual(heard, [{ audio: "RIFF fake wav", language: "en-US" }]);
  assert.deepEqual(engineCalls, []);
  assert.deepEqual(window.events, [
    { sessionId: SESSION, type: "transcript", text: "Please summarize the open pull requests.", final: true },
    { sessionId: SESSION, type: "ended", reason: "stopped", text: "Please summarize the open pull requests." },
  ]);
  assert.equal(controller.recentDictations().length, 1);
  await controller.dispose();
});

test("SenseVoice dictation is refused when the build has no local speech, and its failure is shown", async () => {
  const missing = controllerFor("senseVoice");
  const refused = await missing.controller.start(owner(1));
  assert.deepEqual(refused, { ok: false, code: "not_supported", message: "Local speech is not available in this build." });
  assert.equal(missing.calls.length, 0, "the microphone was never started");
  await missing.controller.dispose();

  const failing = controllerFor("senseVoice", {
    transcribeSenseVoice: async () => {
      throw new Error("model-missing: choose the SenseVoice folder in Settings → Voice → Local speech models.");
    },
  });
  const window = owner(1);
  await failing.controller.start(window);
  await failing.controller.stop(window, SESSION);
  assert.deepEqual(window.events.at(-1), {
    sessionId: SESSION,
    type: "ended",
    reason: "error",
    text: "",
    error: { code: "transcription_failed", message: "model-missing: choose the SenseVoice folder in Settings → Voice → Local speech models." },
  });
  await failing.controller.dispose();
});

test("a voice profile recording is kept as a clip for its window, never transcribed or listed", async () => {
  const saved: Array<{ ownerId: number; wav: string }> = [];
  const { controller, calls, engineCalls } = controllerFor("onDevice", {
    saveProfileClip: async (ownerId, wav) => {
      saved.push({ ownerId, wav: Buffer.from(wav).toString("utf8") });
      return { clipId: CLIP, name: "recording-test.wav" };
    },
  });
  const window = owner(7);
  assert.equal((await controller.startProfileRecording(window)).ok, true);
  assert.equal(calls.find((call) => call.method === "start")?.params.mode, "record", "record mode even with the on-device engine");
  assert.equal(controller.micPurpose(), "dictation");
  assert.deepEqual(await controller.stop(owner(8), SESSION), { ok: false, code: "no_session", message: "That dictation session is not running." });
  assert.deepEqual(await controller.stop(window, SESSION), { ok: true });
  assert.deepEqual(saved, [{ ownerId: 7, wav: "RIFF fake wav" }]);
  assert.deepEqual(engineCalls, []);
  assert.deepEqual(window.events, [
    { sessionId: SESSION, type: "ended", reason: "stopped", text: "", clip: { clipId: CLIP, name: "recording-test.wav", source: "recording" } },
  ]);
  assert.equal(voiceEventSchema.safeParse(window.events[0]).success, true);
  assert.deepEqual(controller.recentDictations(), []);
  assert.equal(controller.micPurpose(), null, "the microphone is released");
  await controller.dispose();

  const unsupported = controllerFor("onDevice");
  assert.equal((await unsupported.controller.startProfileRecording(owner(1))).ok, false);
  assert.equal(unsupported.calls.length, 0);
  await unsupported.controller.dispose();
});

test("the wake word and voice mode keep the on-device recognizer when SenseVoice or row 2415 ASR routes dictate", async () => {
  for (const engine of ["senseVoice", "granite-speech5", "phonon2", "ming3-asr"] as const) {
    assert.deepEqual(wakeWordRoute({ language: "en-US", punctuation: true, engine }, true), { kind: "onDevice" });
  }
  const seenRoutes: Array<string | undefined> = [];
  const { controller } = controllerFor("granite-speech5", {
    transcribeSenseVoice: async (_audio, _language, _signal, route) => {
      seenRoutes.push(route);
      return "Granite transcript.";
    },
  });
  const window = owner(2);
  assert.equal((await controller.start(window)).ok, true);
  assert.deepEqual(await controller.stop(window, SESSION), { ok: true });
  assert.deepEqual(seenRoutes, ["granite-speech5"]);
  await controller.dispose();
});

test("settings and request contracts of the local speech routes", () => {
  const parsed = appSettingsSchema.parse({
    voiceDictationEngine: "senseVoice",
    readAloudVoiceSource: "voiceProfile",
    readAloudVoiceProfileId: "vp-12345678-1234-1234-1234-123456789abc",
    readAloudKokoroVoice: "af_heart",
    localSpeechPython: "/opt/venv/bin/python",
    localSpeechKokoroModelPath: "relative/path",
  });
  assert.equal(parsed.voiceDictationEngine, "senseVoice");
  assert.equal(parsed.readAloudVoiceSource, "voiceProfile");
  assert.equal(parsed.readAloudVoiceProfileId, "vp-12345678-1234-1234-1234-123456789abc");
  assert.equal(parsed.localSpeechPython, "/opt/venv/bin/python");
  assert.equal(parsed.localSpeechKokoroModelPath, undefined, "a relative folder is dropped");
  assert.equal(appSettingsSchema.parse({ readAloudKokoroVoice: "../evil" }).readAloudKokoroVoice, undefined);
  assert.equal(appSettingsSchema.parse({ readAloudVoiceProfileId: "vp-../x" }).readAloudVoiceProfileId, undefined);

  assert.equal(localSpeechRequestSchema.safeParse({ route: "kokoro", text: "Hi", voice: "af_heart" }).success, true);
  assert.equal(localSpeechRequestSchema.safeParse({ route: "kokoro", text: "Hi", modelDir: "/tmp" }).success, false, "no model folder from a renderer");
  assert.equal(localSpeechRequestSchema.safeParse({ route: "voiceProfile", text: "Hi", profileId: "../../etc" }).success, false);
  const create = { name: "Me", transcript: "Hello there.", consent: VOICE_PROFILE_CONSENT_STATEMENT, clipId: CLIP };
  assert.equal(voiceProfileCreateRequestSchema.safeParse(create).success, true);
  assert.equal(voiceProfileCreateRequestSchema.safeParse({ ...create, consent: "yes" }).success, false, "only the exact consent statement");
  assert.equal(voiceProfileCreateRequestSchema.safeParse({ ...create, path: "/etc/passwd" }).success, false, "no file path from a renderer");

  assert.equal(senseVoiceLanguage("en-US"), "en");
  assert.equal(senseVoiceLanguage("ja"), "ja");
  assert.equal(senseVoiceLanguage("yue-Hant-HK"), "yue");
  assert.equal(senseVoiceLanguage("de-DE"), "auto");
  assert.equal(senseVoiceLanguage("system"), "auto");
});
