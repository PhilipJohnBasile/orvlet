// Starts an enrolled engine from its user-supplied start command for the unified-memory lease
// broker (specs/unified-memory-lease-broker.md, specs/process-lifecycle.md).
import { spawn, type SpawnOptions } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

export interface SpawnedEngine {
  readonly pid: number;
  signal(signal: "SIGTERM" | "SIGKILL"): boolean;
  onExit(listener: () => void): void;
}

/**
 * Runs the start command without shell interpretation, its own output discarded. It runs in its
 * own process group behind the parent-death watchdog, so the engine and its children end when Main
 * dies; the watchdog `exec`s the command, so the engine keeps the spawned pid (the pid the broker's
 * escalation rule compares with the listening process). Signals go to the whole group.
 */
export function spawnEngine(argv: readonly string[], spawnProcess: typeof spawn = spawn): SpawnedEngine {
  const [file, ...args] = argv;
  if (!file) throw new Error("The start command is empty.");
  const command = wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
  const child = spawnProcess(command.file, [...command.args], {
    detached: command.wrapped,
    shell: false,
    windowsHide: true,
    stdio: withParentDeathWatchdogStdio("ignore") as SpawnOptions["stdio"],
  });
  if (command.wrapped) attachParentDeathWatchdog(child);
  let exited = child.exitCode != null || child.signalCode != null;
  const listeners = new Set<() => void>();
  const observeExit = () => {
    if (exited) return;
    exited = true;
    for (const listener of listeners) listener();
    listeners.clear();
  };
  child.once("exit", observeExit);
  child.once("error", observeExit);
  if (child.pid === undefined) throw new Error("The start command could not be run.");
  const pid = child.pid;
  return {
    pid,
    signal: (signal) => {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        if (command.wrapped) process.kill(-pid, signal);
        else child.kill(signal);
        return true;
      } catch {
        return false;
      }
    },
    onExit: (listener) => {
      if (exited) queueMicrotask(listener);
      else listeners.add(listener);
    },
  };
}
