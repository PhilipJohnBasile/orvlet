// The CLI's local Whisper voice input (specs/cli-voice.md, "Transcription engine"): which engine the
// user chose in Orvlet's Settings → Voice, and the private Orvlet Engine process the CLI starts for
// it. The engine listens only on 127.0.0.1; its token stays in this process's memory.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolveVoicePreferences } from "@orvlet/shared";
import { ORVLET_ENGINE_PROTOCOL_VERSION } from "@orvlet/shared/orvlet-engine";
import { buildOrvletEngineOptions, type OrvletEngineOptionSettings } from "@orvlet/shared/orvlet-engine-options";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  defaultEngineExecutableCandidates,
  orvletEngineDisabled,
  readDesktopSettings,
  resolveDesktopDataRoot,
  resolveDesktopHome,
} from "../engine-daemon/command.js";

/** The private engine stays up this long after a dictation, so the Whisper model stays loaded. */
export const VOICE_ENGINE_IDLE_MS = 3 * 60_000;
const ENGINE_READY_TIMEOUT_MS = 20_000;
const MAX_ENGINE_LINE_CHARS = 1_000_000;

export const LOCAL_WHISPER_MODELS_MISSING =
  "Choose a Whisper checkpoint folder and a Silero VAD model in Orvlet's Settings → Voice, or choose another transcription engine.";
export const VOICE_ENGINE_DISABLED =
  "Local Whisper needs the Orvlet Engine, which ORVLET_DISABLE_ORVLET_ENGINE turned off.";
export const VOICE_ENGINE_MISSING =
  "Local Whisper needs the Orvlet Engine: install Orvlet, or set ORVLET_ENGINE_EXECUTABLE.";

/** The transcription engine chosen in Orvlet's Settings → Voice (the desktop settings file). */
export type CliVoiceEngineChoice =
  | { kind: "onDevice" }
  | { kind: "localWhisper"; whisperModelPath: string; vadModelPath: string }
  | { kind: "localWhisperMissingModels" };

export function resolveCliVoiceEngine(env: NodeJS.ProcessEnv): CliVoiceEngineChoice {
  const preferences = resolveVoicePreferences(readDesktopSettings(resolveDesktopHome(env)));
  if (preferences.engine !== "localWhisper") return { kind: "onDevice" };
  if (!preferences.whisperModelPath || !preferences.vadModelPath) return { kind: "localWhisperMissingModels" };
  return { kind: "localWhisper", whisperModelPath: preferences.whisperModelPath, vadModelPath: preferences.vadModelPath };
}

export interface VoiceEngineEndpoint {
  /** `http://127.0.0.1:<port>/v1` */
  baseUrl: string;
  token: string;
}

export interface PrivateVoiceEngine {
  /** Starts the engine when it is not running; resolves with its loopback endpoint. */
  acquire(): Promise<VoiceEngineEndpoint>;
  /** A dictation ended: the engine stops after the idle time unless another one starts. */
  release(): void;
  /** Ends the engine now (CLI exit). */
  dispose(): Promise<void>;
  running(): boolean;
}

interface RunningEngine {
  child: ChildProcessWithoutNullStreams;
  wrapped: boolean;
  endpoint: VoiceEngineEndpoint;
  exited: Promise<void>;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export function createPrivateVoiceEngine(options: {
  env: NodeJS.ProcessEnv;
  idleMs?: number;
  readyTimeoutMs?: number;
  logger?: { info(message: string): void; warn(message: string): void };
}): PrivateVoiceEngine {
  const idleMs = options.idleMs ?? VOICE_ENGINE_IDLE_MS;
  let current: RunningEngine | null = null;
  let starting: Promise<RunningEngine> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = async (engine: RunningEngine): Promise<void> => {
    if (current === engine) current = null;
    if (engine.child.exitCode !== null || engine.child.signalCode !== null) return;
    // The engine exits at the end of stdin; SIGTERM and then SIGKILL make sure it does.
    engine.child.stdin.end();
    const term = setTimeout(() => engine.child.kill("SIGTERM"), 2_000);
    const kill = setTimeout(() => {
      try {
        if (engine.wrapped && engine.child.pid) process.kill(-engine.child.pid, "SIGKILL");
        else engine.child.kill("SIGKILL");
      } catch {
        engine.child.kill("SIGKILL");
      }
    }, 3_000);
    await engine.exited;
    clearTimeout(term);
    clearTimeout(kill);
  };

  const start = async (): Promise<RunningEngine> => {
    if (orvletEngineDisabled(options.env)) throw new Error(VOICE_ENGINE_DISABLED);
    let executable: string | undefined;
    for (const candidate of defaultEngineExecutableCandidates(options.env)) {
      if (await isExecutableFile(candidate)) {
        executable = candidate;
        break;
      }
    }
    if (!executable) throw new Error(VOICE_ENGINE_MISSING);
    const home = resolveDesktopHome(options.env);
    const settings = readDesktopSettings(home);
    const engineOptions = buildOrvletEngineOptions(
      settings as OrvletEngineOptionSettings,
      resolveDesktopDataRoot(options.env, home, settings),
      home,
    );
    const token = randomBytes(32).toString("hex");
    const launch = wrapWithParentDeathWatchdog(executable, [], { platform: process.platform });
    const env: NodeJS.ProcessEnv = { ...options.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(launch.file, [...launch.args], {
      detached: launch.wrapped,
      env,
      stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) : ["pipe", "pipe", "pipe"]) as [
        "pipe",
        "pipe",
        "pipe",
      ],
    }) as ChildProcessWithoutNullStreams;
    if (launch.wrapped) attachParentDeathWatchdog(child);
    child.stdin.on("error", () => undefined);
    // Engine diagnostics are not voice data; they are not kept.
    child.stderr.resume();
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    const ready = new Promise<{ pid: number; port: number }>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(
        () => reject(new Error("The Orvlet Engine did not start in time for voice input.")),
        options.readyTimeoutMs ?? ENGINE_READY_TIMEOUT_MS,
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          try {
            const message = JSON.parse(line) as { type?: unknown; pid?: unknown; port?: unknown };
            if (message.type === "ready" && typeof message.pid === "number" && typeof message.port === "number") {
              clearTimeout(timer);
              resolve({ pid: message.pid, port: message.port });
            }
          } catch {
            // Not a control line.
          }
        }
        if (buffer.length > MAX_ENGINE_LINE_CHARS) buffer = "";
      });
      void exited.then(() => {
        clearTimeout(timer);
        reject(new Error("The Orvlet Engine stopped before it was ready for voice input."));
      });
    });
    ready.catch(() => undefined);
    child.stdin.write(
      `${JSON.stringify({ type: "hello", protocol: ORVLET_ENGINE_PROTOCOL_VERSION, token, options: engineOptions })}\n`,
    );
    let announced: { pid: number; port: number };
    try {
      announced = await ready;
    } catch (error) {
      await stop({ child, wrapped: launch.wrapped, endpoint: { baseUrl: "", token: "" }, exited });
      throw error;
    }
    const engine: RunningEngine = {
      child,
      wrapped: launch.wrapped,
      endpoint: { baseUrl: `http://127.0.0.1:${announced.port}/v1`, token },
      exited,
    };
    if (announced.pid !== child.pid || !Number.isInteger(announced.port) || announced.port <= 0 || announced.port > 65_535) {
      await stop(engine);
      throw new Error("The Orvlet Engine reported an unexpected process for voice input.");
    }
    void exited.then(() => {
      if (current === engine) current = null;
    });
    options.logger?.info(`[voice] private Orvlet Engine ready (pid ${announced.pid})`);
    return engine;
  };

  let disposed = false;
  return {
    async acquire() {
      if (disposed) throw new Error("Voice input has ended.");
      clearTimeout(idleTimer);
      if (current) return current.endpoint;
      starting ??= start().finally(() => {
        starting = null;
      });
      const engine = await starting;
      if (disposed) {
        await stop(engine);
        throw new Error("Voice input has ended.");
      }
      current = engine;
      return engine.endpoint;
    },
    release() {
      clearTimeout(idleTimer);
      const engine = current;
      if (!engine) return;
      idleTimer = setTimeout(() => void stop(engine), idleMs);
      idleTimer.unref?.();
    },
    async dispose() {
      disposed = true;
      clearTimeout(idleTimer);
      const pending = starting;
      if (pending) await pending.then((engine) => stop(engine), () => undefined);
      if (current) await stop(current);
    },
    running: () => current !== null,
  };
}
