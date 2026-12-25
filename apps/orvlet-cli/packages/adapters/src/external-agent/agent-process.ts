// One external agent process (specs/external-agents.md, "Process lifecycle"): its own process group
// behind the parent-death watchdog, ACP on stdin/stdout, stderr drained with only a short tail kept.
import { spawn, type ChildProcess } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const STDERR_TAIL_CHARS = 4096;
const STOP_GRACE_MS = 3_000;

export interface ExternalAgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Spawn error code (for example ENOENT) when the process never started. */
  spawnErrorCode?: string;
}

export interface ExternalAgentProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  platform?: string;
  onStdout(chunk: string): void;
  onExit(exit: ExternalAgentExit): void;
}

/**
 * How a connection reaches its agent: its own child process, or a kept agent through its keeper
 * (specs/external-agents.md, "Keep external agents running after quit").
 */
export interface ExternalAgentTransport {
  readonly pid: number | undefined;
  readonly hasExited: boolean;
  readonly exit: ExternalAgentExit | undefined;
  stderrTail(maxChars?: number): string;
  isCommandNotFound(exit: ExternalAgentExit): boolean;
  write(line: string): void;
  waitForExit(): Promise<ExternalAgentExit>;
  /** Ends the agent (own process) or detaches from it (kept agent). */
  stop(graceMs?: number): Promise<void>;
}

export type ExternalAgentTransportFactory = (options: ExternalAgentProcessOptions) => ExternalAgentTransport;

export class ExternalAgentProcess implements ExternalAgentTransport {
  private readonly child: ChildProcess;
  private stderr = "";
  private exitInfo: ExternalAgentExit | undefined;
  private readonly exitPromise: Promise<ExternalAgentExit>;
  private readonly wrapped: boolean;
  private readonly platform: string;

  constructor(options: ExternalAgentProcessOptions) {
    this.platform = options.platform ?? process.platform;
    const launch = wrapWithParentDeathWatchdog(options.command, options.args, {
      platform: this.platform,
    });
    this.wrapped = launch.wrapped;
    let resolveExit!: (exit: ExternalAgentExit) => void;
    this.exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const finish = (exit: ExternalAgentExit) => {
      if (this.exitInfo) return;
      this.exitInfo = exit;
      resolveExit(exit);
      options.onExit(exit);
    };
    this.child = spawn(launch.file, [...launch.args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: (launch.wrapped
        ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"])
        : ["pipe", "pipe", "pipe"]) as never,
      windowsHide: true,
    });
    if (launch.wrapped) attachParentDeathWatchdog(this.child);
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => options.onStdout(chunk));
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // A closed stdin (the agent exited) must not crash the runtime.
    this.child.stdin?.on("error", () => undefined);
    this.child.on("error", (error: NodeJS.ErrnoException) =>
      finish({ code: null, signal: null, spawnErrorCode: error.code ?? "EUNKNOWN" }),
    );
    this.child.on("exit", (code, signal) => finish({ code, signal }));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get hasExited(): boolean {
    return this.exitInfo !== undefined;
  }

  /** The exit status once known. */
  get exit(): ExternalAgentExit | undefined {
    return this.exitInfo;
  }

  /** The last characters of stderr, for an error message. */
  stderrTail(maxChars = 800): string {
    return this.stderr.slice(-maxChars).trim();
  }

  /** True when the wrapper shell reported a missing executable. */
  isCommandNotFound(exit: ExternalAgentExit): boolean {
    if (exit.spawnErrorCode === "ENOENT") return true;
    if (!this.wrapped) return false;
    // `exec` of a missing name exits 127; of a missing absolute path, some shells exit 126.
    return exit.code === 127 || (exit.code === 126 && /no such file|not found/iu.test(this.stderr));
  }

  write(line: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || this.exitInfo) throw new Error("The agent's input is closed.");
    stdin.write(line);
  }

  waitForExit(): Promise<ExternalAgentExit> {
    return this.exitPromise;
  }

  /** Ends the whole process group: SIGTERM, then SIGKILL after the grace period. */
  async stop(graceMs = STOP_GRACE_MS): Promise<void> {
    if (this.exitInfo) return;
    try {
      this.child.stdin?.end();
    } catch {
      // Already closed.
    }
    this.signal("SIGTERM");
    const timer = new Promise<"timeout">((resolve) => {
      const handle = setTimeout(() => resolve("timeout"), graceMs);
      handle.unref?.();
    });
    if ((await Promise.race([this.exitPromise, timer])) === "timeout") {
      this.signal("SIGKILL");
      await this.exitPromise;
    }
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        // The process is already gone.
      }
    }
  }
}
