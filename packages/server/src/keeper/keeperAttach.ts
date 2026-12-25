// The attach bridge: what the SSH exec runs. It connects its stdio to the keeper's socket, starting
// the keeper first when none is running. When the SSH connection ends the bridge ends and the keeper
// stays (specs/ssh-remote-workspaces.md).
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { KEEPER_STOP_MESSAGE_TYPE, keeperPaths, readLineFromStream } from "./keeperProtocol.js";

export interface KeeperAttachOptions {
  runtimeRoot: string;
  key: string;
  mode: "attach" | "stop";
  /** Starts a detached keeper process for the key; only used by `attach`. */
  startKeeper: (logFd: number) => ChildProcess;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  log: (...args: unknown[]) => void;
  connectTimeoutMs?: number;
}

function tryConnect(path: string): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(undefined));
  });
}

/** Starts the keeper detached: its own session, no stdio shared with the SSH channel. */
export function spawnDetachedKeeper(scriptPath: string, key: string, env: NodeJS.ProcessEnv, logFd: number): ChildProcess {
  const child = spawn(process.execPath, [scriptPath, "--keeper-serve", key], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env,
  });
  child.unref();
  return child;
}

/** Resolves with the process exit code the bridge should use. */
export async function runKeeperAttach(options: KeeperAttachOptions): Promise<number> {
  const { log } = options;
  const paths = keeperPaths(options.runtimeRoot, options.key);
  const deadline = Date.now() + (options.connectTimeoutMs ?? 15_000);
  let socket = await tryConnect(paths.socket);
  if (!socket && options.mode === "stop") return 0;
  if (!socket) {
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    // Truncated at every start: the log only describes the current keeper.
    const logFd = openSync(paths.log, "w", 0o600);
    try {
      options.startKeeper(logFd);
    } finally {
      closeSync(logFd);
    }
    log("started a new keeper");
    while (!socket && Date.now() < deadline) {
      await sleep(100);
      socket = await tryConnect(paths.socket);
    }
  }
  if (!socket) {
    log("the keeper did not accept a connection in time");
    return 1;
  }
  const connected = socket;
  if (options.mode === "stop") {
    try {
      await readLineFromStream(connected, 5_000);
      connected.write(`${JSON.stringify({ type: KEEPER_STOP_MESSAGE_TYPE })}\n`);
      await new Promise<void>((resolve) => {
        connected.once("close", () => resolve());
        setTimeout(resolve, 3_000).unref();
      });
    } catch {
      // Nothing to stop.
    }
    connected.destroy();
    return 0;
  }
  return await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      connected.destroy();
      resolve(code);
    };
    options.stdin.on("data", (chunk: Buffer) => {
      if (!connected.destroyed) connected.write(chunk);
    });
    // The SSH side went away: leave the keeper running.
    options.stdin.on("end", () => finish(0));
    options.stdin.on("error", () => finish(0));
    connected.on("data", (chunk: Buffer) => {
      options.stdout.write(chunk);
    });
    connected.once("close", () => finish(0));
    connected.once("error", () => finish(1));
  });
}
