// Tests for M5 Max / macOS 27.2.1 Voice Hardware Unlock deliverables:
// 1. Hardware voice processing preference/controller param & CLI flag
// 2. SpeechTranscriber 9 EN locales & SpeechDetector ANE VAD activity transitions
// 3. Opt-in Apple Personal Voice engine option & media service endpoints
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import {
  VOICE_HELPER_PROTOCOL_VERSION,
  resolveVoicePreferences,
  type VoiceConversationEvent,
  type VoiceHelperEvent,
} from "../packages/shared/src/voiceInput.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createVoiceController } from "../packages/desktop/src/main/voice/voiceController.ts";
import { createVoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";

const execFileAsync = promisify(execFile);
const BUILT_VOICE_HELPER = resolve("packages/desktop/resources/voice/orvlet-voice");
const hasVoiceHelper = process.platform === "darwin" && existsSync(BUILT_VOICE_HELPER);

test("resolveVoicePreferences defaults voiceProcessingEnabled to false and respects opt-in true", () => {
  assert.equal(resolveVoicePreferences({}).voiceProcessingEnabled, false);
  assert.equal(resolveVoicePreferences({ voiceProcessingEnabled: true }).voiceProcessingEnabled, true);
  assert.equal(resolveVoicePreferences({ voiceProcessingEnabled: false }).voiceProcessingEnabled, false);
});

test("buildOrvletEngineOptions defaults allowPersonalVoice to false and passes opt-in true", () => {
  const off = buildOrvletEngineOptions({}, "/tmp/data", "/tmp/home");
  assert.equal(off.allowPersonalVoice, false);
  const on = buildOrvletEngineOptions({ readAloudAllowPersonalVoice: true }, "/tmp/data", "/tmp/home");
  assert.equal(on.allowPersonalVoice, true);
});

test("voiceController forwards voiceProcessing param and handles native SpeechDetector activity events", async () => {
  const startedParams: Array<Record<string, unknown>> = [];
  const committed: string[] = [];
  const events: VoiceConversationEvent[] = [];
  let onEvent: ((event: VoiceHelperEvent) => void) | undefined;

  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    logger: { info() {}, warn() {} },
    now: () => 1_000,
    createSessionId: () => "3f2b8c1e-0000-4000-8000-000000000099",
    readPreferences: async () => ({
      language: "en-GB",
      punctuation: true,
      engine: "onDevice",
      voiceProcessing: true,
    }),
    createHelper(hooks) {
      onEvent = hooks.onEvent;
      return {
        engine: () => "speechAnalyzer",
        isRunning: () => true,
        terminate: async () => undefined,
        request: async (method, params) => {
          if (method === "start") {
            startedParams.push(params);
            return { resolvedLanguage: "en-GB", input: "default", vocabularyTerms: 0, voiceProcessing: true };
          }
          if (method === "commit") {
            committed.push(String(params.session));
            return { text: "Hello from UK English" };
          }
          return {};
        },
      };
    },
  });

  const owner = {
    id: 1,
    send() {},
    sendConversation(event: VoiceConversationEvent) {
      events.push(event);
    },
  };

  const started = await controller.startConversation(owner);
  assert.equal(started.ok, true);
  assert.equal(startedParams[0]?.voiceProcessing, true);
  assert.equal(startedParams[0]?.language, "en-GB");

  // Native ANE SpeechDetector emits speech start + speech end without waiting for 800 ms dBFS tail.
  onEvent?.({
    type: "event",
    session: "3f2b8c1e-0000-4000-8000-000000000099",
    event: "activity",
    speaking: true,
    source: "speechDetector",
    atMs: 50,
  });
  onEvent?.({
    type: "event",
    session: "3f2b8c1e-0000-4000-8000-000000000099",
    event: "activity",
    speaking: false,
    source: "speechDetector",
    atMs: 650,
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(committed.length, 1);
  assert.equal(events[0]?.type, "activity");
  assert.equal(events[0]?.type === "activity" && events[0].speaking, true);
  assert.equal(events[1]?.type, "activity");
  assert.equal(events[1]?.type === "activity" && events[1].speaking, false);
  assert.equal(events[2]?.type, "utterance");
  assert.equal(events[2]?.type === "utterance" && events[2].text, "Hello from UK English");

  await controller.cancel(owner, "3f2b8c1e-0000-4000-8000-000000000099");
});

test(
  "built orvlet-voice exposes all 9 pre-installed EN locales and recognizes en-GB without network",
  { skip: !hasVoiceHelper },
  async (t) => {
    const work = await mkdtemp(join(tmpdir(), "orvlet-voice-hw-"));
    t.after(() => rm(work, { recursive: true, force: true }));
    const wavPath = join(work, "uk.wav");
    await execFileAsync("/usr/bin/say", [
      "-v",
      "Daniel",
      "-o",
      wavPath,
      "--data-format=LEI16@16000",
      "Testing British English speech transcription.",
    ]);

    const events: VoiceHelperEvent[] = [];
    const client = createVoiceHelperClient({
      executablePath: BUILT_VOICE_HELPER,
      args: ["--allow-test-audio", "--voice-processing", "--exit-after", "30"],
      logger: { info() {}, warn() {} },
      onEvent: (event) => events.push(event),
    });
    t.after(() => client.terminate("stopped", "test cleanup").catch(() => undefined));

    const status = (await client.request("status", { language: "en-GB" })) as {
      language: { availability: string; resolved?: string };
    };
    assert.equal(status.language.availability, "installed");
    assert.equal(status.language.resolved, "en-GB");

    const languages = (await client.request("languages", {})) as {
      languages: Array<{ id: string; installed: boolean }>;
    };
    const installedEn = new Set(languages.languages.filter((l) => l.installed && l.id.startsWith("en-")).map((l) => l.id));
    for (const locale of ["en-AU", "en-CA", "en-GB", "en-IE", "en-IN", "en-NZ", "en-SG", "en-US", "en-ZA"]) {
      assert.ok(installedEn.has(locale), `expected ${locale} pre-installed via SpeechTranscriber`);
    }

    const session = "3f2b8c1e-0000-4000-8000-000000000077";
    const startRes = (await client.request("start", {
      session,
      language: "en-GB",
      punctuation: true,
      audioFile: wavPath,
    })) as { resolvedLanguage: string; voiceProcessing?: boolean };
    assert.equal(startRes.resolvedLanguage, "en-GB");
    assert.equal(startRes.voiceProcessing, false);

    // Wait briefly for test audio transcription to complete before stopping.
    for (let i = 0; i < 40; i += 1) {
      if (events.some((e) => e.event === "transcript" && /British/i.test(e.text))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const stopped = (await client.request("stop", { session })) as { text: string };
    assert.match(stopped.text, /British/i);
    assert.equal(VOICE_HELPER_PROTOCOL_VERSION, 6);
  },
);

test("OrvletEngineMediaService handles personal voice status, explicit authorization, and voice list", async (t) => {
  const seen: Array<{ method: string; url: string }> = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    if (req.url === "/v1/audio/personal-voice/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authorization: "notDetermined" }));
      return;
    }
    if (req.url === "/v1/audio/personal-voice/authorize" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authorization: "authorized" }));
      return;
    }
    if (req.url === "/v1/audio/voices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: 1, isPersonalVoice: false },
            { id: "com.apple.speech.personal.alice", name: "Alice", language: "en-US", quality: 3, isPersonalVoice: true },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const media = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: `http://127.0.0.1:${addr.port}/v1`, token: "tok" }),
  });

  assert.equal(await media.getPersonalVoiceAuthorization(), "notDetermined");
  assert.equal(await media.authorizePersonalVoice(), "authorized");
  const voices = await media.listVoices();
  assert.equal(voices[1]?.isPersonalVoice, true);
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url}`),
    [
      "GET /v1/audio/personal-voice/status",
      "POST /v1/audio/personal-voice/authorize",
      "GET /v1/audio/voices",
    ],
  );
});
