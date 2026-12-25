// Local Whisper with Silero VAD for voice mode (specs/voice-silero-whisper-v153-row1124.md): the
// settings and wire contracts, the engine realtime connector against a scripted socket, the
// controller's streaming conversation with a fake helper, and (opt-in) the whole path with the real
// built voice helper streaming a `say` file into the real Orvlet Engine process, which runs a Whisper
// checkpoint and a Silero VAD model already on this Mac. The microphone is never opened, no
// permission prompt is shown and nothing is downloaded.
// Real path: ORVLET_ENGINE_TEST_WHISPER_CT2=<faster-whisper folder> ORVLET_ENGINE_TEST_SILERO_VAD=<.mlmodelc>
//   pnpm exec tsx --test tests/desktop-voice-local-whisper.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  removeFillerWords,
  resolveVoicePreferences,
  voiceHelperEventSchema,
  type VoiceConversationEvent,
  type VoiceEvent,
  type VoiceHelperEvent,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import {
  connectEngineRealtimeTranscription,
  engineRealtimeSocketUrl,
  type EngineRealtimeEvent,
  type EngineRealtimeSession,
  type EngineRealtimeSocket,
} from "../packages/desktop/src/main/voice/engineRealtimeTranscription.ts";
import { createVoiceController, type VoiceSessionOwner } from "../packages/desktop/src/main/voice/voiceController.ts";
import { createVoiceHelperClient, type VoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import type { RealtimeTranscriptionRequest } from "../packages/desktop/src/main/voice/voiceControllerTypes.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const SESSION_2 = "22222222-2222-4222-8222-222222222222";
const SAY = "/usr/bin/say";

after(() => killVoiceHelpers());

/** A Whisper checkpoint folder and a .mlmodelc folder with the files the connector checks for. */
function fakeModels(): { root: string; whisper: string; vad: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orvlet-local-whisper-")));
  const whisper = join(root, "faster-whisper-base");
  mkdirSync(whisper);
  for (const name of ["model.bin", "config.json", "tokenizer.json"]) writeFileSync(join(whisper, name), "{}");
  const vad = join(root, "silero-vad.mlmodelc");
  mkdirSync(vad);
  writeFileSync(join(vad, "model.mil"), "");
  return { root, whisper, vad };
}

// ── Contracts ──

test("settings keep the local Whisper engine and absolute model folders, and drop anything else", () => {
  const parsed = appSettingsSchema.parse({
    voiceDictationEngine: "localWhisper",
    voiceWhisperModelPath: "/models/faster-whisper-base",
    voiceSileroVadModelPath: "/models/silero.mlmodelc",
  });
  assert.equal(parsed.voiceDictationEngine, "localWhisper");
  assert.equal(parsed.voiceWhisperModelPath, "/models/faster-whisper-base");
  const relative = appSettingsSchema.parse({ voiceWhisperModelPath: "models/whisper", voiceDictationEngine: "mlxAudio" });
  assert.equal(relative.voiceWhisperModelPath, undefined);
  assert.equal(relative.voiceDictationEngine, undefined);
  const preferences = resolveVoicePreferences({
    voiceDictationEngine: "localWhisper",
    voiceWhisperModelPath: " /models/w ",
    voiceSileroVadModelPath: "relative.mlmodelc",
  });
  assert.equal(preferences.engine, "localWhisper");
  assert.equal(preferences.whisperModelPath, "/models/w");
  assert.equal(preferences.vadModelPath, undefined);
  assert.equal(resolveVoicePreferences({ voiceDictationEngine: "nonsense" }).engine, "onDevice");
});

test("the helper's audio event carries bounded base64 PCM only", () => {
  const ok = (event: unknown) => voiceHelperEventSchema.safeParse(event).success;
  assert.equal(ok({ type: "event", session: "s", event: "audio", pcm: Buffer.alloc(3200).toString("base64") }), true);
  assert.equal(ok({ type: "event", session: "s", event: "audio", pcm: Buffer.alloc(40_000).toString("base64") }), false);
  assert.equal(ok({ type: "event", session: "s", event: "audio", pcm: "not base64!" }), false);
});

// ── Connector ──

/** Waits (bounded) for the connector's file checks to finish and its socket to exist. */
async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition() && waited < 5_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), "condition reached");
}

class ScriptedSocket implements EngineRealtimeSocket {
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closed.push({ code, reason });
  }
  open(): void {
    this.readyState = 1;
    for (const listener of this.listeners.get("open") ?? []) listener({});
  }
  receive(event: Record<string, unknown>): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: JSON.stringify(event) });
  }
}

test("the connector opens the engine's realtime route with the token, configures Silero and maps events", async () => {
  const models = fakeModels();
  try {
    assert.equal(
      engineRealtimeSocketUrl("http://127.0.0.1:4567/v1", "/m/w"),
      "ws://127.0.0.1:4567/v1/realtime?model=%2Fm%2Fw",
    );
    assert.throws(() => engineRealtimeSocketUrl("http://example.com/v1", "/m/w"), /loopback/u);
    let socket: ScriptedSocket | null = null;
    const events: EngineRealtimeEvent[] = [];
    const abort = new AbortController();
    const connecting = connectEngineRealtimeTranscription({
      endpoint: { baseUrl: "http://127.0.0.1:4567/v1", token: "t".repeat(64) },
      whisperModelPath: models.whisper,
      vadModelPath: models.vad,
      signal: abort.signal,
      onEvent: (event) => events.push(event),
      createSocket: (url, headers) => (socket = new ScriptedSocket(url, headers)),
    });
    await until(() => socket !== null);
    const live = socket as unknown as ScriptedSocket;
    assert.ok(live, "socket created");
    assert.equal(live.headers.Authorization, `Bearer ${"t".repeat(64)}`);
    assert.ok(live.url.startsWith("ws://127.0.0.1:4567/v1/realtime?model="));
    live.open();
    const format = { type: "audio/pcm", rate: 16_000 };
    live.receive({ type: "session.created", session: { model: models.whisper, audio: { input: { format } } } });
    const update = live.sent[0] as { type: string; session: { audio: { input: { turn_detection: Record<string, unknown> } } } };
    assert.equal(update.type, "session.update");
    assert.equal(update.session.audio.input.turn_detection.type, "server_vad");
    assert.equal(update.session.audio.input.turn_detection.model, models.vad);
    live.receive({
      type: "session.updated",
      session: { model: models.whisper, audio: { input: { format, turn_detection: { type: "server_vad", model: models.vad } } } },
    });
    const session = await connecting;
    session.appendPcm16(new Uint8Array([1, 0, 2, 0]));
    assert.equal(live.sent.at(-1)?.type, "input_audio_buffer.append");
    assert.equal(live.sent.at(-1)?.audio, "AQACAA==");
    assert.throws(() => session.appendPcm16(new Uint8Array(3)), /PCM16/u);
    live.receive({ type: "input_audio_buffer.speech_started", audio_start_ms: 700, item_id: "item_1" });
    live.receive({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", delta: "Turn on" });
    live.receive({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 2_100, item_id: "item_1" });
    live.receive({ type: "input_audio_buffer.committed", item_id: "item_1" });
    live.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_1", transcript: "Turn on the lights." });
    assert.deepEqual(events, [
      { type: "speechStarted", audioStartMs: 700 },
      { type: "transcriptDelta", delta: "Turn on" },
      { type: "speechStopped", audioEndMs: 2_100 },
      { type: "transcriptCompleted", text: "Turn on the lights." },
    ]);
    live.receive({ type: "error", error: { message: "The Silero VAD model could not be loaded by Core ML." } });
    assert.deepEqual(events.at(-1), { type: "error", message: "The Silero VAD model could not be loaded by Core ML." });
    assert.equal(live.closed.length, 1);
  } finally {
    rmSync(models.root, { recursive: true, force: true });
  }
});

test("the connector refuses missing model folders before opening a socket and a session for another model", async () => {
  const models = fakeModels();
  try {
    let opened = 0;
    const base = {
      endpoint: { baseUrl: "http://127.0.0.1:4567/v1", token: "t".repeat(64) },
      signal: new AbortController().signal,
      onEvent() {},
      createSocket: (url: string, headers: Record<string, string>) => {
        opened += 1;
        return new ScriptedSocket(url, headers);
      },
    };
    await assert.rejects(
      connectEngineRealtimeTranscription({ ...base, whisperModelPath: models.vad, vadModelPath: models.vad }),
      /model\.bin, config\.json and tokenizer\.json/u,
    );
    await assert.rejects(
      connectEngineRealtimeTranscription({ ...base, whisperModelPath: models.whisper, vadModelPath: models.whisper }),
      /\.mlmodelc/u,
    );
    await assert.rejects(
      connectEngineRealtimeTranscription({ ...base, whisperModelPath: "relative", vadModelPath: models.vad }),
      /Settings → Voice/u,
    );
    assert.equal(opened, 0);
    let socket: ScriptedSocket | null = null;
    const connecting = connectEngineRealtimeTranscription({
      ...base,
      whisperModelPath: models.whisper,
      vadModelPath: models.vad,
      createSocket: (url, headers) => (socket = new ScriptedSocket(url, headers)),
    });
    await until(() => socket !== null);
    const live = socket as unknown as ScriptedSocket;
    live.open();
    live.receive({ type: "session.created", session: { model: "/other", audio: { input: { format: { type: "audio/pcm", rate: 16_000 } } } } });
    await assert.rejects(connecting, /different Whisper checkpoint/u);
  } finally {
    rmSync(models.root, { recursive: true, force: true });
  }
});

// ── Controller with a fake helper and a scripted realtime session ──

type RecordingOwner = VoiceSessionOwner & { events: VoiceEvent[]; conversation: VoiceConversationEvent[] };

function owner(id: number): RecordingOwner {
  const events: VoiceEvent[] = [];
  const conversation: VoiceConversationEvent[] = [];
  return { id, events, conversation, send: (event) => events.push(event), sendConversation: (event) => conversation.push(event) };
}

function fakeHelper(respond: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let emit: ((event: VoiceHelperEvent) => void) | null = null;
  const factory = (hooks: { onEvent(event: VoiceHelperEvent): void; onExit(): void }): VoiceHelperClient => {
    emit = hooks.onEvent;
    return {
      async request(method, params) {
        calls.push({ method, params });
        return await respond(method, params);
      },
      engine: () => "speechAnalyzer",
      isRunning: () => true,
      async terminate() {},
    };
  };
  return { factory, calls, emit: (event: VoiceHelperEvent) => emit?.(event) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a local Whisper conversation streams PCM to the engine and turns its VAD and Whisper events into turns", async () => {
  const helper = fakeHelper(() => ({ resolvedLanguage: "en-US" }));
  const appended: number[][] = [];
  let request: RealtimeTranscriptionRequest | null = null;
  let cancelled = 0;
  let release: (() => void) | null = null;
  const opened = new Promise<void>((resolve) => (release = resolve));
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: helper.factory,
    readPreferences: async () => ({
      language: "en-US",
      punctuation: true,
      engine: "localWhisper",
      whisperModelPath: "/models/whisper",
      vadModelPath: "/models/silero.mlmodelc",
      removeFillerWords: true,
    }),
    openRealtimeTranscription: async (value) => {
      request = value;
      // Audio that arrives while the engine loads its models is held, not lost.
      helper.emit({ type: "event", session: SESSION, event: "audio", pcm: Buffer.from([1, 0]).toString("base64") });
      await opened;
      const session: EngineRealtimeSession = {
        appendPcm16: (frame) => appended.push([...frame]),
        stop: async () => {},
        cancel: () => (cancelled += 1),
      };
      return session;
    },
    createSessionId: () => SESSION,
    now: () => 5_000,
    logger: { info() {}, warn() {} },
  });
  const first = owner(1);
  const starting = controller.startConversation(first);
  for (let index = 0; index < 5; index += 1) await flush();
  release!();
  const started = await starting;
  assert.equal(started.ok, true);
  assert.equal(started.ok && started.liveTranscripts, false);
  const start = helper.calls.find((call) => call.method === "start");
  assert.equal(start?.params.mode, "conversation");
  assert.equal(start?.params.recognize, false);
  assert.equal(start?.params.stream, true);
  assert.equal(request!.whisperModelPath, "/models/whisper");
  assert.equal(request!.vadModelPath, "/models/silero.mlmodelc");
  helper.emit({ type: "event", session: SESSION, event: "audio", pcm: Buffer.from([2, 0, 3, 0]).toString("base64") });
  helper.emit({ type: "event", session: SESSION_2, event: "audio", pcm: Buffer.from([9, 9]).toString("base64") });
  assert.deepEqual(appended, [[1, 0], [2, 0, 3, 0]]);

  request!.onEvent({ type: "speechStarted", audioStartMs: 700 });
  request!.onEvent({ type: "transcriptDelta", delta: " Um, turn on" });
  request!.onEvent({ type: "transcriptDelta", delta: " the" });
  request!.onEvent({ type: "speechStopped", audioEndMs: 2_100 });
  request!.onEvent({ type: "transcriptCompleted", text: "Um, turn on the lights." });
  assert.deepEqual(first.conversation, [
    { sessionId: SESSION, type: "activity", speaking: true, at: 5_700 },
    { sessionId: SESSION, type: "transcript", text: removeFillerWords("Um, turn on") },
    { sessionId: SESSION, type: "transcript", text: removeFillerWords("Um, turn on the") },
    { sessionId: SESSION, type: "activity", speaking: false, at: 7_100 },
    { sessionId: SESSION, type: "utterance", text: removeFillerWords("Um, turn on the lights."), startedAt: 5_700, endedAt: 7_100 },
  ]);

  // A realtime failure ends the conversation with an error and cancels the helper session.
  request!.onEvent({ type: "error", message: "The Orvlet Engine closed the voice session." });
  const ended = first.conversation.at(-1);
  assert.equal(ended?.type, "ended");
  assert.equal(ended?.type === "ended" && ended.reason, "error");
  assert.equal(cancelled, 1);
  await flush();
  assert.equal(helper.calls.at(-1)?.method, "cancel");
  assert.equal(controller.micPurpose(), null);
});

test("ending voice mode with Stop finishes the utterance being spoken before the session ends", async () => {
  const helper = fakeHelper(() => ({ resolvedLanguage: "en-US" }));
  let request: RealtimeTranscriptionRequest | null = null;
  const calls: string[] = [];
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: helper.factory,
    readPreferences: async () => ({
      language: "en-US", punctuation: true, engine: "localWhisper",
      whisperModelPath: "/models/whisper", vadModelPath: "/models/silero.mlmodelc",
    }),
    openRealtimeTranscription: async (value) => {
      request = value;
      return {
        appendPcm16: () => undefined,
        stop: async () => {
          calls.push("stop");
          // The engine commits the trailing utterance once the connector sends silence.
          value.onEvent({ type: "speechStopped", audioEndMs: 1_500 });
          value.onEvent({ type: "transcriptCompleted", text: "And one more thing." });
        },
        cancel: () => calls.push("cancel"),
      };
    },
    createSessionId: () => SESSION,
    now: () => 10_000,
    logger: { info() {}, warn() {} },
  });
  const listener = owner(1);
  assert.equal((await controller.startConversation(listener)).ok, true);
  request!.onEvent({ type: "speechStarted", audioStartMs: 500 });
  assert.deepEqual(await controller.cancel(listener, SESSION), { ok: true });
  assert.deepEqual(calls, ["stop", "cancel"]);
  const types = listener.conversation.map((event) => event.type);
  assert.ok(types.indexOf("utterance") !== -1 && types.indexOf("utterance") < types.indexOf("ended"), types.join(","));
  const utterance = listener.conversation.find((event) => event.type === "utterance");
  assert.equal(utterance?.type === "utterance" && utterance.text, "And one more thing.");
  assert.equal(helper.calls.at(-1)?.method, "cancel");
});

test("local Whisper needs both model folders for voice mode, and dictation transcribes with the checkpoint", async () => {
  const helper = fakeHelper((method) => (method === "start" ? { resolvedLanguage: "en-US" } : {}));
  let preferences: Record<string, unknown> = { language: "en-US", punctuation: true, engine: "localWhisper", whisperModelPath: "/models/whisper" };
  const transcribed: Array<string | undefined> = [];
  let opens = 0;
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake/orvlet-voice",
    createHelper: helper.factory,
    readPreferences: async () => preferences as never,
    transcribe: async (_audio, _language, _signal, whisperModelPath) => {
      transcribed.push(whisperModelPath);
      return "Open the settings window.";
    },
    openRealtimeTranscription: async () => {
      opens += 1;
      throw new Error("unused");
    },
    createSessionId: () => SESSION,
    logger: { info() {}, warn() {} },
  });
  const refused = await controller.startConversation(owner(1));
  assert.deepEqual(refused.ok ? null : refused.code, "model_missing");
  assert.equal(opens, 0);
  assert.equal(helper.calls.length, 0);

  const dictation = owner(2);
  const started = await controller.start(dictation);
  assert.equal(started.ok, true);
  assert.equal(helper.calls.at(-1)?.params.mode, "record");
  helper.emit({ type: "event", session: SESSION, event: "ended", reason: "stopped", text: "", audio: Buffer.from("RIFF").toString("base64") });
  for (let index = 0; index < 5; index += 1) await flush();
  assert.deepEqual(transcribed, ["/models/whisper"]);
  assert.deepEqual(dictation.events.at(-1), { sessionId: SESSION, type: "ended", reason: "stopped", text: "Open the settings window." });

  preferences = { language: "en-US", punctuation: true, engine: "localWhisper" };
  const noModel = await controller.start(owner(3));
  assert.equal(noModel.ok ? null : noModel.code, "model_missing");
});

// ── The built helper (protocol 4) ──

test("the built helper streams 16 kHz PCM chunks of a test file in a streaming conversation, and refuses streaming with recognition", {
  skip: voiceHelperBuilt && existsSync(SAY) ? false : "needs macOS, say and the built voice helper",
  timeout: 60_000,
}, async () => {
  assert.equal(await voiceHelperProblem(), null);
  const dir = mkdtempSync(join(tmpdir(), "orvlet-helper-stream-"));
  let client: VoiceHelperClient | null = null;
  try {
    const audio = join(dir, "turn.wav");
    assert.equal(spawnSync(SAY, ["--data-format=LEI16@16000", "-o", audio, "Turn on the lights"]).status, 0);
    const events: VoiceHelperEvent[] = [];
    client = createVoiceHelperClient({
      executablePath: voiceHelperPath,
      args: VOICE_HELPER_TEST_ARGS,
      logger: { info() {}, warn() {} },
      onEvent: (event) => events.push(event),
      spawnProcess: () => spawnTestVoiceHelper(),
      defaultTimeoutMs: 10_000,
    });
    await assert.rejects(
      client.request("start", { session: SESSION, language: "en-US", mode: "conversation", stream: true, audioFile: audio }),
      /cannot also recognize/u,
    );
    await client.request("start", {
      session: SESSION, language: "en-US", mode: "conversation", recognize: false, stream: true, audioFile: audio,
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await client.request("cancel", { session: SESSION });
    await client.terminate();
    const chunks = events.filter((event) => event.event === "audio");
    assert.ok(chunks.length >= 15, `${chunks.length} audio events in 2 s`);
    for (const chunk of chunks) assert.equal(voiceHelperEventSchema.safeParse(chunk).success, true);
    const bytes = chunks.reduce((total, chunk) => total + (chunk.event === "audio" ? Buffer.from(chunk.pcm, "base64").length : 0), 0);
    assert.ok(bytes >= 1.5 * 32_000 && bytes <= 2.6 * 32_000, `${bytes} bytes of 16 kHz PCM16 in about 2 s`);
    const loud = chunks.some((chunk) => {
      if (chunk.event !== "audio") return false;
      const pcm = Buffer.from(chunk.pcm, "base64");
      for (let index = 0; index + 1 < pcm.length; index += 2) if (Math.abs(pcm.readInt16LE(index)) > 3_000) return true;
      return false;
    });
    assert.ok(loud, "the streamed PCM carries the spoken audio");
    assert.equal(events.some((event) => event.event === "transcript"), false);
  } finally {
    await client?.terminate().catch(() => undefined);
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── The real path (opt-in): built helper → Main controller → real engine process ──

const whisperPath = process.env.ORVLET_ENGINE_TEST_WHISPER_CT2;
const vadPath = process.env.ORVLET_ENGINE_TEST_SILERO_VAD;
const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const engineAvailable = (await freshEngineBinary(binary)) !== null;
const realSkip =
  !whisperPath || !vadPath
    ? "set ORVLET_ENGINE_TEST_WHISPER_CT2 and ORVLET_ENGINE_TEST_SILERO_VAD to models on this Mac"
    : !engineAvailable
      ? "needs a fresh engine build"
      : !voiceHelperBuilt || !existsSync(SAY)
        ? "needs macOS, say and the built voice helper"
        : false;

test("voice mode with local Whisper: the built helper streams a say file into the real engine, which returns two turns", {
  skip: realSkip,
  timeout: 120_000,
}, async () => {
  assert.equal(await voiceHelperProblem(), null);
  const home = await mkdtemp(join(tmpdir(), "orvlet-local-whisper-engine-"));
  const dir = mkdtempSync(join(tmpdir(), "orvlet-local-whisper-audio-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: "ef".repeat(32),
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  try {
    const audio = join(dir, "two.wav");
    const said = spawnSync(SAY, [
      "--data-format=LEI16@16000",
      "-o",
      audio,
      "[[slnc 800]] Turn on the kitchen lights please. [[slnc 1800]] Then open the settings window. [[slnc 1500]]",
    ]);
    assert.equal(said.status, 0);
    const { connectEngineRealtimeTranscription: connect } = await import("../packages/desktop/src/main/voice/engineRealtimeTranscription.ts");
    const endpoint = { baseUrl: `http://127.0.0.1:${engine.port}/v1`, token: "ef".repeat(32) };
    const timings: Array<{ type: string; at: number }> = [];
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
          defaultTimeoutMs: 30_000,
        }),
      readPreferences: async () => ({
        language: "en-US",
        punctuation: true,
        engine: "localWhisper",
        whisperModelPath: whisperPath!,
        vadModelPath: vadPath!,
        removeFillerWords: true,
      }),
      openRealtimeTranscription: (request) =>
        connect({
          ...request,
          endpoint,
          onEvent: (event) => {
            timings.push({ type: event.type, at: Date.now() });
            request.onEvent(event);
          },
        }),
      testAudioFile: audio,
      createSessionId: () => SESSION,
      logger: { info() {}, warn() {} },
    });
    const listener = owner(1);
    const started = await controller.startConversation(listener);
    assert.equal(started.ok, true, JSON.stringify(started));
    const deadline = Date.now() + 60_000;
    while (listener.conversation.filter((event) => event.type === "utterance").length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await controller.cancel(listener, SESSION);
    await controller.dispose();
    const utterances = listener.conversation.filter((event) => event.type === "utterance");
    console.log(JSON.stringify(listener.conversation));
    console.log(JSON.stringify(timings));
    assert.equal(utterances.length, 2, JSON.stringify(listener.conversation));
    const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z]+/u).filter(Boolean));
    const first = utterances[0]!.type === "utterance" ? words(utterances[0]!.text) : new Set<string>();
    const second = utterances[1]!.type === "utterance" ? words(utterances[1]!.text) : new Set<string>();
    for (const word of ["kitchen", "lights"]) assert.ok(first.has(word), `first turn has ${word}`);
    for (const word of ["settings", "window"]) assert.ok(second.has(word), `second turn has ${word}`);
    assert.equal(listener.conversation.filter((event) => event.type === "activity" && event.speaking).length, 2);
    const stops = timings.filter((entry) => entry.type === "speechStopped");
    const completions = timings.filter((entry) => entry.type === "transcriptCompleted");
    for (const [index, stop] of stops.entries()) {
      const latency = (completions[index]?.at ?? Infinity) - stop.at;
      console.log(`turn ${index + 1}: transcript ${latency} ms after the engine detected the end of speech`);
      assert.ok(latency < 3_000, `latency ${latency} ms`);
    }
  } finally {
    killVoiceHelpers();
    await engine.stop();
    await rm(home, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
