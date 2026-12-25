/* eslint-disable max-lines -- The keeper connection mirrors the engine process interface (requests, every event kind, exit) in one place. */
// Main's side of a kept Orvlet Engine (specs/persistent-provider-hosts.md, "Reattach sequence"):
// start a provider host keeper, attach to it over its private socket with the attach token, and use
// the connection exactly like the engine's own stdio. Reattach after a restart reads the record,
// checks the processes and the engine's loopback endpoint, and falls back to ending that keeper.
// Electron-free: the keeper command is passed in.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import {
  orvletEngineOutputMessageSchema,
  type OrvletEnginePower,
  type OrvletEngineActivity,
  type OrvletEngineLoadProgress,
  type OrvletEngineDownload,
  type OrvletEngineOptions,
  type OrvletEngineStatus,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineExit, OrvletEngineProcess } from "../orvletEngineProcess.js";
import { PROVIDER_HOST_PROTOCOL_VERSION, type ProviderHostKeeperConfig } from "./providerHostKeeper.js";
import { processIsAlive, readProviderHostRecord, removeProviderHostRecord, type ProviderHostRecord } from "./providerHostRecord.js";
import { connectProviderHostControl, isProviderHostKeeperProcess } from "@orvlet/shared/provider-host-control";

export { isProviderHostKeeperProcess };

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/** An engine reached through a keeper: an ordinary engine process plus its token and detach. */
export interface KeptEngineProcess extends OrvletEngineProcess {
  readonly accessToken: string;
  readonly keeperPid: number;
  /** True for a daemon started with `orvlet engine up`: detached, never ended, on quit. */
  readonly keepOnQuit: boolean;
  /** Leaves the engine running for a later Main (quit with the setting on). */
  detach(): Promise<void>;
}

export interface KeeperCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

interface AttachedEngine {
  pid: number;
  port: number;
  version: string;
  capabilities: string[];
  token: string;
}

/** Default reachability check: the engine's loopback API answers its token. */
export function verifyEngineEndpoint(engine: { port: number; token: string }, timeoutMs = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: engine.port,
        path: "/v1/models",
        method: "GET",
        headers: { Authorization: `Bearer ${engine.token}`, Host: `127.0.0.1:${engine.port}` },
        timeout: timeoutMs,
        agent: false,
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
    request.end();
  });
}

/** Connects and attaches; resolves with the connection once the keeper accepted the token. */
export function attachProviderHost(options: {
  socketPath: string;
  token: string;
  keeperPid: number;
  logger: Logger;
  timeoutMs?: number;
  /** Who started the keeper, from its record; a CLI daemon is detached on quit. */
  origin?: "app" | "cli";
}): Promise<KeptEngineProcess> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(options.socketPath);
    const statusListeners = new Set<(status: OrvletEngineStatus) => void>();
    const downloadsListeners = new Set<(downloads: OrvletEngineDownload[]) => void>();
    const activityListeners = new Set<(activity: OrvletEngineActivity) => void>();
    const loadProgressListeners = new Set<(event: OrvletEngineLoadProgress) => void>();
    let lastPower: OrvletEnginePower | undefined;
    const powerListeners = new Set<(power: OrvletEnginePower) => void>();
    const keyUsedListeners = new Set<(id: string) => void>();
    const apiToolsListeners = new Set<(event: unknown) => void>();
    const apiVideosListeners = new Set<(event: unknown) => void>();
    const exitListeners = new Set<(exit: OrvletEngineExit) => void>();
    const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
    let nextId = 0;
    let engine: AttachedEngine | null = null;
    let expected = false;
    let exitInfo: OrvletEngineExit | null = null;
    let closed: () => void = () => {};
    const whenClosed = new Promise<void>((done) => {
      closed = done;
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("The kept Orvlet Engine did not answer."));
    }, options.timeoutMs ?? 5_000);

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitInfo) return;
      exitInfo = { code, signal, expected };
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("The Orvlet Engine stopped before it answered."));
      }
      pending.clear();
      for (const listener of exitListeners) listener(exitInfo);
    };

    const write = (message: Record<string, unknown>): boolean => {
      if (socket.destroyed || socket.writableEnded) return false;
      socket.write(`${JSON.stringify(message)}\n`);
      return true;
    };

    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) handleLine(line);
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE_BYTES) socket.destroy();
    });
    socket.on("error", (error) => {
      if (!engine) {
        clearTimeout(timer);
        reject(error);
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (!engine) reject(new Error("The kept Orvlet Engine closed the connection."));
      finish(null, null);
      closed();
    });

    function handleLine(line: string) {
      let raw: { type?: unknown; event?: unknown; engine?: AttachedEngine; code?: unknown; signal?: unknown };
      try {
        raw = JSON.parse(line) as typeof raw;
      } catch {
        return;
      }
      if (raw.type === "keeper") {
        if (raw.event === "attached" && raw.engine && !engine) {
          engine = raw.engine;
          clearTimeout(timer);
          resolve(handle(engine));
        } else if (raw.event === "refused") {
          clearTimeout(timer);
          reject(new Error(`The kept Orvlet Engine refused to attach (${String(raw.code)}).`));
          socket.destroy();
        } else if (raw.event === "engineExit") {
          finish(typeof raw.code === "number" ? raw.code : null, typeof raw.signal === "string" ? (raw.signal as NodeJS.Signals) : null);
        }
        return;
      }
      const parsed = orvletEngineOutputMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === "response") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else entry.reject(new Error(message.error.message));
      } else if (message.type === "event") {
        if (message.event === "downloads") for (const listener of downloadsListeners) listener(message.downloads);
        else if (message.event === "activity") for (const listener of activityListeners) listener(message.activity);
        else if (message.event === "power") { lastPower = message.power; for (const listener of powerListeners) listener(message.power); }
        else if (message.event === "loadProgress") for (const listener of loadProgressListeners) listener(message.loadProgress);
        else if (message.event === "keyUsed") for (const listener of keyUsedListeners) listener(message.keyUsed.id);
        else if (message.event === "apiTools") for (const listener of apiToolsListeners) listener(message.apiTools);
        else if (message.event === "apiVideos") for (const listener of apiVideosListeners) listener(message.apiVideos);
        // A kept engine never has GPU capture (its keeper drops the launch switch); the Engine page reads `monitor`.
        else if (message.event === "gpuCapture") return;
        else for (const listener of statusListeners) listener(message.status);
      }
    }

    socket.once("connect", () => {
      write({ type: "attach", version: PROVIDER_HOST_PROTOCOL_VERSION, token: options.token });
    });

    function handle(attachedEngine: AttachedEngine): KeptEngineProcess {
      const leave = async (type: "detach" | "shutdown", waitMs: number) => {
        expected = true;
        if (!write({ type })) return;
        if (type === "detach") socket.end();
        let wait: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([whenClosed, new Promise((done) => (wait = setTimeout(done, waitMs)))]);
        clearTimeout(wait);
        socket.destroy();
      };
      return {
        pid: attachedEngine.pid,
        port: attachedEngine.port,
        version: attachedEngine.version,
        capabilities: attachedEngine.capabilities,
        accessToken: attachedEngine.token,
        keeperPid: options.keeperPid,
        keepOnQuit: options.origin === "cli",
        request(method, params, requestOptions) {
          const id = String(++nextId);
          return new Promise((resolveRequest, rejectRequest) => {
            const requestTimer = setTimeout(() => {
              pending.delete(id);
              rejectRequest(new Error(`The Orvlet Engine did not answer ${method} in time.`));
            }, requestOptions?.timeoutMs ?? REQUEST_TIMEOUT_MS);
            pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer: requestTimer });
            if (!write({ type: "request", id, method, ...(params ? { params } : {}) })) {
              pending.delete(id);
              clearTimeout(requestTimer);
              rejectRequest(new Error("The Orvlet Engine is not running."));
            }
          });
        },
        onStatus(listener) {
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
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
        onExit(listener) {
          if (exitInfo) {
            listener(exitInfo);
            return () => {};
          }
          exitListeners.add(listener);
          return () => exitListeners.delete(listener);
        },
        stop: () => leave("shutdown", 8_000),
        detach: () => leave("detach", 1_000),
      };
    }
  });
}

/**
 * Starts a keeper (detached, in its own session, without Main's parent-death watchdog), hands it the
 * configuration on stdin, waits until it listens and attaches.
 */
export async function startProviderHost(options: {
  command: KeeperCommand;
  folder: string;
  executablePath: string;
  engineToken: string;
  engineOptions: OrvletEngineOptions;
  engineEnv?: Record<string, string>;
  idleMinutes: number;
  idleMs?: number;
  logger: Logger;
  startTimeoutMs?: number;
}): Promise<KeptEngineProcess> {
  const attachToken = randomBytes(32).toString("hex");
  const config: ProviderHostKeeperConfig = {
    folder: options.folder,
    executablePath: options.executablePath,
    engineToken: options.engineToken,
    attachToken,
    engineOptions: options.engineOptions as Record<string, unknown>,
    idleMinutes: options.idleMinutes,
    ...(options.engineEnv ? { engineEnv: options.engineEnv } : {}),
    ...(options.idleMs ? { idleMs: options.idleMs } : {}),
  };
  const keeper = spawn(options.command.file, options.command.args, {
    detached: true,
    env: options.command.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const keeperPid = keeper.pid;
  const listening = await new Promise<{ socketPath: string }>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      keeper.kill("SIGTERM");
      reject(new Error("The provider host did not start in time."));
    }, options.startTimeoutMs ?? 30_000);
    keeper.stdout.setEncoding("utf8");
    keeper.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as { type?: string; socketPath?: string; message?: string };
        if (message.type === "listening" && message.socketPath) resolve({ socketPath: message.socketPath });
        else reject(new Error(`The provider host could not start: ${message.message ?? "unknown error"}`));
      } catch {
        reject(new Error("The provider host answered something unexpected."));
      }
    });
    keeper.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`The provider host exited (code ${code ?? "none"}).`));
    });
    keeper.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    keeper.stdin.on("error", () => undefined);
    keeper.stdin.end(`${JSON.stringify(config)}\n`);
  });
  // From now on the keeper does not depend on Main: no pipes, no reference.
  keeper.stdout.destroy();
  keeper.unref();
  if (!keeperPid) throw new Error("The provider host has no process id.");
  options.logger.info(`[provider-host] keeper started (pid ${keeperPid})`);
  return attachProviderHost({ socketPath: listening.socketPath, token: attachToken, keeperPid, logger: options.logger });
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processIsAlive(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((done) => setTimeout(done, 100));
  }
  return true;
}

async function endRecordedKeeper(folder: string, record: ProviderHostRecord, logger: Logger): Promise<void> {
  // End all works whether or not another Main is attached: a token-checked control connection may
  // ask the keeper to shut down (an attach would be refused as busy).
  try {
    const control = await connectProviderHostControl({ socketPath: record.socketPath, token: record.token, timeoutMs: 3_000 });
    control.shutdown();
    if (await waitForExit(record.keeperPid, 10_000)) {
      await removeProviderHostRecord(folder).catch(() => undefined);
      return;
    }
  } catch {
    // Unreachable or refused: try attaching, then a signal.
  }
  try {
    const attached = await attachProviderHost({ socketPath: record.socketPath, token: record.token, keeperPid: record.keeperPid, logger, timeoutMs: 3_000 });
    await attached.stop();
  } catch {
    if (processIsAlive(record.keeperPid) && (await isProviderHostKeeperProcess(record.keeperPid))) {
      try {
        process.kill(record.keeperPid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  await removeProviderHostRecord(folder).catch(() => undefined);
}

/**
 * Reattaches to the engine a previous Main left running, or returns null. Any failed check ends that
 * keeper and removes its record, so a fresh engine can start.
 */
export async function reattachProviderHost(options: {
  folder: string;
  logger: Logger;
  verify?: (engine: { port: number; token: string }) => Promise<boolean>;
}): Promise<KeptEngineProcess | null> {
  const read = await readProviderHostRecord(options.folder);
  if (read.kind === "unsafe") options.logger.warn(`[provider-host] ignored the record: ${read.reason}`);
  if (read.kind !== "record") return null;
  const { record } = read;
  if (!processIsAlive(record.keeperPid) || !processIsAlive(record.enginePid)) {
    await endRecordedKeeper(options.folder, record, options.logger);
    return null;
  }
  let attached: KeptEngineProcess;
  try {
    attached = await attachProviderHost({
      socketPath: record.socketPath,
      token: record.token,
      keeperPid: record.keeperPid,
      logger: options.logger,
      origin: record.origin ?? "app",
    });
  } catch (error) {
    options.logger.warn(`[provider-host] reattach failed: ${error instanceof Error ? error.message : String(error)}`);
    await endRecordedKeeper(options.folder, record, options.logger);
    return null;
  }
  const verified =
    attached.pid === record.enginePid &&
    (await (options.verify ?? verifyEngineEndpoint)({ port: attached.port, token: attached.accessToken }));
  if (!verified) {
    options.logger.warn("[provider-host] the kept engine did not pass its checks; ending it");
    await attached.stop().catch(() => undefined);
    await removeProviderHostRecord(options.folder).catch(() => undefined);
    return null;
  }
  options.logger.info(
    `[provider-host] reattached the kept engine (pid ${attached.pid}${record.origin === "cli" ? ", started by orvlet engine up" : ""})`,
  );
  return attached;
}

/** **End all**: ends every kept provider host of this data folder. Returns how many were ended. */
export async function endAllProviderHosts(options: { folder: string; logger: Logger }): Promise<number> {
  const read = await readProviderHostRecord(options.folder);
  if (read.kind !== "record") return 0;
  await endRecordedKeeper(options.folder, read.record, options.logger);
  options.logger.info("[provider-host] ended all kept provider hosts");
  return 1;
}
