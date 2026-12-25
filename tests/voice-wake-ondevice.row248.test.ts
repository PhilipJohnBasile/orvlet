// Row 248: the "Hey Orvlet" wake word heard by Apple's on-device recognizer (specs/voice-conversation.md,
// "Wake word" and "Verification"). The built test-audio helper (`--allow-test-audio`: it refuses the
// microphone, device listing, permission prompts and model downloads) plays `say`-generated files
// into Main's real voice controller with `recognize: true`, and Main's real wake manager drives it on
// the on-device route, with the language gate active (`testInput: false`).
//
// Owner switch: it runs only with ORVLET_VOICE_RECOGNITION_TESTS=1. Even then it skips, with a
// message and never as a pass, unless the helper's `status` (read without prompting) already reports
// Speech Recognition `granted` or `notRequired` (SpeechAnalyzer on macOS 26 and later) and the
// language `installed`.
// Run with: ORVLET_VOICE_RECOGNITION_TESTS=1 node --import tsx --test tests/voice-wake-ondevice.row248.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { voiceHelperStatusResultSchema, type VoiceWakeWordState } from "../packages/shared/src/index.ts";
import { createVoiceController } from "../packages/desktop/src/main/voice/voiceController.ts";
import { wakeSessionPlan, wakeWordRecognizer } from "../packages/desktop/src/main/voice/voiceHearingRoute.ts";
import { createVoiceHelperClient, type VoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import { createWakeWordManager } from "../packages/desktop/src/main/voice/voiceWakeManager.ts";
import { shouldListenForWakeWord } from "../packages/desktop/src/main/voice/voiceWakeWord.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

const SAY = "/usr/bin/say";
const LANGUAGE = "en-US";
after(() => killVoiceHelpers());

// ── The on-device route and the gate for a test-audio helper (pure, always runs) ──

test("the default engine wakes on the on-device route, and a test-audio helper passes the microphone gate but not the language gate", () => {
  const preferences = { language: LANGUAGE, punctuation: true };
  assert.equal(wakeWordRecognizer(undefined), "onDevice");
  assert.deepEqual(wakeSessionPlan(preferences, { engineAvailable: false, scripted: false }), { ok: true, recognizes: true, fields: {} });
  const base = {
    enabled: true, supported: true, language: "installed" as const, recognizer: "onDevice" as const, testInput: false,
    windowCount: 1, screenLocked: false, suspended: false, sessionActive: false, now: 10_000, lastDetectionAt: null,
  };
  // A test-audio helper reports the microphone as `notRequired`: it never opens one.
  assert.equal(shouldListenForWakeWord({ ...base, microphone: "notRequired" }), "listening");
  assert.equal(shouldListenForWakeWord({ ...base, microphone: "notRequired", language: "downloadable" }), "needsLanguage");
  assert.equal(shouldListenForWakeWord({ ...base, microphone: "notDetermined" }), "needsMicrophone");
  assert.equal(shouldListenForWakeWord({ ...base, microphone: "denied" }), "needsMicrophone");
});

// ── Built helper + Apple's on-device recognizer on generated audio (owner switch) ──

const switchSkip =
  process.env.ORVLET_VOICE_RECOGNITION_TESTS !== "1"
    ? "set ORVLET_VOICE_RECOGNITION_TESTS=1 (with speech recognition already authorized, or macOS 26+) to run the on-device recognizer"
    : process.platform !== "darwin" || !existsSync(SAY) || !voiceHelperBuilt
      ? "needs macOS, /usr/bin/say and the built voice helper (pnpm --dir packages/desktop prepare:voice)"
      : false;

function sayWav(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  const result = spawnSync(SAY, ["--data-format=LEI16@16000", "-o", path, text], { timeout: 20_000 });
  assert.equal(result.status, 0, String(result.stderr));
  return path;
}

/** Why this Mac cannot run the on-device recognizer now, from the helper's status (no prompt), or null. */
async function recognizerUnavailable(): Promise<string | null> {
  const client = createVoiceHelperClient({
    executablePath: voiceHelperPath,
    args: VOICE_HELPER_TEST_ARGS,
    logger: { info() {}, warn() {} },
    onEvent() {},
    spawnProcess: () => spawnTestVoiceHelper(),
  });
  try {
    const status = voiceHelperStatusResultSchema.parse(await client.request("status", { language: LANGUAGE }));
    if (status.speechRecognition !== "granted" && status.speechRecognition !== "notRequired") {
      return `Speech Recognition is ${status.speechRecognition} (it must already be granted; this test never asks)`;
    }
    if (status.language.availability !== "installed") {
      return `on-device recognition for ${LANGUAGE} is ${status.language.availability}, not installed`;
    }
    return null;
  } finally {
    await client.terminate().catch(() => undefined);
  }
}

/**
 * Main's real wake manager and voice controller on one audio file. The helper client is wrapped only
 * to record what the recognizer heard (commit results and live transcripts), for the diagnostics and
 * the non-vacuous checks; nothing else is changed.
 */
async function wakeOnFile(audioFile: string, waitMs: number) {
  // The default transcription engine (none chosen): the on-device recognizer.
  const preferences = { language: LANGUAGE, punctuation: true };
  const heard: string[] = [];
  const states: VoiceWakeWordState[] = [];
  const startParams: Array<Record<string, unknown>> = [];
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: voiceHelperPath,
    createHelper: (hooks): VoiceHelperClient => {
      const client = createVoiceHelperClient({
        executablePath: voiceHelperPath,
        args: VOICE_HELPER_TEST_ARGS,
        logger: { info() {}, warn() {} },
        onEvent: (event) => {
          if (event.event === "transcript" && event.text.trim()) heard.push(`partial: ${event.text}`);
          hooks.onEvent(event);
        },
        onExit: hooks.onExit,
        spawnProcess: () => spawnTestVoiceHelper(),
      });
      return {
        async request(method, params, options) {
          if (method === "start") startParams.push(params);
          const result = await client.request(method, params, options);
          const text = (result as { text?: unknown } | null)?.text;
          if (method === "commit" && typeof text === "string" && text.trim()) heard.push(`commit: ${text}`);
          return result;
        },
        engine: () => client.engine(),
        isRunning: () => client.isRunning(),
        terminate: (code, message) => client.terminate(code, message),
      };
    },
    readPreferences: async () => preferences,
    // Only ever an audio file: the microphone is not touched.
    testAudioFile: audioFile,
    logger: { info() {}, warn() {} },
  });
  let detectedAt: number | null = null;
  const startedAt = Date.now();
  const manager = createWakeWordManager({
    controller,
    readEnabled: async () => true,
    // As in voiceMain.ts: the recognizer follows the chosen transcription engine.
    readRecognizer: async () => wakeWordRecognizer(undefined),
    windowCount: () => 1,
    // Not the scripted test mode: the microphone and language gates run on the helper's real status.
    testInput: false,
    onDetected: () => {
      detectedAt ??= Date.now() - startedAt;
    },
    onStateChange: (state) => states.push(state),
    logger: { info() {}, warn() {} },
  });
  try {
    await manager.refresh();
    const deadline = Date.now() + waitMs;
    while (detectedAt === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    return { detectedAt: detectedAt as number | null, heard, states, startParams, purposeAfter: controller.micPurpose() };
  } finally {
    await manager.dispose();
    await controller.dispose();
    killVoiceHelpers();
  }
}

test("Main's wake manager on the on-device route wakes Orvlet from a recorded phrase, and not from another name", { skip: switchSkip, timeout: 120_000 }, async (t) => {
  assert.equal(await voiceHelperProblem(), null);
  const unavailable = await recognizerUnavailable();
  if (unavailable) {
    // Never a vacuous pass: without the recognizer this test proves nothing.
    t.skip(`the on-device recognizer cannot run here: ${unavailable}`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "orvlet-wake-ondevice-"));
  try {
    const wake = sayWav(dir, "wake.wav", "Good morning. [[slnc 1500]] Hey Orvlet! [[slnc 2500]]");
    const woke = await wakeOnFile(wake, 30_000);
    t.diagnostic(`wake file heard: ${JSON.stringify(woke.heard)}; states ${JSON.stringify(woke.states)}; detected after ${String(woke.detectedAt)} ms`);
    assert.equal(woke.startParams[0]?.recognize, true, "the listener used the on-device recognizer");
    assert.equal(woke.startParams[0]?.mode, "conversation");
    assert.equal(woke.states[0], "listening", "the manager's gate allowed listening on the helper's real status");
    assert.ok(woke.detectedAt !== null, `the phrase woke Orvlet (heard ${JSON.stringify(woke.heard)})`);
    assert.ok(woke.states.includes("paused"), "the detection paused the listener");
    assert.equal(woke.purposeAfter, null, "the listener released the helper session");

    const other = sayWav(dir, "other.wav", "Hey Arthur, good morning. [[slnc 2500]]");
    const stayed = await wakeOnFile(other, 12_000);
    t.diagnostic(`other file heard: ${JSON.stringify(stayed.heard)}; states ${JSON.stringify(stayed.states)}`);
    assert.equal(stayed.startParams[0]?.recognize, true);
    assert.equal(stayed.states[0], "listening");
    assert.ok(stayed.heard.length >= 1, "the recognizer heard the other utterance (not a silent pass)");
    assert.equal(stayed.detectedAt, null, "another name does not wake Orvlet");
  } finally {
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
});
