import { spawn } from "node:child_process";
import os from "node:os";
import {
  buildOrvletEngineHardwareEnv,
  resolveAppleSiliconHardwareProfile,
} from "@orvlet/shared/apple-silicon-hardware-profile";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  ORVLET_ENGINE_PROTOCOL_VERSION,
  orvletEngineOutputMessageSchema,
  type OrvletEnginePower,
  type OrvletEngineActivity,
  type OrvletEngineLoadProgress,
  type OrvletEngineDownload,
  type OrvletEngineOptions,
  type OrvletEngineStatus,
} from "@orvlet/shared/orvlet-engine";

/**
 * One Orvlet Engine process and its control channel (specs/orvlet-engine.md, "Lifecycle" and
 * "Control protocol"). Main owns it from the moment it is spawned until its exit is observed.
 *
 * - The engine runs in its own process group behind the parent-death watchdog, and it also exits
 *   on end of input: when Main dies both its stdin and the watchdog pipe close.
 * - Main writes `hello` (protocol version, access token, options) as the first line on stdin. The
 *   token never appears in argv or the environment.
 * - Readiness is only the owned child's own `ready` line, validated against the schema.
 * - Stopping closes stdin (the engine drains and exits within 1.5 s), then sends SIGTERM and finally
 *   SIGKILL to the process group, and resolves only after the exit is observed.
 */
export interface OrvletEngineProcess {
  readonly pid: number;
  readonly port: number;
  readonly version: string;
  readonly capabilities: readonly string[];
  /** One control request; rejects with the engine's error message or on timeout/exit. */
  request(method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>;
  /** A tracked request used by configure cancellation; its response remains pending until reply or process exit. */
  requestTracked?(method: string, params?: Record<string, unknown>): { id: string; response: Promise<unknown> };
  onStatus(listener: (status: OrvletEngineStatus) => void): () => void;
  /** The engine's download list, on each change (Model library). */
  onDownloads(listener: (downloads: OrvletEngineDownload[]) => void): () => void;
  /** What a chat request is doing now, at most once a second while it generates (engine monitor). */
  onPower?(listener: (power: OrvletEnginePower) => void): () => void;
  onActivity?(listener: (activity: OrvletEngineActivity) => void): () => void;
  /** Chat-model load events (specs/orvlet-engine-load-progress.md). */
  onLoadProgress?(listener: (event: OrvletEngineLoadProgress) => void): () => void;
  /** An API key was used (its id; at most once a minute per key). */
  onKeyUsed?(listener: (id: string) => void): () => void;
  /** MCP tools through the API: the engine asks Main (specs/engine-api-mcp-tools.md). */
  onApiTools?(listener: (event: unknown) => void): () => void;
  /** Videos on the engine port: the engine relays a request to Main (row 1630). */
  onApiVideos?(listener: (event: unknown) => void): () => void;
  /** Called once when the process exits; `expected` is true when `stop` asked for it. */
  onExit(listener: (exit: OrvletEngineExit) => void): () => void;
  stop(): Promise<void>;
  /**
   * Only for an engine reached through a provider host keeper (specs/persistent-provider-hosts.md):
   * the token the engine already has, and leaving it running for a later Main.
   */
  readonly accessToken?: string;
  detach?(): Promise<void>;
  /**
   * An engine daemon started with `orvlet engine up`: Main detaches from it on quit instead of
   * ending it (specs/persistent-provider-hosts.md, "Engine daemon from the command line").
   */
  readonly keepOnQuit?: boolean;
}

export interface OrvletEngineExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly expected: boolean;
}

export class OrvletEngineStartError extends Error {
  override readonly name = "OrvletEngineStartError";
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Merges Apple Silicon hardware-profile defaults into the Orvlet Engine child environment without
 * overwriting explicit caller or process overrides (specs/apple-silicon-hardware-acceleration-m5max.md).
 */
export function resolveOrvletEngineSpawnEnv(
  callerEnv?: NodeJS.ProcessEnv,
  host: { platform?: NodeJS.Platform; arch?: string; brandString?: string; physicalMemoryBytes?: number } = {},
): NodeJS.ProcessEnv | undefined {
  const platform = host.platform ?? process.platform;
  const arch = host.arch ?? process.arch;
  if (platform !== "darwin" || arch !== "arm64") return callerEnv;
  const baseEnv: NodeJS.ProcessEnv = callerEnv ? { ...callerEnv } : { ...process.env };
  const brandString = host.brandString ?? os.cpus()[0]?.model ?? "";
  const physicalMemoryBytes = host.physicalMemoryBytes ?? os.totalmem();
  const profile = resolveAppleSiliconHardwareProfile({
    brandString,
    physicalMemoryBytes,
  });
  if (!profile.generation.isAppleSilicon || profile.generation.kind === "unknown") return callerEnv;
  const hardwareDefaults = buildOrvletEngineHardwareEnv(profile, baseEnv);
  return { ...baseEnv, ...hardwareDefaults };
}

export async function startOrvletEngineProcess(options: {
  executablePath: string;
  token: string;
  engineOptions: OrvletEngineOptions;
  env?: NodeJS.ProcessEnv;
  logger: Logger;
  signal?: AbortSignal;
  startTimeoutMs?: number;
  /** After closing stdin, how long to wait before SIGTERM. */
  termDelayMs?: number;
  /** After SIGTERM, how long to wait before SIGKILL. */
  killDelayMs?: number;
  stopTimeoutMs?: number;
}): Promise<OrvletEngineProcess> {
  if (options.signal?.aborted) throw new OrvletEngineStartError("The Orvlet Engine start was cancelled.");
  const launch = wrapWithParentDeathWatchdog(options.executablePath, [], { platform: process.platform });
  const spawnEnv = resolveOrvletEngineSpawnEnv(options.env);
  const child = spawn(launch.file, [...launch.args], {
    detached: launch.wrapped,
    ...(spawnEnv ? { env: spawnEnv } : {}),
    stdio: (launch.wrapped
      ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"])
      : ["pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
  });
  if (launch.wrapped) attachParentDeathWatchdog(child);

  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let stopRequested = false;
  const exitListeners = new Set<(exit: OrvletEngineExit) => void>();
  const statusListeners = new Set<(status: OrvletEngineStatus) => void>();
  const downloadsListeners = new Set<(downloads: OrvletEngineDownload[]) => void>();
  const activityListeners = new Set<(activity: OrvletEngineActivity) => void>();
  const loadProgressListeners = new Set<(event: OrvletEngineLoadProgress) => void>();
  let lastPower: OrvletEnginePower | undefined;
  const powerListeners = new Set<(power: OrvletEnginePower) => void>();
  const keyUsedListeners = new Set<(id: string) => void>();
  const apiToolsListeners = new Set<(event: unknown) => void>();
  const apiVideosListeners = new Set<(event: unknown) => void>();
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  let nextRequestId = 0;
  let readyResolve: (value: { pid: number; port: number; version: string; capabilities: string[] }) => void = () => {};
  let readyReject: (error: Error) => void = () => {};
  const ready = new Promise<{ pid: number; port: number; version: string; capabilities: string[] }>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A rejection that nobody awaits yet (the child died after readiness) must not become unhandled.
  ready.catch(() => {});

  const exited = new Promise<void>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitInfo) return;
      exitInfo = { code, signal };
      for (const entry of pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error("The Orvlet Engine stopped before it answered."));
      }
      pending.clear();
      readyReject(
        new OrvletEngineStartError(
          launch.wrapped && (code === 126 || code === 127)
            ? `The Orvlet Engine could not be executed (${options.executablePath}, exit code ${code}).`
            : `The Orvlet Engine exited before it was ready (exit code ${code ?? "none"}${signal ? `, ${signal}` : ""}).`,
        ),
      );
      for (const listener of exitListeners) listener({ code, signal, expected: stopRequested });
      resolve();
    };
    child.once("exit", finish);
    child.once("error", (error) => {
      options.logger.warn(`[orvlet-engine] failed to start: ${error.message}`);
      finish(null, null);
    });
  });

  // stdout: newline-delimited control messages. A split line is joined; an oversized one is fatal.
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(line);
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_LINE_BYTES) {
      options.logger.warn("[orvlet-engine] control message exceeds its size limit; stopping the engine");
      buffer = "";
      void stop();
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      const text = line.trim();
      if (text) options.logger.info(text.startsWith("[orvlet-engine]") ? text : `[orvlet-engine] ${text}`);
    }
  });
  // A write to a closed pipe (the engine already exited) is reported by the exit handler.
  child.stdin.on("error", () => {});

  function handleLine(line: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      options.logger.warn("[orvlet-engine] ignored a control line that is not JSON");
      return;
    }
    const result = orvletEngineOutputMessageSchema.safeParse(parsed);
    if (!result.success) {
      if (parsed && typeof parsed === "object" && "type" in parsed && parsed.type === "ready") {
        readyReject(new OrvletEngineStartError("The Orvlet Engine sent an invalid readiness message. Check that the engine matches this version of Orvlet."));
        return;
      }
      options.logger.warn("[orvlet-engine] ignored a control message that does not match the protocol");
      return;
    }
    const message = result.data;
    switch (message.type) {
      case "ready":
        readyResolve({
          pid: message.pid,
          port: message.port,
          version: message.version,
          capabilities: message.capabilities,
        });
        return;
      case "response": {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else entry.reject(new Error(message.error.message));
        return;
      }
      case "event":
        if (message.event === "downloads") {
          for (const listener of downloadsListeners) listener(message.downloads);
        } else if (message.event === "power") {
          lastPower = message.power;
          for (const listener of powerListeners) listener(message.power);
        } else if (message.event === "activity") {
          for (const listener of activityListeners) listener(message.activity);
        } else if (message.event === "loadProgress") {
          for (const listener of loadProgressListeners) listener(message.loadProgress);
        } else if (message.event === "keyUsed") {
          for (const listener of keyUsedListeners) listener(message.keyUsed.id);
        } else if (message.event === "apiTools") {
          for (const listener of apiToolsListeners) listener(message.apiTools);
        } else if (message.event === "apiVideos") {
          for (const listener of apiVideosListeners) listener(message.apiVideos);
        } else if (message.event === "gpuCapture") {
          // The Engine page reads capture outcomes from `monitor` (row 1346); the trace path stays out of Main's log.
          options.logger.info(`[orvlet-engine] GPU capture ${message.gpuCapture.path ? "wrote a trace" : "ended without a trace"}`);
        } else {
          for (const listener of statusListeners) listener(message.status);
        }
        return;
      case "error":
        options.logger.warn(`[orvlet-engine] protocol error: ${message.error.message}`);
        return;
    }
  }

  function send(message: Record<string, unknown>): boolean {
    if (exitInfo || child.stdin.destroyed || child.stdin.writableEnded) return false;
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  function trackRequest(method: string, params: Record<string, unknown> | undefined, timeoutMs: number | null) {
    const id = String(++nextRequestId);
    let resolveResponse!: (value: unknown) => void;
    let rejectResponse!: (error: Error) => void;
    const response = new Promise<unknown>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    // Callers may race the tracked response against a cancellation acknowledgement. Keep a handler
    // attached so a process exit cannot produce an unhandled rejection before that race settles.
    void response.catch(() => {});
    const entry: { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout } = {
      resolve: resolveResponse,
      reject: rejectResponse,
    };
    if (timeoutMs !== null) {
      entry.timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        rejectResponse(new Error(`The Orvlet Engine did not answer ${method} in time.`));
      }, timeoutMs);
    }
    pending.set(id, entry);
    if (!send({ type: "request", id, method, ...(params ? { params } : {}) })) {
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      rejectResponse(new Error("The Orvlet Engine is not running."));
    }
    return { id, response };
  }

  let stopPromise: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopRequested = true;
    stopPromise = (async () => {
      if (exitInfo) return;
      const timers: NodeJS.Timeout[] = [];
      try {
        child.stdin.end();
        timers.push(
          setTimeout(() => {
            if (!exitInfo) child.kill("SIGTERM");
          }, options.termDelayMs ?? 2_000),
          setTimeout(
            () => {
              if (exitInfo) return;
              // Behind the watchdog the engine leads its own group; end the whole group.
              try {
                if (launch.wrapped && child.pid) process.kill(-child.pid, "SIGKILL");
                else child.kill("SIGKILL");
              } catch {
                child.kill("SIGKILL");
              }
            },
            (options.termDelayMs ?? 2_000) + (options.killDelayMs ?? 1_000),
          ),
        );
        await Promise.race([
          exited,
          new Promise<never>((_, reject) =>
            timers.push(
              setTimeout(
                () => reject(new Error("The Orvlet Engine did not exit within its shutdown deadline.")),
                options.stopTimeoutMs ?? 5_000,
              ),
            ),
          ),
        ]);
      } finally {
        for (const timer of timers) clearTimeout(timer);
      }
    })();
    return stopPromise;
  }

  const onAbort = () => {
    void stop().catch((error: unknown) =>
      options.logger.warn(`[orvlet-engine] ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  void exited.then(() => options.signal?.removeEventListener("abort", onAbort));

  send({ type: "hello", protocol: ORVLET_ENGINE_PROTOCOL_VERSION, token: options.token, options: options.engineOptions });

  const startTimeoutMs = options.startTimeoutMs ?? 20_000;
  let startTimer: NodeJS.Timeout | undefined;
  let announced: { pid: number; port: number; version: string; capabilities: string[] };
  try {
    announced = await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        startTimer = setTimeout(
          () => reject(new OrvletEngineStartError(`The Orvlet Engine did not report readiness within ${startTimeoutMs} ms.`)),
          startTimeoutMs,
        );
      }),
    ]);
  } catch (error) {
    await stop().catch(() => {});
    throw error instanceof OrvletEngineStartError
      ? error
      : new OrvletEngineStartError(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(startTimer);
  }
  // The readiness message must come from the child this Main spawned.
  if (announced.pid !== child.pid) {
    await stop().catch(() => {});
    throw new OrvletEngineStartError("The Orvlet Engine reported a process id that is not the one Orvlet started.");
  }
  if (options.signal?.aborted) {
    await stop().catch(() => {});
    throw new OrvletEngineStartError("The Orvlet Engine start was cancelled.");
  }

  return {
    pid: announced.pid,
    port: announced.port,
    version: announced.version,
    capabilities: announced.capabilities,
    request(method, params, requestOptions) {
      return trackRequest(method, params, requestOptions?.timeoutMs ?? REQUEST_TIMEOUT_MS).response;
    },
    requestTracked(method, params) {
      return trackRequest(method, params, null);
    },
    onDownloads(listener) {
      downloadsListeners.add(listener);
      return () => downloadsListeners.delete(listener);
    },
    onPower(listener) {
      powerListeners.add(listener);
      if (lastPower) listener(lastPower);
      return () => powerListeners.delete(listener);
    },
    onActivity(listener) {
      activityListeners.add(listener);
      return () => activityListeners.delete(listener);
    },
    onLoadProgress(listener) {
      loadProgressListeners.add(listener);
      return () => loadProgressListeners.delete(listener);
    },
    onKeyUsed(listener) {
      keyUsedListeners.add(listener);
      return () => keyUsedListeners.delete(listener);
    },
    onApiTools(listener) {
      apiToolsListeners.add(listener);
      return () => apiToolsListeners.delete(listener);
    },
    onApiVideos(listener) {
      apiVideosListeners.add(listener);
      return () => apiVideosListeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    onExit(listener) {
      if (exitInfo) {
        listener({ ...exitInfo, expected: stopRequested });
        return () => {};
      }
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    stop,
  };
}
