// Child processes of the workbench (debug adapters, debuggees, test runners): each runs in its own
// process group behind the parent-death watchdog (specs/process-lifecycle.md), and is ended by
// signalling the whole group.
import { spawn, type ChildProcess } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

export interface GroupProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly running: boolean;
  /** SIGTERM to the group, SIGKILL after `graceMs`; resolves when the direct child has exited. */
  terminate(graceMs?: number): Promise<void>;
}

export function spawnGroupProcess(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: "pipe" | "ignore" },
): GroupProcess {
  const launch = process.platform === "win32" ? { file, args } : wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
  const child = spawn(launch.file, [...launch.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: withParentDeathWatchdogStdio([options.stdin ?? "pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  attachParentDeathWatchdog(child);
  let running = true;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      running = false;
      resolve({ code, signal });
    });
    child.once("error", () => {
      running = false;
      resolve({ code: null, signal: null });
    });
  });
  child.stdin?.on("error", () => undefined);
  const signalGroup = (signal: NodeJS.Signals) => {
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
  };
  return {
    child,
    exited,
    get running() {
      return running;
    },
    async terminate(graceMs = 1_000) {
      signalGroup("SIGTERM");
      const timer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
      timer.unref?.();
      await exited;
      clearTimeout(timer);
      // Anything the program left in its group (the watchdog, grandchildren) goes too.
      signalGroup("SIGKILL");
    },
  };
}

/** Keeps the last `limit` characters of a text stream. */
export class TextRing {
  private text = "";
  dropped = false;
  constructor(private readonly limit: number) {}
  append(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.limit) {
      this.text = this.text.slice(this.text.length - this.limit);
      this.dropped = true;
    }
  }
  toString(): string {
    return this.text;
  }
}
