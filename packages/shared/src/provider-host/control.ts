// A control connection to a provider host keeper (specs/persistent-provider-hosts.md, "Engine daemon
// from the command line"): what `orvlet engine status|ls|load|unload|down` use. It authenticates
// with the record's attach token, never receives the engine token, and sends only the engine
// methods the keeper allows on a control connection.
import { execFile } from "node:child_process";
import { connect, type Socket } from "node:net";
import { PROVIDER_HOST_PROTOCOL_VERSION } from "./keeper.js";
import { processIsAlive, readProviderHostRecord, removeProviderHostRecord, type ProviderHostRecord } from "./record.js";

const MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface ProviderHostControlInfo {
  engine: { pid: number; port: number; version: string; capabilities: string[] };
  keeper: { pid: number; startedAt: number; idleMinutes: number; origin: "app" | "cli"; attached: boolean };
}

export interface ProviderHostControl {
  readonly info: ProviderHostControlInfo;
  /**
   * One engine request; rejects with the engine's message when it answers `ok: false`. `onEvent`
   * receives `{type: "event"}` lines for this request before its answer (the keeper's `chat`).
   */
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    onEvent?: (event: Record<string, unknown>) => void,
  ): Promise<unknown>;
  /** Asks the keeper to end its engine and itself. */
  shutdown(): void;
  /** Resolves when the keeper closed the connection. */
  readonly closed: Promise<void>;
  close(): void;
}

export class ProviderHostControlError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ProviderHostControlError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseInfo(raw: Record<string, unknown>): ProviderHostControlInfo | null {
  const engine = raw.engine;
  const keeper = raw.keeper;
  if (!isRecord(engine) || !isRecord(keeper)) return null;
  if (typeof engine.pid !== "number" || typeof engine.port !== "number" || typeof keeper.pid !== "number") return null;
  return {
    engine: {
      pid: engine.pid,
      port: engine.port,
      version: typeof engine.version === "string" ? engine.version : "",
      capabilities: Array.isArray(engine.capabilities)
        ? engine.capabilities.filter((item): item is string => typeof item === "string")
        : [],
    },
    keeper: {
      pid: keeper.pid,
      startedAt: typeof keeper.startedAt === "number" ? keeper.startedAt : 0,
      idleMinutes: typeof keeper.idleMinutes === "number" ? keeper.idleMinutes : 0,
      origin: keeper.origin === "cli" ? "cli" : "app",
      attached: keeper.attached === true,
    },
  };
}

/** Opens a control connection; rejects when the keeper refuses it or does not answer in time. */
export function connectProviderHostControl(options: {
  socketPath: string;
  token: string;
  timeoutMs?: number;
}): Promise<ProviderHostControl> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(options.socketPath);
    const pending = new Map<
      string,
      {
        resolve(value: unknown): void;
        reject(error: Error): void;
        timer: NodeJS.Timeout;
        onEvent?: (event: Record<string, unknown>) => void;
      }
    >();
    let nextId = 0;
    let info: ProviderHostControlInfo | null = null;
    let markClosed: () => void = () => {};
    const closed = new Promise<void>((done) => {
      markClosed = done;
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new ProviderHostControlError("The engine daemon did not answer.", "timeout"));
    }, options.timeoutMs ?? 5_000);

    const failPending = (message: string) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new ProviderHostControlError(message, "closed"));
      }
      pending.clear();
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
      if (!info) {
        clearTimeout(timer);
        reject(new ProviderHostControlError(`Could not reach the engine daemon: ${error.message}`, "unreachable"));
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (!info) reject(new ProviderHostControlError("The engine daemon closed the connection.", "closed"));
      failPending("The engine daemon ended before it answered.");
      markClosed();
    });

    function handleLine(line: string) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(raw)) return;
      if (raw.type === "keeper") {
        if (raw.event === "control" && !info) {
          const parsed = parseInfo(raw);
          clearTimeout(timer);
          if (!parsed) {
            socket.destroy();
            reject(new ProviderHostControlError("The engine daemon answered something unexpected.", "invalid"));
            return;
          }
          info = parsed;
          resolve(handle(parsed));
        } else if (raw.event === "refused") {
          clearTimeout(timer);
          socket.destroy();
          const code = typeof raw.code === "string" ? raw.code : "refused";
          reject(new ProviderHostControlError(`The engine daemon refused the connection (${code}).`, code));
        }
        return;
      }
      if (raw.type === "event" && typeof raw.id === "string") {
        pending.get(raw.id)?.onEvent?.(raw);
        return;
      }
      if (raw.type === "response" && typeof raw.id === "string") {
        const entry = pending.get(raw.id);
        if (!entry) return;
        pending.delete(raw.id);
        clearTimeout(entry.timer);
        if (raw.ok === true) entry.resolve(raw.result);
        else {
          const error = isRecord(raw.error) ? raw.error : {};
          entry.reject(
            new ProviderHostControlError(
              typeof error.message === "string" ? error.message : "The engine refused the request.",
              typeof error.code === "string" ? error.code : "failed",
            ),
          );
        }
      }
    }

    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ type: "control", version: PROVIDER_HOST_PROTOCOL_VERSION, token: options.token })}\n`);
    });

    function handle(connected: ProviderHostControlInfo): ProviderHostControl {
      return {
        info: connected,
        closed,
        request(method, params, timeoutMs = 30_000, onEvent) {
          const id = String(++nextId);
          return new Promise((resolveRequest, rejectRequest) => {
            if (socket.destroyed || socket.writableEnded) {
              rejectRequest(new ProviderHostControlError("The engine daemon is not connected.", "closed"));
              return;
            }
            const requestTimer = setTimeout(() => {
              pending.delete(id);
              rejectRequest(new ProviderHostControlError(`The engine did not answer ${method} in time.`, "timeout"));
            }, timeoutMs);
            pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer: requestTimer, ...(onEvent ? { onEvent } : {}) });
            socket.write(`${JSON.stringify({ type: "request", id, method, ...(params ? { params } : {}) })}\n`);
          });
        },
        shutdown() {
          if (!socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        },
        close() {
          socket.end();
          socket.destroy();
        },
      };
    }
  });
}

/** True when `pid` runs a provider host keeper (Main's program or `orvlet engine __keeper`). */
export function isProviderHostKeeperProcess(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "command=", "-p", String(pid)], { timeout: 3_000 }, (error, stdout) => {
      // The keeper sets process.title ("Orvlet provider host"), which is what `ps` then shows.
      resolve(!error && (/providerHostKeeper|\bengine __keeper\b/u.test(stdout) || stdout.trim() === "Orvlet provider host"));
    });
  });
}

export type RunningProviderHost =
  | { kind: "none" }
  | { kind: "unsafe"; reason: string }
  | { kind: "stale"; record: ProviderHostRecord }
  | { kind: "running"; record: ProviderHostRecord };

/**
 * The keeper recorded in `folder`, when its processes still exist. A record whose keeper or engine is
 * gone is removed and reported as stale; an unsafe record is removed by the reader.
 */
export async function findRunningProviderHost(folder: string): Promise<RunningProviderHost> {
  const read = await readProviderHostRecord(folder);
  if (read.kind === "none") return { kind: "none" };
  if (read.kind === "unsafe") return { kind: "unsafe", reason: read.reason };
  const { record } = read;
  if (!processIsAlive(record.keeperPid) || !processIsAlive(record.enginePid)) {
    await removeProviderHostRecord(folder).catch(() => undefined);
    return { kind: "stale", record };
  }
  return { kind: "running", record };
}
