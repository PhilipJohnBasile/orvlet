// Supervised sidecar processes of `orvlet serve` (specs/headless-server.md, "Sidecars"). The
// supervisor owns each sidecar's process, restart count and log ring. A sidecar runs in its own
// process group behind the parent-death watchdog and gets an in-memory device token so it can
// create runs and post into them through the API.
import { spawn, type ChildProcess } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import type { ServeAuthenticator } from "./auth.js";
import type { SidecarConfig } from "./config-files.js";
import { ServeApiError } from "./errors.js";
import type { SidecarControl } from "./api.js";

const LOG_LINES = 500;
const MAX_BACKOFF_MS = 30_000;
const HEALTHY_AFTER_MS = 60_000;
const STOP_GRACE_MS = 3_000;

type SidecarStatus = "starting" | "running" | "restarting" | "exited" | "failed" | "stopped";

class Sidecar {
  status: SidecarStatus = "starting";
  restarts = 0;
  failures = 0;
  pid: number | undefined;
  lastExit: { code: number | null; signal: string | null; at: string } | undefined;
  private child: ChildProcess | undefined;
  private startedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private readonly lines: string[] = [];
  private partial = { stdout: "", stderr: "" };
  private device: { deviceId: string; token: string } | undefined;

  constructor(
    readonly config: SidecarConfig,
    private readonly context: { auth: ServeAuthenticator; env: NodeJS.ProcessEnv; url: string; socket: string | undefined },
  ) {}

  view() {
    return {
      name: this.config.name,
      status: this.status,
      pid: this.pid,
      restarts: this.restarts,
      restartPolicy: this.config.restart,
      ...(this.lastExit ? { lastExit: this.lastExit } : {}),
    };
  }

  logs(): string[] {
    return [...this.lines];
  }

  start(): void {
    this.stopping = false;
    this.device ??= this.context.auth.addEphemeralDevice(`sidecar:${this.config.name}`, this.config.role);
    const env: NodeJS.ProcessEnv = {
      ...this.context.env,
      ...this.config.env,
      ORVLET_SERVE_URL: this.context.url,
      ORVLET_SERVE_TOKEN: this.device.token,
      ...(this.context.socket ? { ORVLET_SERVE_SOCKET: this.context.socket } : {}),
    };
    const wrapped = wrapWithParentDeathWatchdog(this.config.command, this.config.args);
    const child = spawn(wrapped.file, wrapped.args, {
      env,
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      detached: true,
      stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as never,
    });
    attachParentDeathWatchdog(child);
    this.child = child;
    this.pid = child.pid;
    this.startedAt = Date.now();
    this.status = "running";
    this.log("orvlet", `started (pid ${child.pid ?? "?"})`);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.collect("stdout", chunk));
    child.stderr?.on("data", (chunk: string) => this.collect("stderr", chunk));
    child.once("error", (error) => this.log("orvlet", `could not start: ${error.message}`));
    child.once("exit", (code, signal) => this.onExit(code, signal));
  }

  private collect(stream: "stdout" | "stderr", chunk: string): void {
    const text = this.partial[stream] + chunk;
    const parts = text.split("\n");
    this.partial[stream] = parts.pop() ?? "";
    for (const part of parts) this.log(stream, part);
    if (this.partial[stream].length > 8_192) {
      this.log(stream, this.partial[stream]);
      this.partial[stream] = "";
    }
  }

  private log(stream: string, text: string): void {
    this.lines.push(`${new Date().toISOString()} ${stream}: ${text}`);
    if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.child = undefined;
    this.pid = undefined;
    this.lastExit = { code, signal, at: new Date().toISOString() };
    this.log("orvlet", `exited (${signal ?? `code ${code}`})`);
    if (this.stopping) {
      this.status = "stopped";
      return;
    }
    if (Date.now() - this.startedAt >= HEALTHY_AFTER_MS) this.failures = 0;
    const failed = code !== 0 || signal !== null;
    const again = this.config.restart === "always" || (this.config.restart === "on-failure" && failed);
    if (!again) {
      this.status = "exited";
      return;
    }
    this.failures += 1;
    if (this.failures > this.config.maxRestarts) {
      this.status = "failed";
      this.log("orvlet", `not restarted after ${this.config.maxRestarts} consecutive failures`);
      return;
    }
    const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (this.failures - 1));
    this.status = "restarting";
    this.timer = setTimeout(() => {
      this.restarts += 1;
      this.start();
    }, delay);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    const child = this.child;
    if (child?.pid) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
      const hard = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      }, STOP_GRACE_MS);
      await exited;
      clearTimeout(hard);
    }
    this.status = "stopped";
  }

  dispose(): void {
    if (this.device) this.context.auth.removeEphemeralDevice(this.device.deviceId);
    this.device = undefined;
  }
}

export class SidecarSupervisor implements SidecarControl {
  private readonly sidecars = new Map<string, Sidecar>();

  constructor(
    configs: readonly SidecarConfig[],
    context: { auth: ServeAuthenticator; env: NodeJS.ProcessEnv; url: string; socket: string | undefined },
  ) {
    for (const config of configs) {
      if (this.sidecars.has(config.name)) throw new Error(`Two sidecars are named ${config.name}.`);
      this.sidecars.set(config.name, new Sidecar(config, context));
    }
  }

  startAll(): void {
    for (const sidecar of this.sidecars.values()) sidecar.start();
  }

  list(): unknown[] {
    return [...this.sidecars.values()].map((sidecar) => sidecar.view());
  }

  logs(name: string): string[] {
    return this.require(name).logs();
  }

  async restart(name: string): Promise<void> {
    const sidecar = this.require(name);
    await sidecar.stop();
    sidecar.failures = 0;
    sidecar.restarts += 1;
    sidecar.start();
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.sidecars.values()].map((sidecar) => sidecar.stop()));
    for (const sidecar of this.sidecars.values()) sidecar.dispose();
  }

  private require(name: string): Sidecar {
    const sidecar = this.sidecars.get(name);
    if (!sidecar) throw new ServeApiError("not_found", `No sidecar ${name}.`);
    return sidecar;
  }
}
