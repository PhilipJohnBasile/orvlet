/* eslint-disable max-lines -- The keeper is one state machine for the engine process, attach/control connections, idle shutdown and the last-model record; splitting it would spread one ownership rule across files. */
// The provider host keeper (specs/persistent-provider-hosts.md): a small Node program, run by
// Orvlet's own executable as Node (or by the CLI as `orvlet engine __keeper`), that keeps an Orvlet
// Engine alive across an app restart or without the app. It holds the engine's stdin (the engine
// exits on end of stdin), lets exactly one authenticated Main attach over a private Unix socket,
// relays control lines both ways, answers a few control connections (`orvlet engine status`, ...),
// and ends the engine and itself after its idle timeout without a Main, on `shutdown`, or when the
// engine exits. It owns no task state.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { appendFile, chmod } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  ensurePrivateFolder,
  providerHostSocketPath,
  removeProviderHostRecord,
  removeStaleSocket,
  writeProviderHostRecord,
} from "./record.js";
import { createKeeperChatRelay, KEEPER_CHAT_METHOD } from "./keeper-chat.js";
import { createKeeperDecideRelay, KEEPER_DECIDE_METHOD } from "./keeper-decide.js";
import { modelRevisionDigest, writeEngineLastModel } from "./last-model.js";

export const PROVIDER_HOST_PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const ATTACH_TIMEOUT_MS = 5_000;
const ENGINE_READY_TIMEOUT_MS = 20_000;
/** Control connections (the CLI) allowed at once besides the attached Main. */
export const MAX_CONTROL_CONNECTIONS = 4;
/** Engine methods a control connection may call; everything else is refused without reaching the engine. */
export const CONTROL_METHODS: ReadonlySet<string> = new Set(["status", "monitor", "listModels", "loadedModels", "load", "unload"]);

/** The keeper's configuration: the first line Main writes on the keeper's stdin (never argv/env). */
export interface ProviderHostKeeperConfig {
  folder: string;
  executablePath: string;
  engineArgs?: string[];
  engineEnv?: Record<string, string>;
  /** The engine's own access token, handed to the engine in `hello` and to an attached Main. */
  engineToken: string;
  /** The attach token a Main must present on the socket. */
  attachToken: string;
  engineOptions: Record<string, unknown>;
  idleMinutes: number;
  /** Test seam: milliseconds instead of minutes. */
  idleMs?: number;
  /** Who starts the keeper (recorded); absent means the Orvlet app. */
  origin?: "app" | "cli";
}

interface EngineReady {
  pid: number;
  port: number;
  version: string;
  capabilities: string[];
}

function sameToken(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/** Splits a stream into newline-delimited lines with a size limit. */
function lineReader(onLine: (line: string) => void, onOverflow: () => void) {
  let buffer = "";
  return (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onLine(line);
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = "";
      onOverflow();
    }
  };
}

export interface RunningKeeper {
  socketPath: string;
  engine: EngineReady;
  /** Resolves when the keeper has ended the engine and cleaned up. */
  finished: Promise<void>;
  shutdown(reason: string): Promise<void>;
}

export async function runProviderHostKeeper(config: ProviderHostKeeperConfig): Promise<RunningKeeper> {
  await ensurePrivateFolder(config.folder);
  const logPath = join(config.folder, "engine-keeper.log");
  const log = (message: string) => {
    // Only lifecycle facts: never tokens, prompts or engine output.
    void appendFile(logPath, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 }).catch(() => undefined);
  };

  const launch = wrapWithParentDeathWatchdog(config.executablePath, config.engineArgs ?? [], { platform: process.platform });
  // The engine is a native program; the keeper's own "run as Node" switch is not passed on.
  const engineEnv: NodeJS.ProcessEnv = { ...process.env, ...config.engineEnv };
  delete engineEnv.ELECTRON_RUN_AS_NODE;
  // Metal GPU capture is a developer session of one app engine, never a kept engine's
  // (specs/orvlet-engine-power-and-diagnostics.md, "Metal GPU trace capture").
  delete engineEnv.MTL_CAPTURE_ENABLED;
  const engine = spawn(launch.file, [...launch.args], {
    detached: launch.wrapped,
    env: engineEnv,
    stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) : ["pipe", "pipe", "pipe"]) as [
      "pipe",
      "pipe",
      "pipe",
    ],
  }) as ChildProcessWithoutNullStreams;
  if (launch.wrapped) attachParentDeathWatchdog(engine);
  engine.stdin.on("error", () => undefined);
  engine.stderr.resume();

  let attached: { socket: Socket; generation: number } | null = null;
  let generation = 0;
  const controls = new Map<number, Socket>();
  const pendingInternal = new Map<string, (message: Record<string, unknown>) => void>();
  /** Successful `load` requests whose answer records the picked model: tagged id → model id. */
  const pendingLoads = new Map<string, string>();
  let nextInternalId = 0;
  let nextControlId = 0;
  const startedAt = Date.now();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let server: Server | null = null;
  let socketPath = "";
  let ending: Promise<void> | null = null;
  let finishedResolve: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    finishedResolve = resolve;
  });
  let engineExited = false;
  const engineExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    engine.once("exit", (code, signal) => {
      engineExited = true;
      resolve({ code, signal });
    });
    engine.once("error", () => {
      engineExited = true;
      resolve({ code: null, signal: null });
    });
  });

  let readyResolve: (ready: EngineReady) => void = () => {};
  const ready = new Promise<EngineReady>((resolve) => {
    readyResolve = resolve;
  });

  const sendToMain = (line: string) => {
    if (attached && !attached.socket.destroyed) attached.socket.write(`${line}\n`);
  };

  /** A keeper-owned engine request (never exposed to Main or a control connection). */
  const sendInternal = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      if (engineExited) {
        resolve({ ok: false });
        return;
      }
      const id = `k${++nextInternalId}`;
      const timer = setTimeout(() => {
        pendingInternal.delete(id);
        resolve({ ok: false });
      }, timeoutMs);
      pendingInternal.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      engine.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
    });

  /**
   * After a successful load, remember the exact model and its content revision (row 2281). Every
   * load counts, from Main or a control connection; the newest one wins.
   */
  const captureLastModel = async (modelId: string) => {
    const answer = await sendInternal("listModels", {}, 120_000);
    if (answer.ok === false) return;
    const entries = Array.isArray(answer.result) ? answer.result : [];
    const entry = entries.find((value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && (value as { id?: unknown }).id === modelId);
    if (!entry) return;
    const path = typeof entry.path === "string" ? entry.path : "";
    const format = typeof entry.format === "string" ? entry.format : "";
    const sizeBytes = typeof entry.sizeBytes === "number" && Number.isInteger(entry.sizeBytes) && entry.sizeBytes >= 0 ? entry.sizeBytes : 0;
    if (!path) return;
    try {
      await writeEngineLastModel(config.folder, {
        version: 1,
        modelId,
        format,
        path,
        sizeBytes,
        revisionDigest: await modelRevisionDigest(path),
        savedAt: Date.now(),
      });
      log(`remembered the last model ${modelId}`);
    } catch (error) {
      log(`could not remember the last model: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  engine.stdout.on(
    "data",
    lineReader(
      (line) => {
        let message: { type?: unknown; id?: unknown; pid?: unknown; port?: unknown; version?: unknown; capabilities?: unknown; ok?: unknown; result?: unknown; error?: unknown };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          return;
        }
        if (message.type === "ready" && typeof message.pid === "number" && typeof message.port === "number") {
          readyResolve({
            pid: message.pid,
            port: message.port,
            version: typeof message.version === "string" ? message.version : "",
            capabilities: Array.isArray(message.capabilities) ? message.capabilities.filter((item): item is string => typeof item === "string") : [],
          });
          return;
        }
        if (message.type === "response" && typeof message.id === "string") {
          const internal = pendingInternal.get(message.id);
          if (internal) {
            pendingInternal.delete(message.id);
            internal(message as Record<string, unknown>);
            return;
          }
          const picked = pendingLoads.get(message.id);
          if (picked !== undefined) {
            pendingLoads.delete(message.id);
            if (message.ok !== false) {
              const result = message.result as { model?: { id?: unknown } } | undefined;
              const modelId = typeof result?.model?.id === "string" ? result.model.id : picked;
              void captureLastModel(modelId);
            }
          }
          const [owner = "", ...rest] = message.id.split(":");
          // A control connection's answer goes back to that connection only.
          if (owner.startsWith("c")) {
            const control = controls.get(Number(owner.slice(1)));
            if (control && !control.destroyed) control.write(`${JSON.stringify({ ...message, id: rest.join(":") })}\n`);
            return;
          }
          // Only the attached Main's own requests are answered; earlier Mains' late answers are dropped.
          if (!attached || owner !== String(attached.generation)) return;
          sendToMain(JSON.stringify({ ...message, id: rest.join(":") }));
          return;
        }
        sendToMain(line);
      },
      () => void shutdown("engine control line too large"),
    ),
  );

  const armIdle = () => {
    clearTimeout(idleTimer);
    const idleMs = config.idleMs ?? config.idleMinutes * 60_000;
    idleTimer = setTimeout(() => void shutdown("idle timeout"), idleMs);
  };

  const detachCurrent = () => {
    if (!attached) return;
    const socket = attached.socket;
    attached = null;
    socket.end();
    armIdle();
    log("main detached");
  };

  function shutdown(reason: string): Promise<void> {
    if (ending) return ending;
    ending = (async () => {
      log(`ending: ${reason}`);
      clearTimeout(idleTimer);
      if (attached) {
        attached.socket.write(`${JSON.stringify({ type: "keeper", event: "ended", reason })}\n`);
        attached.socket.end();
        attached = null;
      }
      for (const control of controls.values()) {
        control.write(`${JSON.stringify({ type: "keeper", event: "ended", reason })}\n`);
        control.end();
      }
      controls.clear();
      server?.close();
      if (!engineExited) {
        engine.stdin.end();
        const term = setTimeout(() => {
          if (!engineExited) engine.kill("SIGTERM");
        }, 2_000);
        const kill = setTimeout(() => {
          if (engineExited) return;
          try {
            if (launch.wrapped && engine.pid) process.kill(-engine.pid, "SIGKILL");
            else engine.kill("SIGKILL");
          } catch {
            engine.kill("SIGKILL");
          }
        }, 3_000);
        await engineExit;
        clearTimeout(term);
        clearTimeout(kill);
      }
      if (socketPath) await removeStaleSocket(socketPath);
      await removeProviderHostRecord(config.folder).catch(() => undefined);
      finishedResolve();
    })();
    return ending;
  }

  void engineExit.then(({ code, signal }) => {
    if (attached) sendToMain(JSON.stringify({ type: "keeper", event: "engineExit", code, signal }));
    void shutdown(`engine exited (${signal ?? `code ${code ?? "none"}`})`);
  });

  engine.stdin.write(
    `${JSON.stringify({ type: "hello", protocol: 1, token: config.engineToken, options: config.engineOptions })}\n`,
  );
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  const announced = await Promise.race([
    ready,
    engineExit.then(() => null),
    new Promise<null>((resolve) => {
      readyTimer = setTimeout(() => resolve(null), ENGINE_READY_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(readyTimer);
  if (!announced || announced.pid !== engine.pid) {
    await shutdown(announced ? "engine reported another process id" : "engine did not become ready");
    throw new Error("The Orvlet Engine did not start in the provider host.");
  }

  socketPath = await providerHostSocketPath(config.folder);
  await removeStaleSocket(socketPath);
  const handleControl = (
    socket: Socket,
    id: number,
    message: { type?: unknown; id?: unknown; method?: unknown; params?: unknown },
  ) => {
    if (message.type === "shutdown") {
      void shutdown("ended from the command line");
      return;
    }
    if (message.type !== "request" || typeof message.id !== "string" || message.id.length > 64) return;
    if (message.method === KEEPER_DECIDE_METHOD) {
      decisions.relay(socket, message.id, message.params);
      return;
    }
    if (message.method === KEEPER_CHAT_METHOD) {
      chats.relay(socket, message.id, message.params);
      return;
    }
    if (typeof message.method !== "string" || !CONTROL_METHODS.has(message.method)) {
      socket.write(
        `${JSON.stringify({ type: "response", id: message.id, ok: false, error: { code: "forbidden", message: "This request is not available on a control connection." } })}\n`,
      );
      return;
    }
    if (engineExited) return;
    // Using the daemon from the command line counts as activity while no Main is attached.
    if (!attached) armIdle();
    const requestId = `c${id}:${message.id}`;
    const params = message.params as { model?: unknown } | undefined;
    if (message.method === "load" && typeof params?.model === "string" && params.model) {
      pendingLoads.set(requestId, params.model);
    }
    engine.stdin.write(
      `${JSON.stringify({ type: "request", id: requestId, method: message.method, ...(message.params !== undefined ? { params: message.params } : {}) })}\n`,
    );
  };

  // The keeper-local `chat` (specs/persistent-provider-hosts.md, "CLI parity"): the engine token stays here.
  const chats = createKeeperChatRelay({
    port: announced.port,
    token: config.engineToken,
    isRunning: () => !engineExited,
    onActivity: () => {
      if (!attached && !ending) armIdle();
    },
  });

  // The keeper-local `decide` (System One decisions from the command line): the engine token stays here too.
  const decisions = createKeeperDecideRelay({
    port: announced.port,
    token: config.engineToken,
    isRunning: () => !engineExited,
    onActivity: () => {
      if (!attached && !ending) armIdle();
    },
  });

  server = createServer((socket) => {
    let authenticated = false;
    let controlId: number | null = null;
    const attachTimer = setTimeout(() => {
      if (!authenticated) socket.destroy();
    }, ATTACH_TIMEOUT_MS);
    const refuse = (code: string) => {
      socket.end(`${JSON.stringify({ type: "keeper", event: "refused", code })}\n`);
    };
    socket.on("error", () => undefined);
    socket.on(
      "data",
      lineReader(
        (line) => {
          let message: { type?: unknown; version?: unknown; token?: unknown; id?: unknown };
          try {
            message = JSON.parse(line) as typeof message;
          } catch {
            refuse("invalid");
            return;
          }
          if (!authenticated) {
            clearTimeout(attachTimer);
            if (message.type === "control") {
              if (message.version !== PROVIDER_HOST_PROTOCOL_VERSION || typeof message.token !== "string") {
                refuse("invalid");
                return;
              }
              if (!sameToken(message.token, config.attachToken)) {
                log("refused a control connection with a wrong token");
                refuse("unauthorized");
                return;
              }
              if (controls.size >= MAX_CONTROL_CONNECTIONS) {
                refuse("busy");
                return;
              }
              authenticated = true;
              controlId = ++nextControlId;
              controls.set(controlId, socket);
              // Never the engine token: only an attached Main receives it.
              socket.write(
                `${JSON.stringify({
                  type: "keeper",
                  event: "control",
                  engine: { pid: announced.pid, port: announced.port, version: announced.version, capabilities: announced.capabilities },
                  keeper: { pid: process.pid, startedAt, idleMinutes: config.idleMinutes, origin: config.origin ?? "app", attached: attached !== null },
                })}\n`,
              );
              return;
            }
            if (message.type !== "attach" || message.version !== PROVIDER_HOST_PROTOCOL_VERSION || typeof message.token !== "string") {
              refuse("invalid");
              return;
            }
            if (!sameToken(message.token, config.attachToken)) {
              log("refused an attach with a wrong token");
              refuse("unauthorized");
              return;
            }
            if (attached) {
              refuse("busy");
              return;
            }
            authenticated = true;
            clearTimeout(idleTimer);
            generation += 1;
            attached = { socket, generation };
            log("main attached");
            socket.write(
              `${JSON.stringify({ type: "keeper", event: "attached", engine: { ...announced, token: config.engineToken } })}\n`,
            );
            return;
          }
          if (controlId !== null) {
            handleControl(socket, controlId, message as { type?: unknown; id?: unknown; method?: unknown; params?: unknown });
            return;
          }
          if (!attached || attached.socket !== socket) return;
          if (message.type === "detach") {
            detachCurrent();
            return;
          }
          if (message.type === "shutdown") {
            void shutdown("ended by Orvlet");
            return;
          }
          // Only engine requests are relayed; their ids are tagged with this attachment.
          if (message.type === "request" && typeof message.id === "string" && !engineExited) {
            const requestId = `${attached.generation}:${message.id}`;
            const params = (message as { params?: { model?: unknown } }).params;
            if ((message as { method?: unknown }).method === "load" && typeof params?.model === "string" && params.model) {
              pendingLoads.set(requestId, params.model);
            }
            engine.stdin.write(`${JSON.stringify({ ...message, id: requestId })}\n`);
          }
        },
        () => socket.destroy(),
      ),
    );
    socket.on("close", () => {
      clearTimeout(attachTimer);
      if (controlId !== null) controls.delete(controlId);
      chats.cancel(socket);
      decisions.cancel(socket);
      if (attached?.socket === socket) {
        attached = null;
        armIdle();
        log("main disconnected");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(socketPath, () => {
      server!.off("error", reject);
      resolve();
    });
  });
  await chmod(socketPath, 0o600);
  await writeProviderHostRecord(config.folder, {
    version: 1,
    kind: "orvlet-engine",
    keeperPid: process.pid,
    enginePid: announced.pid,
    socketPath,
    token: config.attachToken,
    startedAt: Date.now(),
    idleMinutes: config.idleMinutes,
    executablePath: config.executablePath,
    origin: config.origin ?? "app",
  });
  armIdle();
  log(`engine running (pid ${announced.pid})`);
  return { socketPath, engine: announced, finished, shutdown };
}
