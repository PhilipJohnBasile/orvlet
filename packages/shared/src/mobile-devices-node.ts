/**
 * Process side of the device tools (specs/device-tools.md): detection (file checks only, nothing
 * is executed), bounded commands and long-lived children. Every child runs in its own process
 * group behind the parent-death watchdog (specs/process-lifecycle.md).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, readlink, rm, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "./parent-death-watchdog.js";

export interface MobileDeviceToolEnv {
  PATH?: string;
  HOME?: string;
  DEVELOPER_DIR?: string;
  ANDROID_HOME?: string;
  ANDROID_SDK_ROOT?: string;
  ANDROID_ADB_SERVER_PORT?: string;
  [key: string]: string | undefined;
}

export interface MobileDeviceToolLocations {
  /** `simctl` (macOS only). */
  simctl?: string;
  /** iOS input helpers found on this Mac (`axe` preferred). */
  iosInput?: { kind: "axe" | "idb"; path: string };
  adb?: string;
  emulator?: string;
  /** Port of the adb server clients talk to. */
  adbPort: number;
}

export interface MobileDeviceDetectOptions {
  env?: MobileDeviceToolEnv;
  platform?: NodeJS.Platform;
  /** Overridable for tests. */
  xcodeSelectLink?: string;
  /** Overridable for tests; the default Xcode location. */
  defaultDeveloperDir?: string;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function findOnPath(name: string, env: MobileDeviceToolEnv, extraDirs: readonly string[] = []): Promise<string | undefined> {
  const dirs = [...(env.PATH ?? "").split(delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

async function firstExecutable(paths: readonly (string | undefined)[]): Promise<string | undefined> {
  for (const path of paths) {
    if (path && (await isExecutableFile(path))) return path;
  }
  return undefined;
}

function homeOf(env: MobileDeviceToolEnv): string {
  return env.HOME?.trim() || homedir();
}

/** Android SDK roots in lookup order (specs/device-tools.md "Detection"). */
export function androidSdkRoots(env: MobileDeviceToolEnv, platform: NodeJS.Platform): string[] {
  const roots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].map((value) => value?.trim()).filter(Boolean) as string[];
  if (platform === "darwin") roots.push(join(homeOf(env), "Library", "Android", "sdk"));
  if (platform === "linux") roots.push(join(homeOf(env), "Android", "Sdk"));
  return [...new Set(roots)];
}

export function resolveAdbServerPort(env: MobileDeviceToolEnv): number {
  const port = Number.parseInt(env.ANDROID_ADB_SERVER_PORT ?? "", 10);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : 5037;
}

async function developerDirs(env: MobileDeviceToolEnv, xcodeSelectLink: string, fallback: string): Promise<string[]> {
  const dirs: string[] = [];
  if (env.DEVELOPER_DIR?.trim()) dirs.push(env.DEVELOPER_DIR.trim());
  try {
    dirs.push(await readlink(xcodeSelectLink));
  } catch {
    // xcode-select was never run: fall back to the default Xcode location.
  }
  dirs.push(fallback);
  return [...new Set(dirs)];
}

/**
 * Finds the device tools without running them. `xcrun` is never used: on a Mac without developer
 * tools it shows the system dialog that offers to install them.
 */
export async function detectMobileDeviceTools(options: MobileDeviceDetectOptions = {}): Promise<MobileDeviceToolLocations> {
  const env = options.env ?? (process.env as MobileDeviceToolEnv);
  const platform = options.platform ?? process.platform;
  const result: MobileDeviceToolLocations = { adbPort: resolveAdbServerPort(env) };
  if (platform === "darwin") {
    const devDirs = await developerDirs(
      env,
      options.xcodeSelectLink ?? "/var/db/xcode_select_link",
      options.defaultDeveloperDir ?? "/Applications/Xcode.app/Contents/Developer",
    );
    const simctl =
      (await findOnPath("simctl", env)) ??
      (await firstExecutable(devDirs.map((dir) => join(dir, "usr", "bin", "simctl"))));
    if (simctl) result.simctl = simctl;
    const extra = ["/opt/homebrew/bin", "/usr/local/bin", join(homeOf(env), ".local", "bin")];
    const axe = await findOnPath("axe", env, extra);
    const idb = axe ? undefined : await findOnPath("idb", env, extra);
    if (axe) result.iosInput = { kind: "axe", path: axe };
    else if (idb) result.iosInput = { kind: "idb", path: idb };
  }
  if (platform === "darwin" || platform === "linux") {
    const sdkRoots = androidSdkRoots(env, platform);
    const adb =
      (await findOnPath("adb", env)) ?? (await firstExecutable(sdkRoots.map((root) => join(root, "platform-tools", "adb"))));
    if (adb) result.adb = adb;
    const emulator =
      (await findOnPath("emulator", env)) ??
      (await firstExecutable(sdkRoots.map((root) => join(root, "emulator", "emulator"))));
    if (emulator) result.emulator = emulator;
  }
  return result;
}

// ── Bounded commands ──

export interface MobileCommandOptions {
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Grace between SIGTERM and SIGKILL of the process group. */
  killGraceMs?: number;
}

export interface MobileCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stdoutTruncated: boolean;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  spawnError?: string;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** Keeps the first `limit` bytes. */
class HeadBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.size >= this.limit) {
      this.truncated = true;
      return;
    }
    const room = this.limit - this.size;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) this.truncated = true;
    this.chunks.push(part);
    this.size += part.length;
  }

  value(): Buffer {
    return Buffer.concat(this.chunks, this.size);
  }
}

/** Keeps the last `limit` bytes. */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - (this.chunks[0]?.length ?? 0) >= this.limit && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.limit)).toString("utf8");
  }
}

/**
 * Runs `file args` in its own process group behind the parent-death watchdog, reading at most
 * `maxStdoutBytes` of stdout (the rest is discarded; `stdoutTruncated` says so) and the last
 * `maxStderrBytes` of stderr. A timeout or abort ends the whole group.
 */
export function runMobileDeviceCommand(
  file: string,
  args: readonly string[],
  options: MobileCommandOptions,
): Promise<MobileCommandResult> {
  const wrapped = wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
  const stdout = new HeadBuffer(options.maxStdoutBytes);
  const stderr = new TailBuffer(options.maxStderrBytes ?? 8_192);
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let child: ChildProcess;
    const finish = (result: Omit<MobileCommandResult, "stdout" | "stdoutTruncated" | "stderr" | "timedOut" | "cancelled">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      // A pending SIGKILL stays scheduled: the group may still hold children that ignored SIGTERM.
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        ...result,
        stdout: stdout.value(),
        stdoutTruncated: stdout.truncated,
        stderr: stderr.text(),
        timedOut,
        cancelled,
      });
    };
    const stop = () => {
      killGroup(child, "SIGTERM");
      const killTimer = setTimeout(() => killGroup(child, "SIGKILL"), options.killGraceMs ?? 2_000);
      killTimer.unref?.();
    };
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    try {
      child = spawn(wrapped.file, [...wrapped.args], {
        detached: true,
        env: options.env ?? process.env,
        stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as never,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stdoutTruncated: false,
        stderr: "",
        timedOut: false,
        cancelled: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    attachParentDeathWatchdog(child);
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    timeout.unref?.();
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => finish({ exitCode: null, signal: null, spawnError: error.message }));
    child.once("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}

// ── Long-lived children (emulator, adb server) ──

export interface MobileLongLivedProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** The last bytes the process wrote (stdout and stderr). */
  output(): string;
  isRunning(): boolean;
  /** SIGTERM to the group, SIGKILL after `graceMs`. Resolves when the process has exited. */
  stop(graceMs?: number): Promise<void>;
}

export function startMobileLongLivedProcess(
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; outputLimitBytes?: number } = {},
): MobileLongLivedProcess {
  const wrapped = wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
  const output = new TailBuffer(options.outputLimitBytes ?? 16_384);
  const child = spawn(wrapped.file, [...wrapped.args], {
    detached: true,
    env: options.env ?? process.env,
    stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as never,
  });
  attachParentDeathWatchdog(child);
  // The manager must not keep the agent runtime's event loop alive for a device.
  child.unref();
  (child.stdout as { unref?: () => void } | null)?.unref?.();
  (child.stderr as { unref?: () => void } | null)?.unref?.();
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
  let running = true;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", () => {
      running = false;
      resolve({ code: null, signal: null });
    });
    child.once("exit", (code, signal) => {
      running = false;
      resolve({ code, signal });
    });
  });
  return {
    pid: child.pid,
    exited,
    output: () => output.text(),
    isRunning: () => running,
    stop: async (graceMs = 5_000) => {
      if (!running) return;
      // Keep the event loop alive until the child has exited (it was unref'd while running).
      child.ref();
      killGroup(child, "SIGTERM");
      const timer = setTimeout(() => killGroup(child, "SIGKILL"), graceMs);
      await exited;
      clearTimeout(timer);
    },
  };
}

/** Whether something accepts TCP connections on 127.0.0.1:`port` within `timeoutMs`. */
export function isLoopbackPortListening(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export type SimulatorScreenshotResult =
  | { ok: true; data: Buffer }
  | { ok: false; code: string; message: string; command?: MobileCommandResult };

/**
 * `simctl io <udid> screenshot` into a private temporary directory that is removed right after
 * reading. (`-` for stdout is not reliable: some simctl versions write a file named "-" into the
 * working directory instead.) The file is read only when it is at most `maxBytes`.
 */
export async function captureSimulatorScreenshot(
  simctl: string,
  udid: string,
  type: "png" | "jpeg",
  options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<SimulatorScreenshotResult> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-simshot-"));
  try {
    const file = join(dir, `screen.${type === "png" ? "png" : "jpg"}`);
    const result = await runMobileDeviceCommand(simctl, ["io", udid, "screenshot", `--type=${type}`, file], {
      timeoutMs: options.timeoutMs,
      maxStdoutBytes: 16 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.spawnError) {
      return { ok: false, code: "command_failed", message: "simctl screenshot failed.", command: result };
    }
    const size = await stat(file).then(
      (info) => info.size,
      () => -1,
    );
    if (size <= 0) return { ok: false, code: "screenshot_failed", message: "simctl did not write a screenshot." };
    if (size > options.maxBytes) return { ok: false, code: "screenshot_too_large", message: "The screenshot is too large." };
    return { ok: true, data: await readFile(file) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
