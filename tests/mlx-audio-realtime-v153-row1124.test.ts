// Row 1124 realtime connector edge cases. The loopback MLX Audio connector this file first covered
// was replaced by the Orvlet Engine's own realtime transcription route (1b04959f6,
// specs/voice-silero-whisper-v153-row1124.md); these cases now drive that connector against a fake
// socket: loopback URL, local model preflight, server VAD configuration, PCM16 framing, the Stop
// flush of a pending turn, late events after cancel, and fail-closed handling of bad server events.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  connectEngineRealtimeTranscription,
  engineRealtimeSocketUrl,
  validateVadModelPath,
  validateWhisperModelDirectory,
  type EngineRealtimeEvent,
  type EngineRealtimeSocket,
  type EngineRealtimeSocketFactory,
} from "../packages/desktop/src/main/voice/engineRealtimeTranscription.ts";

const ENDPOINT = { baseUrl: "http://127.0.0.1:8000/v1", token: "t".repeat(64) };

class FakeSocket implements EngineRealtimeSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Record<string, unknown>[] = [];
  readonly closed: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly model: string;
  private readonly completeAfterSilenceFrames: number;
  private silenceFrames = 0;

  constructor(
    url: string,
    completeAfterSilenceFrames = Number.POSITIVE_INFINITY,
    modelOverride?: string,
  ) {
    const parsed = new URL(url);
    this.model = modelOverride ?? parsed.searchParams.get("model") ?? "";
    this.completeAfterSilenceFrames = completeAfterSilenceFrames;
    queueMicrotask(() =>
      this.emit("message", { data: JSON.stringify(this.snapshot("session.created")) }),
    );
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    if (message.type === "session.update") {
      queueMicrotask(() =>
        this.emit("message", { data: JSON.stringify(this.snapshot("session.updated", message)) }),
      );
    }
    if (message.type === "input_audio_buffer.append") {
      const audio = Buffer.from(String(message.audio ?? ""), "base64");
      if (audio.length > 0 && audio.every((byte) => byte === 0)) this.silenceFrames += 1;
      if (this.silenceFrames === this.completeAfterSilenceFrames) {
        this.emit("message", {
          data: JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: "finished",
          }),
        });
      }
    }
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = 3;
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  private snapshot(type: string, update?: Record<string, unknown>): Record<string, unknown> {
    const session = (update?.session ?? {}) as Record<string, unknown>;
    const audio = (session.audio ?? {}) as Record<string, unknown>;
    const input = (audio.input ?? {}) as Record<string, unknown>;
    return {
      type,
      session: {
        model: this.model,
        audio: {
          input: {
            format: input.format ?? { type: "audio/pcm", rate: 16_000 },
            turn_detection: input.turn_detection ?? null,
          },
        },
      },
    };
  }
}

async function localModels(): Promise<{ root: string; whisper: string; vad: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-engine-voice-")));
  const whisper = join(root, "faster-whisper-base");
  await mkdir(whisper);
  for (const name of ["model.bin", "config.json", "tokenizer.json"]) {
    await writeFile(join(whisper, name), "{}\n");
  }
  const vad = join(root, "silero-vad.mlmodelc");
  await mkdir(vad);
  await writeFile(join(vad, "model.mil"), "");
  return { root, whisper, vad };
}

test("the realtime URL is fixed to the engine's loopback route and the chosen checkpoint", () => {
  const raw = engineRealtimeSocketUrl("http://127.0.0.1:8000/v1", "/Volumes/External Drive+/whisper local");
  assert.equal(raw.includes("+"), false);
  const url = new URL(raw);
  assert.equal(url.origin, "ws://127.0.0.1:8000");
  assert.equal(url.pathname, "/v1/realtime");
  assert.equal(url.searchParams.get("model"), "/Volumes/External Drive+/whisper local");
  assert.equal(decodeURIComponent(url.search.slice("?model=".length)), "/Volumes/External Drive+/whisper local");
  for (const invalid of [
    "https://localhost:8000/v1",
    "http://192.168.1.5:8000/v1",
    "http://127.0.0.1.evil.test:8000/v1",
    "http://user@localhost:8000/v1",
    "http://localhost:8000/v1?model=other",
    "http://localhost:8000/v1#fragment",
  ]) {
    assert.throws(() => engineRealtimeSocketUrl(invalid, "/models/whisper"), /loopback/u);
  }
});

test("model preflight accepts only a local Whisper checkpoint folder and a compiled VAD folder", async (t) => {
  const fixture = await localModels();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  assert.equal(await validateWhisperModelDirectory(fixture.whisper), fixture.whisper);
  assert.equal(await validateVadModelPath(fixture.vad), fixture.vad);
  await assert.rejects(validateWhisperModelDirectory("mlx-community/whisper"), /Settings → Voice/u);

  const incomplete = join(fixture.root, "incomplete");
  await mkdir(incomplete);
  await writeFile(join(incomplete, "config.json"), "{}\n");
  await assert.rejects(
    validateWhisperModelDirectory(incomplete),
    /model\.bin, config\.json and tokenizer\.json/u,
  );
  await assert.rejects(validateVadModelPath(incomplete), /\.mlmodelc/u);
});

test("connector requests server-side Silero VAD, streams PCM16, and maps incremental/final events", async (t) => {
  const fixture = await localModels();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const controller = new AbortController();
  let socket: FakeSocket | undefined;
  const createSocket: EngineRealtimeSocketFactory = (url) => (socket = new FakeSocket(url));
  const events: EngineRealtimeEvent[] = [];
  const session = await connectEngineRealtimeTranscription({
    endpoint: ENDPOINT,
    whisperModelPath: fixture.whisper,
    vadModelPath: fixture.vad,
    signal: controller.signal,
    createSocket,
    onEvent: (event) => events.push(event),
  });

  assert.ok(socket);
  const config = socket.sent[0];
  assert.equal(config.type, "session.update");
  assert.deepEqual(
    (
      ((config.session as Record<string, unknown>).audio as Record<string, unknown>)
        .input as Record<string, unknown>
    ).turn_detection,
    {
      type: "server_vad",
      model: fixture.vad,
      threshold: 0.5,
      prefix_padding_ms: 300,
      silence_duration_ms: 500,
    },
  );
  session.appendPcm16(new Uint8Array([0x34, 0x12]));
  const frame = socket.sent[1];
  assert.equal(Buffer.from(String(frame.audio), "base64").toString("hex"), "3412");

  socket.emit("message", {
    data: JSON.stringify({ type: "input_audio_buffer.speech_started", audio_start_ms: 18 }),
  });
  socket.emit("message", {
    data: JSON.stringify({
      type: "conversation.item.input_audio_transcription.delta",
      delta: "hello",
    }),
  });
  socket.emit("message", {
    data: JSON.stringify({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 510 }),
  });
  socket.emit("message", {
    data: JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "hello there",
    }),
  });
  assert.deepEqual(events, [
    { type: "speechStarted", audioStartMs: 18 },
    { type: "transcriptDelta", delta: "hello" },
    { type: "speechStopped", audioEndMs: 510 },
    { type: "transcriptCompleted", text: "hello there" },
  ]);
  await session.stop();
  assert.equal(socket.closed.length, 1);
});

test("stop flushes a pending server-VAD turn; cancel suppresses late server events", async (t) => {
  const fixture = await localModels();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const controller = new AbortController();
  let socket: FakeSocket | undefined;
  const createSocket: EngineRealtimeSocketFactory = (url) => (socket = new FakeSocket(url, 6));
  const events: EngineRealtimeEvent[] = [];
  const session = await connectEngineRealtimeTranscription({
    endpoint: ENDPOINT,
    whisperModelPath: fixture.whisper,
    vadModelPath: fixture.vad,
    signal: controller.signal,
    createSocket,
    onEvent: (event) => events.push(event),
  });
  assert.ok(socket);
  socket.emit("message", {
    data: JSON.stringify({ type: "input_audio_buffer.speech_started", audio_start_ms: 0 }),
  });
  socket.emit("message", {
    data: JSON.stringify({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 100 }),
  });
  await session.stop();
  // 600 ms of trailing silence in 100 ms frames, then the delivered final transcript.
  assert.equal(
    socket.sent.filter((message) => message.type === "input_audio_buffer.append").length,
    6,
  );
  assert.ok(
    events.some((event) => event.type === "transcriptCompleted" && event.text === "finished"),
  );
  assert.equal(socket.closed.length, 1);

  const nextController = new AbortController();
  let nextSocket: FakeSocket | undefined;
  const next = await connectEngineRealtimeTranscription({
    endpoint: ENDPOINT,
    whisperModelPath: fixture.whisper,
    vadModelPath: fixture.vad,
    signal: nextController.signal,
    createSocket: (url) => (nextSocket = new FakeSocket(url)),
    onEvent: (event) => events.push(event),
  });
  assert.ok(nextSocket);
  next.cancel();
  nextSocket.emit("message", {
    data: JSON.stringify({
      type: "conversation.item.input_audio_transcription.delta",
      delta: "late",
    }),
  });
  assert.equal(
    events.some((event) => event.type === "transcriptDelta" && event.delta === "late"),
    false,
  );
});

test("connector fails closed on malformed or incompatible server events", async (t) => {
  const fixture = await localModels();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const controller = new AbortController();
  let socket: FakeSocket | undefined;
  const connection = connectEngineRealtimeTranscription({
    endpoint: ENDPOINT,
    whisperModelPath: fixture.whisper,
    vadModelPath: fixture.vad,
    signal: controller.signal,
    createSocket: (url) => (socket = new FakeSocket(url, Number.POSITIVE_INFINITY, "/wrong-model")),
    onEvent: () => undefined,
  });
  const expectedRejection = assert.rejects(connection, /different Whisper checkpoint/u);
  for (let attempt = 0; !socket && attempt < 20; attempt += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(socket);
  await expectedRejection;
  assert.equal(socket.closed.length, 1);

  const secondController = new AbortController();
  let secondSocket: FakeSocket | undefined;
  const secondEvents: EngineRealtimeEvent[] = [];
  const second = await connectEngineRealtimeTranscription({
    endpoint: ENDPOINT,
    whisperModelPath: fixture.whisper,
    vadModelPath: fixture.vad,
    signal: secondController.signal,
    createSocket: (url) => (secondSocket = new FakeSocket(url)),
    onEvent: (event) => secondEvents.push(event),
  });
  assert.ok(secondSocket);
  secondSocket.emit("message", { data: "not-json" });
  assert.equal(secondSocket.closed.length, 1);
  assert.deepEqual(secondEvents, [
    { type: "error", message: "The Orvlet Engine sent malformed realtime JSON." },
  ]);
  second.cancel();
});
