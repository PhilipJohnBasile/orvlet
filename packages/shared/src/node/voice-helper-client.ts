import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  VOICE_HELPER_PROTOCOL_VERSION,
  voiceHelperEventSchema,
  voiceHelperReadySchema,
  type VoiceEngine,
  type VoiceHelperEvent,
} from "../voiceInput.js";

/**
 * Owns the native voice helper process and speaks its line protocol (specs/voice-input.md). Shared
 * by the desktop's Main process and the CLI (specs/cli-voice.md), so both speak one implementation.
 *
 * The helper starts on the first request. Requests are answered in order; session events arrive
 * between responses and are handed to `onEvent`. A request timeout, a protocol mismatch or an
 * oversized line kills the helper, and the next request starts a fresh one.
 */

export class VoiceHelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VoiceHelperError";
  }
}

export interface VoiceHelperClient {
  request(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>;
  /** The engine reported by the running helper, once it is ready. */
  engine(): VoiceEngine | null;
  isRunning(): boolean;
  /** Kills the helper; pending requests fail with `code`. Idempotent. */
  terminate(code?: string, message?: string): Promise<void>;
}

export interface VoiceHelperClientOptions {
  executablePath: string;
  args?: string[];
  logger: { info(message: string): void; warn(message: string): void };
  onEvent(event: VoiceHelperEvent): void;
  /** Called when a helper process exits (expectedly or not). */
  onExit?(): void;
  startTimeoutMs?: number;
  defaultTimeoutMs?: number;
  /** Test seam. */
  spawnProcess?: (path: string, args: string[]) => ChildProcessWithoutNullStreams;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface RunningHelper {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  exited: Promise<void>;
  pending: Map<number, PendingRequest>;
  engine: VoiceEngine | null;
  terminateReason?: { code: string; message: string };
}

/**
 * A transcript line is at most ~80 KiB; a record-mode `ended` line carries up to ten minutes of
 * 16 kHz 16-bit WAV as base64 (about 25.6 MB). Anything larger is a broken helper.
 */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

export function createVoiceHelperClient(options: VoiceHelperClientOptions): VoiceHelperClient {
  let running: RunningHelper | null = null;
  let nextId = 1;
  const args = options.args ?? [];

  const start = (): RunningHelper => {
    const child = options.spawnProcess
      ? options.spawnProcess(options.executablePath, args)
      : spawn(options.executablePath, args, { stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map<number, PendingRequest>();
    let readyResolve: () => void = () => {};
    let readyReject: (error: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    ready.catch(() => undefined);
    const helper: RunningHelper = {
      child,
      ready,
      pending,
      engine: null,
      exited: new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("error", () => resolve());
      }),
    };

    const startTimer = setTimeout(() => {
      readyReject(new VoiceHelperError("helper_unavailable", "The voice helper did not start in time."));
      void terminateHelper(helper, "helper_unavailable", "The voice helper did not start in time.");
    }, options.startTimeoutMs ?? 5_000);

    const handleLine = (line: string): void => {
      if (!line.trim()) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        options.logger.warn("[voice] helper wrote a line that is not JSON");
        return;
      }
      if (!message || typeof message !== "object") return;
      const record = message as Record<string, unknown>;
      if (record.type === "ready") {
        clearTimeout(startTimer);
        const parsed = voiceHelperReadySchema.safeParse(record);
        if (!parsed.success || parsed.data.protocolVersion !== VOICE_HELPER_PROTOCOL_VERSION) {
          const text = `The voice helper speaks protocol ${String(record.protocolVersion)}, expected ${VOICE_HELPER_PROTOCOL_VERSION}.`;
          readyReject(new VoiceHelperError("helper_unavailable", text));
          void terminateHelper(helper, "helper_unavailable", text);
          return;
        }
        helper.engine = parsed.data.engine;
        options.logger.info(
          `[voice] helper ${parsed.data.helperVersion ?? "?"} ready (macOS ${parsed.data.osVersion ?? "?"}, ${parsed.data.engine})`,
        );
        readyResolve();
        return;
      }
      if (record.type === "event") {
        const parsed = voiceHelperEventSchema.safeParse(record);
        if (parsed.success) options.onEvent(parsed.data);
        else options.logger.warn("[voice] helper sent an invalid event");
        return;
      }
      if (record.type !== "response" || typeof record.id !== "number") return;
      const request = pending.get(record.id);
      if (!request) return; // Late reply after a timeout: ignored.
      pending.delete(record.id);
      clearTimeout(request.timer);
      if (record.ok === true) {
        request.resolve(record.result ?? {});
        return;
      }
      const error = (record.error ?? {}) as { code?: unknown; message?: unknown };
      request.reject(
        new VoiceHelperError(
          typeof error.code === "string" ? error.code : "internal",
          typeof error.message === "string" ? error.message : "The voice helper reported an error.",
        ),
      );
    };

    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let index = buffered.indexOf("\n");
      while (index !== -1) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        handleLine(line);
        index = buffered.indexOf("\n");
      }
      if (buffered.length > MAX_LINE_BYTES) {
        buffered = "";
        void terminateHelper(helper, "internal", "The voice helper sent an oversized line.");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) options.logger.info(text.startsWith("[voice]") ? text : `[voice] ${text}`);
    });
    child.stdin.on("error", () => undefined);
    void helper.exited.then(() => {
      clearTimeout(startTimer);
      const reason = helper.terminateReason ?? {
        code: "helper_unavailable",
        message: "The voice helper exited unexpectedly.",
      };
      readyReject(new VoiceHelperError(reason.code, reason.message));
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new VoiceHelperError(reason.code, reason.message));
      }
      pending.clear();
      if (running === helper) running = null;
      options.onExit?.();
    });
    return helper;
  };

  const terminateHelper = async (helper: RunningHelper, code: string, message: string): Promise<void> => {
    helper.terminateReason ??= { code, message };
    if (running === helper) running = null;
    if (helper.child.exitCode === null && helper.child.signalCode === null) {
      // Closing stdin lets the helper exit; SIGKILL makes sure the microphone is released now.
      helper.child.stdin.end();
      helper.child.kill("SIGKILL");
    }
    await helper.exited;
  };

  return {
    async request(method, params, requestOptions) {
      const helper = running ?? (running = start());
      await helper.ready;
      const timeoutMs = requestOptions?.timeoutMs ?? options.defaultTimeoutMs ?? 15_000;
      return await new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          helper.pending.delete(id);
          reject(new VoiceHelperError("timeout", `Voice ${method} timed out.`));
          void terminateHelper(helper, "timeout", `Voice ${method} timed out.`);
        }, timeoutMs);
        helper.pending.set(id, { resolve, reject, timer });
        helper.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    engine: () => running?.engine ?? null,
    isRunning: () => running !== null,
    async terminate(code = "helper_unavailable", message = "The voice helper was stopped.") {
      const helper = running;
      if (!helper) return;
      await terminateHelper(helper, code, message);
    },
  };
}
