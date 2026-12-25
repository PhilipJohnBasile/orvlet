/**
 * Streaming Whisper transcription with Silero VAD through the Orvlet Engine's `/v1/realtime`
 * WebSocket (specs/voice-silero-whisper-v153-row1124.md). One connection per voice session. The
 * desktop's Main and the terminal CLI (specs/cli-voice.md) share it: each resolves the endpoint and
 * token of the engine it owns, and the token never reaches a renderer or a log. The connector never
 * probes, discovers, downloads or falls back to another recognizer.
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const SOCKET_CONNECT_TIMEOUT_MS = 60_000;
const TURN_FINALIZATION_TIMEOUT_MS = 30_000;
const MAX_SOCKET_BUFFERED_BYTES = 1_000_000;
const MAX_SERVER_EVENT_CHARS = 64_000;
const MAX_DELTA_CHARS = 8_000;
const MAX_TRANSCRIPT_CHARS = 32_000;
const SERVER_VAD_SILENCE_MS = 500;
const SERVER_VAD_FINALIZE_PADDING_MS = 600;
const SERVER_VAD_THRESHOLD = 0.5;
const SERVER_VAD_PREFIX_PADDING_MS = 300;
/** The application close code this client sends when it gives up on a session. */
const CLIENT_FAILURE_CLOSE_CODE = 4000;

export interface EngineRealtimeEndpoint {
  /** The engine's loopback API base, `http://127.0.0.1:<port>/v1`. */
  baseUrl: string;
  token: string;
}

export interface EngineRealtimeTranscriptionOptions {
  endpoint: EngineRealtimeEndpoint;
  /** Absolute folder of a CTranslate2 (faster-whisper) Whisper checkpoint. */
  whisperModelPath: string;
  /** Absolute path of a Silero VAD Core ML model (.mlmodelc folder). */
  vadModelPath: string;
  /** Main's active-session cancellation signal. */
  signal: AbortSignal;
  onEvent(event: EngineRealtimeEvent): void;
  createSocket?: EngineRealtimeSocketFactory;
  connectTimeoutMs?: number;
  finalizeTimeoutMs?: number;
  maxBufferedBytes?: number;
}

export type EngineRealtimeEvent =
  | { type: "speechStarted"; audioStartMs?: number }
  | { type: "speechStopped"; audioEndMs?: number }
  | { type: "transcriptDelta"; delta: string }
  | { type: "transcriptCompleted"; text: string }
  | { type: "error"; message: string };

export interface EngineRealtimeSession {
  /** Sends one mono, signed 16-bit little-endian PCM frame at 16 kHz. */
  appendPcm16(frame: Uint8Array): void;
  /** Flushes a current turn with silence, waits for its transcript and closes the socket. */
  stop(): Promise<void>;
  /** Immediately closes the socket and drops future events. */
  cancel(): void;
}

export interface EngineRealtimeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
}

export type EngineRealtimeSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => EngineRealtimeSocket;

interface ServerEvent {
  type: string;
  [key: string]: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 24 * 60 * 60 * 1_000
    ? value
    : undefined;
}

function absolutePath(value: string, what: string): string {
  const candidate = value.trim();
  if (!candidate || candidate.length > 4_096 || !isAbsolute(candidate) || candidate.includes("\0")) {
    throw new Error(`Choose the ${what} in Settings → Voice.`);
  }
  return resolve(candidate);
}

/** Confirms a local CTranslate2 Whisper checkpoint folder without loading it. */
export async function validateWhisperModelDirectory(value: string): Promise<string> {
  const directory = absolutePath(value, "Whisper checkpoint folder");
  const resolved = await realpath(directory).catch(() => {
    throw new Error("The chosen Whisper checkpoint folder is unavailable.");
  });
  const details = await stat(resolved).catch(() => null);
  if (!details?.isDirectory()) throw new Error("The chosen Whisper checkpoint is not a folder.");
  const files = await readdir(resolved, { encoding: "utf8" }).catch((): string[] => []);
  if (!["model.bin", "config.json", "tokenizer.json"].every((file) => files.includes(file))) {
    throw new Error(
      "The chosen folder is not a CTranslate2 (faster-whisper) Whisper checkpoint: it needs model.bin, config.json and tokenizer.json.",
    );
  }
  return resolved;
}

/** Confirms a compiled Core ML model folder without loading it. */
export async function validateVadModelPath(value: string): Promise<string> {
  const path = absolutePath(value, "Silero VAD model");
  const resolved = await realpath(path).catch(() => {
    throw new Error("The chosen Silero VAD model is unavailable.");
  });
  const details = await stat(resolved).catch(() => null);
  if (!details?.isDirectory() || !resolved.endsWith(".mlmodelc")) {
    throw new Error("Choose the Silero VAD model's compiled Core ML folder (.mlmodelc).");
  }
  return resolved;
}

/** The fixed realtime route on the engine's loopback endpoint. */
export function engineRealtimeSocketUrl(baseUrl: string, whisperModelPath: string): string {
  const base = new URL(baseUrl.trim());
  const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (
    base.protocol !== "http:" ||
    !loopbackHosts.has(base.hostname.toLowerCase()) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("The Orvlet Engine endpoint is not a loopback address.");
  }
  const socketUrl = new URL("/v1/realtime", `ws://${base.host}`);
  socketUrl.search = `model=${encodeURIComponent(whisperModelPath)}`;
  return socketUrl.toString();
}

function defaultSocketFactory(url: string, headers: Record<string, string>): EngineRealtimeSocket {
  const constructor = (
    globalThis as typeof globalThis & {
      WebSocket?: new (url: string, init?: { headers?: Record<string, string> }) => EngineRealtimeSocket;
    }
  ).WebSocket;
  if (!constructor) throw new Error("This runtime does not provide WebSocket support.");
  return new constructor(url, { headers });
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function parseServerEvent(data: unknown): ServerEvent {
  if (typeof data !== "string" || data.length > MAX_SERVER_EVENT_CHARS) {
    throw new Error("The Orvlet Engine sent an invalid realtime event.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error("The Orvlet Engine sent malformed realtime JSON.");
  }
  const event = record(parsed);
  if (!event || typeof event.type !== "string" || event.type.length > 100) {
    throw new Error("The Orvlet Engine sent an unrecognized realtime event.");
  }
  return event as ServerEvent;
}

function validateSessionSnapshot(
  event: ServerEvent,
  whisperModelPath: string,
  vadModelPath: string | null,
): boolean {
  const session = record(event.session);
  if (!session || session.model !== whisperModelPath) return false;
  const input = record(record(session.audio)?.input);
  const format = record(input?.format);
  if (format?.type !== "audio/pcm" || format.rate !== 16_000) return false;
  if (vadModelPath === null) return true;
  const detection = record(input?.turn_detection);
  return detection?.type === "server_vad" && detection.model === vadModelPath;
}

function eventDetail(event: ServerEvent): string {
  const error = record(event.error);
  return boundedText(error?.message, 2_000) ?? "The Orvlet Engine rejected the voice session.";
}

/** Opens one owner-session realtime transcription socket to the Orvlet Engine. */
export async function connectEngineRealtimeTranscription(
  options: EngineRealtimeTranscriptionOptions,
): Promise<EngineRealtimeSession> {
  if (options.signal.aborted) throw new DOMException("Voice session was cancelled.", "AbortError");
  const whisperModelPath = await validateWhisperModelDirectory(options.whisperModelPath);
  const vadModelPath = await validateVadModelPath(options.vadModelPath);
  if (options.signal.aborted) throw new DOMException("Voice session was cancelled.", "AbortError");
  const url = engineRealtimeSocketUrl(options.endpoint.baseUrl, whisperModelPath);
  const socket = (options.createSocket ?? defaultSocketFactory)(url, {
    Authorization: `Bearer ${options.endpoint.token}`,
  });
  const connectTimeoutMs = options.connectTimeoutMs ?? SOCKET_CONNECT_TIMEOUT_MS;
  const maxBufferedBytes = options.maxBufferedBytes ?? MAX_SOCKET_BUFFERED_BYTES;
  let closed = false;
  let ready = false;
  let sentConfiguration = false;
  let speechTurnPending = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  let resolveCompletion: (() => void) | undefined;
  let rejectCompletion: ((error: Error) => void) | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let stopPromise: Promise<void> | undefined;

  const cleanup = (): void => {
    if (connectTimer) clearTimeout(connectTimer);
    options.signal.removeEventListener("abort", onAbort);
  };
  const closeSocket = (code = 1000, reason = "voice session ended"): void => {
    if (closed) return;
    closed = true;
    cleanup();
    if (socket.readyState < 2) socket.close(code, reason);
  };
  const fail = (error: Error): void => {
    // A client may close only with 1000 or an application code (3000–4999): Node's WebSocket throws
    // for 1011 (a server-only code), which escaped this event handler as an uncaught exception.
    closeSocket(CLIENT_FAILURE_CLOSE_CODE, "voice session failed");
    if (!ready) rejectReady?.(error);
    else {
      rejectCompletion?.(error);
      options.onEvent({ type: "error", message: error.message.slice(0, 2_000) });
    }
  };
  const onAbort = (): void => {
    closeSocket(1000, "voice session cancelled");
    if (!ready) rejectReady?.(new DOMException("Voice session was cancelled.", "AbortError"));
    rejectCompletion?.(new DOMException("Voice session was cancelled.", "AbortError"));
  };
  const sendJson = (message: Record<string, unknown>): void => {
    if (closed || socket.readyState !== 1) throw new Error("The Orvlet Engine connection is not open.");
    socket.send(JSON.stringify(message));
  };

  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const completionPromise = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });

  options.signal.addEventListener("abort", onAbort, { once: true });
  connectTimer = setTimeout(
    () => fail(new Error("The Orvlet Engine realtime session did not become ready.")),
    connectTimeoutMs,
  );

  socket.addEventListener("open", () => {
    // The connector waits for the engine's explicit session.created event.
  });
  socket.addEventListener("message", (message) => {
    if (closed) return;
    try {
      const event = parseServerEvent(record(message)?.data);
      switch (event.type) {
        case "session.created": {
          if (sentConfiguration) throw new Error("The Orvlet Engine repeated session initialization.");
          if (!validateSessionSnapshot(event, whisperModelPath, null)) {
            throw new Error("The Orvlet Engine opened a different Whisper checkpoint than the one chosen.");
          }
          sentConfiguration = true;
          sendJson({
            type: "session.update",
            session: {
              model: whisperModelPath,
              audio: {
                input: {
                  format: { type: "audio/pcm", rate: 16_000 },
                  turn_detection: {
                    type: "server_vad",
                    model: vadModelPath,
                    threshold: SERVER_VAD_THRESHOLD,
                    prefix_padding_ms: SERVER_VAD_PREFIX_PADDING_MS,
                    silence_duration_ms: SERVER_VAD_SILENCE_MS,
                  },
                },
              },
            },
          });
          return;
        }
        case "session.updated":
          if (!sentConfiguration || !validateSessionSnapshot(event, whisperModelPath, vadModelPath)) {
            throw new Error("The Orvlet Engine did not accept the chosen models, PCM format and Silero VAD.");
          }
          if (!ready) {
            ready = true;
            if (connectTimer) clearTimeout(connectTimer);
            connectTimer = undefined;
            resolveReady?.();
          }
          return;
        case "input_audio_buffer.speech_started":
          speechTurnPending = true;
          options.onEvent({
            type: "speechStarted",
            ...(finiteTimestamp(event.audio_start_ms) === undefined
              ? {}
              : { audioStartMs: finiteTimestamp(event.audio_start_ms) }),
          });
          return;
        case "input_audio_buffer.speech_stopped":
          options.onEvent({
            type: "speechStopped",
            ...(finiteTimestamp(event.audio_end_ms) === undefined
              ? {}
              : { audioEndMs: finiteTimestamp(event.audio_end_ms) }),
          });
          return;
        case "conversation.item.input_audio_transcription.delta": {
          const delta = boundedText(event.delta, MAX_DELTA_CHARS);
          if (delta === null) throw new Error("The Orvlet Engine sent an invalid transcript delta.");
          options.onEvent({ type: "transcriptDelta", delta });
          return;
        }
        case "conversation.item.input_audio_transcription.completed": {
          const text = boundedText(event.transcript, MAX_TRANSCRIPT_CHARS);
          if (text === null) throw new Error("The Orvlet Engine sent an invalid completed transcript.");
          speechTurnPending = false;
          options.onEvent({ type: "transcriptCompleted", text });
          resolveCompletion?.();
          resolveCompletion = undefined;
          rejectCompletion = undefined;
          return;
        }
        case "error":
          throw new Error(eventDetail(event));
        case "input_audio_buffer.committed":
          return;
        default:
          throw new Error(`The Orvlet Engine sent an unsupported realtime event: ${event.type.slice(0, 100)}.`);
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Realtime transcription failed."));
    }
  });
  socket.addEventListener("error", () => fail(new Error("The Orvlet Engine realtime connection failed.")));
  socket.addEventListener("close", () => {
    if (closed) return;
    closed = true;
    cleanup();
    const error = new Error("The Orvlet Engine closed the voice session.");
    if (!ready) rejectReady?.(error);
    else {
      rejectCompletion?.(error);
      options.onEvent({ type: "error", message: error.message });
    }
  });

  try {
    await readyPromise;
  } catch (error) {
    closeSocket();
    throw error;
  }

  const appendPcm16 = (frame: Uint8Array): void => {
    if (closed || options.signal.aborted) return;
    if (frame.byteLength === 0 || frame.byteLength % 2 !== 0 || frame.byteLength > 32_000) {
      throw new Error("The microphone supplied an invalid PCM16 frame.");
    }
    if (socket.bufferedAmount > maxBufferedBytes) {
      const error = new Error("The Orvlet Engine cannot keep up with the microphone stream.");
      fail(error);
      throw error;
    }
    try {
      sendJson({ type: "input_audio_buffer.append", audio: encodeBase64(frame) });
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Could not send microphone audio to the Orvlet Engine."));
      throw error;
    }
  };

  return {
    appendPcm16,
    async stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (closed) return;
        if (speechTurnPending) {
          const complete = completionPromise();
          const samplesPerSilenceChunk = 1_600; // 100 ms at 16 kHz.
          const silence = new Uint8Array(samplesPerSilenceChunk * 2);
          let finalizeTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            for (let sentMs = 0; sentMs < SERVER_VAD_FINALIZE_PADDING_MS; sentMs += 100) appendPcm16(silence);
            const timeout = new Promise<never>((_, reject) => {
              finalizeTimer = setTimeout(
                () => reject(new Error("The final transcript did not arrive before timeout.")),
                options.finalizeTimeoutMs ?? TURN_FINALIZATION_TIMEOUT_MS,
              );
              finalizeTimer.unref?.();
            });
            await Promise.race([complete, timeout]);
          } catch (error) {
            fail(error instanceof Error ? error : new Error("Could not finish the voice turn."));
            throw error;
          } finally {
            if (finalizeTimer) clearTimeout(finalizeTimer);
          }
        }
        closeSocket();
      })();
      return stopPromise;
    },
    cancel() {
      closeSocket(1000, "voice session cancelled");
      rejectCompletion?.(new DOMException("Voice session was cancelled.", "AbortError"));
      resolveCompletion = undefined;
      rejectCompletion = undefined;
    },
  };
}
