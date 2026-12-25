// Suspend the terminal UI to the shell with Ctrl+Z and bring it back with `fg` (ledger row 1917,
// specs/tui-v537-cli-refresh.md). The terminal is in raw mode, so Ctrl+Z arrives as a key rather than
// as a signal: the renderer leaves the alternate screen and raw mode (restoring the shell's screen,
// cursor and title), the process stops itself with SIGTSTP, and on SIGCONT the renderer re-enters its
// screen and repaints everything. Only this process stops; other processes in the job keep running.
export interface SuspendableRenderer {
  suspend(): void;
  resume(): void;
}

export interface TuiSuspendEnvironment {
  platform: NodeJS.Platform;
  pid: number;
  /** Sends a signal to a process; throws when it cannot. */
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Calls the listener once, on SIGCONT; returns a function that removes it. */
  onContinue(listener: () => void): () => void;
  isDestroyed(): boolean;
}

export function createTuiSuspend(renderer: SuspendableRenderer, env: TuiSuspendEnvironment): () => boolean {
  let suspended = false;
  return () => {
    // Windows has no job control; a destroyed or already suspended renderer has nothing to suspend.
    if (suspended || env.isDestroyed() || env.platform === "win32") return false;
    suspended = true;
    let removeListener: () => void = () => undefined;
    const resume = () => {
      removeListener();
      suspended = false;
      if (!env.isDestroyed()) renderer.resume();
    };
    removeListener = env.onContinue(resume);
    renderer.suspend();
    try {
      env.kill(env.pid, "SIGTSTP");
    } catch {
      // The signal could not be sent: put the screen back instead of leaving a dead terminal.
      resume();
      return false;
    }
    return true;
  };
}

export function createProcessTuiSuspendEnvironment(isDestroyed: () => boolean): TuiSuspendEnvironment {
  return {
    platform: process.platform,
    pid: process.pid,
    kill: (pid, signal) => void process.kill(pid, signal),
    onContinue: (listener) => {
      process.once("SIGCONT", listener);
      return () => process.off("SIGCONT", listener);
    },
    isDestroyed,
  };
}
