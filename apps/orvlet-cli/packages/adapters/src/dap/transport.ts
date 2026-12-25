// Adapter processes and connections (specs/debugging.md "Lifetime and cleanup").
// An adapter runs in its own process group behind the parent-death watchdog and, when the
// project's command sandbox is enforced, inside the same OS sandbox a Bash command would get.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, connect as netConnect, type Socket } from "node:net";
import type { DebugSandboxRequest } from "@orvlet/contracts";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { prepareSandboxedSpawn } from "../sandbox/command-sandbox.js";
import { DapConnection } from "./connection.js";

const STDERR_TAIL_BYTES = 4 * 1024;
const CONNECT_RETRY_MS = 100;
const KILL_GRACE_MS = 1_000;
export const COMMAND_SANDBOX_ENV = "ORVLET_COMMAND_SANDBOX";

export interface AdapterProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandbox?: DebugSandboxRequest & { bubblewrapPath?: string };
  platform?: NodeJS.Platform;
}

/** A running adapter process; `kill` ends its whole process group. */
export class AdapterProcess {
  private stderrTail = "";
  private exitInfo: string | undefined;
  private readonly exited: Promise<void>;

  constructor(readonly child: ChildProcess) {
    this.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.exitInfo = signal ? `exited with signal ${signal}` : `exited with code ${code ?? "unknown"}`;
        resolve();
      });
      child.once("error", (error) => {
        this.exitInfo = `could not start: ${error.message}`;
        resolve();
      });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /**
   * A TCP adapter talks over its socket, so nothing else reads its stdout. The pipe must still be
   * drained: a debuggee that inherits it (dlv's default output mode) would block once it is full.
   */
  drainStdout(): void {
    this.child.stdout?.resume();
  }

  get running(): boolean {
    return this.exitInfo === undefined;
  }

  /** Exit status plus the stderr tail, for error messages. */
  describeExit(): string {
    const tail = this.stderrTail.trim();
    const status = this.exitInfo ?? "is running";
    return tail ? `${status}\n${tail}` : status;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  async waitForExit(timeoutMs: number): Promise<boolean> {
    return this.running ? waitFor(this.exited, timeoutMs) : true;
  }

  onExit(listener: () => void): void {
    void this.exited.then(listener);
  }

  /** SIGTERM to the process group, then SIGKILL after the grace period. Resolves once it exited. */
  async kill(): Promise<void> {
    if (!this.running) return;
    signalGroup(this.child, "SIGTERM");
    if (await waitFor(this.exited, KILL_GRACE_MS)) {
      // The adapter is gone; end anything left in its group (for example the debuggee).
      signalGroup(this.child, "SIGKILL");
      return;
    }
    signalGroup(this.child, "SIGKILL");
    await waitFor(this.exited, KILL_GRACE_MS);
  }

  /** Synchronous last resort (process exit). */
  killNow(): void {
    signalGroup(this.child, "SIGKILL");
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

async function waitFor(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const done = await Promise.race([promise.then(() => true as const), timeout]);
  clearTimeout(timer);
  return done;
}

/** Spawns the adapter detached (own process group), sandboxed when requested, behind the watchdog. */
export async function spawnAdapterProcess(options: AdapterProcessOptions): Promise<AdapterProcess> {
  const platform = options.platform ?? process.platform;
  let file = options.command;
  let args = [...options.args];
  const env: NodeJS.ProcessEnv = { ...options.env };
  if (options.sandbox) {
    const sandboxed = await prepareSandboxedSpawn({
      enforcement: options.sandbox.enforcement,
      ...(options.sandbox.bubblewrapPath ? { bubblewrapPath: options.sandbox.bubblewrapPath } : {}),
      mode: options.sandbox.mode,
      network: options.sandbox.network,
      workspaceRoot: options.sandbox.workspaceRoot,
      ...(options.sandbox.additionalWorkspaceRoots
        ? { additionalWorkspaceRoots: options.sandbox.additionalWorkspaceRoots }
        : {}),
      ...(options.sandbox.extraWritableRoots ? { extraWritableRoots: options.sandbox.extraWritableRoots } : {}),
      platform,
    });
    args = [...sandboxed.prefixArgs, file, ...args];
    file = sandboxed.file;
    env[COMMAND_SANDBOX_ENV] = options.sandbox.mode;
  }
  const wrapped = wrapWithParentDeathWatchdog(file, args, { platform });
  const child = spawn(wrapped.file, [...wrapped.args], {
    cwd: options.cwd,
    env,
    detached: true,
    stdio: (wrapped.wrapped ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) : ["pipe", "pipe", "pipe"]) as never,
    windowsHide: true,
  });
  if (wrapped.wrapped) attachParentDeathWatchdog(child);
  child.stdin?.on("error", () => undefined);
  const adapter = new AdapterProcess(child);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (error) => reject(new Error(`Could not start the debug adapter ${options.command}: ${error.message}`)));
  });
  return adapter;
}

export function stdioConnection(adapter: AdapterProcess): DapConnection {
  const { stdout, stdin } = adapter.child;
  if (!stdout || !stdin) throw new Error("The debug adapter has no stdio pipes");
  return new DapConnection(stdout, stdin);
}

/** A free loopback port for an adapter that listens on `${port}`. */
export function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("No free loopback port"))));
    });
  });
}

export interface TcpConnectOptions {
  host: string;
  port: number;
  deadline: number;
  signal?: AbortSignal;
  /** Stop retrying when this returns a reason (for example the adapter exited). */
  giveUp?: () => string | undefined;
}

/** Connects, retrying while the adapter is still starting to listen. */
export async function connectTcp(options: TcpConnectOptions): Promise<{ socket: Socket; connection: DapConnection }> {
  let lastError = "";
  while (Date.now() < options.deadline) {
    if (options.signal?.aborted) throw new Error("Connecting to the debug adapter was cancelled");
    const reason = options.giveUp?.();
    if (reason) throw new Error(reason);
    try {
      const socket = await connectOnce(options.host, options.port, options.deadline - Date.now());
      socket.setNoDelay(true);
      return { socket, connection: new DapConnection(socket, socket) };
    } catch (error) {
      lastError = (error as Error).message;
      await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS).unref?.());
    }
  }
  throw new Error(`Could not connect to the debug adapter at ${options.host}:${options.port}${lastError ? ` (${lastError})` : ""}`);
}

function connectOnce(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connection timed out"));
    }, Math.max(1, timeoutMs));
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}
